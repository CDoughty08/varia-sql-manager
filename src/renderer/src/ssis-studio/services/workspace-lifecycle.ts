import type { OpenSsisLaunchFile } from '../../../../shared/contracts'
import type {
  SsisCloseSolutionInput,
  SsisCreateProjectInput,
  SsisPickedFolder,
  SsisUnlockProjectInput,
  SsisUnlockProjectResult,
  SsisUpdateSolutionMetaInput,
  SsisUpdateSolutionMetaResult,
  SsisWorkspaceOpenMode,
  SsisWorkspaceSnapshot
} from '../../../../shared/ssis-studio/contracts'
import { isPackageDirtyDoc } from './changed-files'
import type { SsisPackageRunGuard } from './package-run-guard'
import {
  unwrap,
  waitForNextPaint,
  type SsisServiceHost,
  type SsisSolutionAppearanceTarget
} from './types'
import {
  activeWorkspacesFromSnapshot,
  allProjectsOf,
  packageIdsForSolution,
  projectIdsForSolution,
  solutionById,
  solutionKeyOf
} from './workspace-collection'

/**
 * Manages multi-solution open/close/active-selection, appearance metadata (`alias`, `color`, `favorite`),
 * recent/favorites mutations, project load/unload/unlock/create, workspace trust, and credential vault.
 */
export class SsisWorkspaceLifecycleController {
  private restoreSeq = 0
  private inFlightRestoreCallback: ((snapshot: SsisWorkspaceSnapshot) => void) | undefined

  constructor(private readonly host: SsisServiceHost, private readonly packageRuns: SsisPackageRunGuard) {}

  bumpRestoreSeq(): void {
    this.restoreSeq += 1
    this.inFlightRestoreCallback = undefined
  }
  inFlightRestoreHandler(): ((snapshot: SsisWorkspaceSnapshot) => void) | undefined { return this.inFlightRestoreCallback }

  openUnlockModal(projectId: string): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ unlockModalProjectId: projectId, error: '' })
  }

  closeUnlockModal(): void {
    this.host.patch({ unlockModalProjectId: null })
  }

  openVaultModal(): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ vaultModalOpen: true, error: '' })
    void this.refreshVault()
  }

  closeVaultModal(): void {
    this.host.patch({ vaultModalOpen: false })
  }

  openNewProjectModal(mode?: 'newSolution' | 'addToSolution', solutionId?: string): void {
    this.host.workspace?.switchTo('ssis')
    const snap = this.host.getSnapshot()
    const targetSol = solutionId
      ? this.host.solutionById(solutionId)
      : (snap.workspace.kind === 'solution' ? snap.workspace : activeWorkspacesFromSnapshot(snap).find(w => w.kind === 'solution'))
    const hasSolution = targetSol?.kind === 'solution'
    const resolved = mode === 'addToSolution' && hasSolution
      ? 'addToSolution'
      : (mode ?? (hasSolution ? 'addToSolution' : 'newSolution'))
    this.host.patch({
      newProjectModalOpen: true,
      newProjectMode: resolved,
      newProjectSolutionId: hasSolution ? (targetSol?.solutionId ?? null) : null,
      error: ''
    })
  }

  closeNewProjectModal(): void {
    this.host.patch({ newProjectModalOpen: false, newProjectSolutionId: null })
  }

  openSolutionAppearanceModal(target: SsisSolutionAppearanceTarget): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ solutionAppearanceModal: target, error: '' })
  }

  closeSolutionAppearanceModal(): void {
    this.host.patch({ solutionAppearanceModal: null, error: '' })
  }

  setActiveSolution(solutionId: string): void {
    const snap = this.host.getSnapshot()
    const workspaces = activeWorkspacesFromSnapshot(snap)
    const target = solutionById(workspaces, solutionId)
    if (!target) return
    const key = solutionKeyOf(target)
    if (snap.activeSolutionId === key && snap.workspace.solutionId === target.solutionId) return
    const activeWorkspace: SsisWorkspaceSnapshot = {
      ...target,
      workspaces,
      activeSolutionId: key
    }
    this.host.patch({
      activeSolutionId: key,
      workspace: activeWorkspace,
      sharedScripts: snap.sharedScriptsBySolution[key] ?? [],
      blueprints: snap.blueprintsBySolution[key] ?? []
    })
    this.host.syncContextStore(true, target.trusted, this.host.dirtyMap.size > 0)
  }

  async updateSolutionMeta(input: SsisUpdateSolutionMetaInput): Promise<SsisUpdateSolutionMetaResult | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.updateSolutionMeta) return undefined
    return this.host.runBusy(async () => {
      const result = unwrap(await ssis.updateSolutionMeta!(input))
      if (!this.host.isDisposed()) {
        this.host.patch({ recent: result.recent })
        this.host.applyWorkspace(result.workspace, { preserveRestoreSeq: true })
      }
      return result
    })
  }

  async openSolution(mode: SsisWorkspaceOpenMode = 'add'): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return undefined
    this.bumpRestoreSeq()
    this.host.workspace?.switchTo('ssis')
    return this.host.runBusy(async () => {
      const replacing = mode === 'replace' && this.host.getSnapshot().workspace.kind !== 'none'
      if (replacing) {
        if (!await this.host.confirmActiveExecutions()) return undefined
        if (!await this.host.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openSolutionDialog({ mode }))
      if (opened) {
        if (replacing) {
          this.host.dirtyMap.clear()
          this.host.syncDirtyList()
        }
        this.host.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  async openStandalone(mode: SsisWorkspaceOpenMode = 'add'): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return undefined
    this.bumpRestoreSeq()
    this.host.workspace?.switchTo('ssis')
    return this.host.runBusy(async () => {
      const replacing = mode === 'replace' && this.host.getSnapshot().workspace.kind !== 'none'
      if (replacing) {
        if (!await this.host.confirmActiveExecutions()) return undefined
        if (!await this.host.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openStandaloneDialog({ mode }))
      if (opened) {
        if (replacing) {
          this.host.dirtyMap.clear()
          this.host.syncDirtyList()
        }
        this.host.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  async openRecent(id: string, mode: SsisWorkspaceOpenMode = 'add'): Promise<SsisWorkspaceSnapshot | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return undefined
    this.bumpRestoreSeq()
    this.host.workspace?.switchTo('ssis')
    return this.host.runBusy(async () => {
      const replacing = mode === 'replace' && this.host.getSnapshot().workspace.kind !== 'none'
      if (replacing) {
        if (!await this.host.confirmActiveExecutions()) return undefined
        if (!await this.host.confirmDirty(undefined, { commitDiscard: false })) return undefined
      }
      const opened = unwrap(await ssis.openRecent(id, { mode }))
      if (opened) {
        if (replacing) {
          this.host.dirtyMap.clear()
          this.host.syncDirtyList()
        }
        this.host.applyWorkspace(opened)
        await this.refreshSideLists()
      }
      return opened ?? undefined
    })
  }

  /**
   * Opens SSIS files received from OS drag-and-drop, CLI arguments, second-instance launch, or macOS open-file.
   * Iterates all non-`.ispac` files sequentially with `mode: 'add'` so multiple solutions/packages open together.
   */
  async openLaunchFiles(files: readonly OpenSsisLaunchFile[]): Promise<void> {
    if (this.host.isDisposed() || files.length === 0) return
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio is unavailable in this session.')
    const discardTokens = (tokens: readonly string[]) => {
      if (tokens.length > 0 && ssis.discardLaunchFiles) void ssis.discardLaunchFiles(tokens).catch(() => {})
    }
    if (this.host.workspace && this.host.workspace.ssisEnabled === false) {
      discardTokens(files.filter(f => f.kind !== 'ispac').map(f => f.token))
      throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
    }
    const priority: Readonly<Record<OpenSsisLaunchFile['kind'], number>> = { solution: 0, project: 1, package: 2, ispac: 3 }
    const sorted = [...files].sort((a, b) => priority[a.kind] - priority[b.kind])
    const nonIspac = sorted.filter(f => f.kind !== 'ispac')
    const firstIspac = sorted.find(f => f.kind === 'ispac')

    if (nonIspac.length === 0 && firstIspac) {
      if (this.host.workspace && !this.host.workspace.switchTo('ssis')) {
        throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
      }
      this.host.setStagedLaunchIspac({ fileId: firstIspac.token, displayName: firstIspac.name, sizeBytes: firstIspac.byteLength ?? 0 })
      this.host.openImportModal()
      this.host.patch({ notice: `Staged ${firstIspac.name} for import — choose Local .ispac File and click Choose .ispac… in Import Project.` })
      return
    }
    if (!ssis.openLaunchFile) {
      discardTokens(nonIspac.map(f => f.token))
      throw new Error('SSIS Studio launch handoff is unavailable in this session.')
    }
    this.bumpRestoreSeq()
    await this.host.runBusy(async () => {
      if (this.host.workspace && !this.host.workspace.switchTo('ssis')) {
        discardTokens(nonIspac.map(f => f.token))
        throw new Error('Enable SSIS Studio in Tools › Options to open SSIS files.')
      }
      let openedAny = false
      for (let i = 0; i < nonIspac.length; i++) {
        if (this.host.isDisposed()) {
          discardTokens(nonIspac.slice(i).map(f => f.token))
          return
        }
        const opened = unwrap(await ssis.openLaunchFile!(nonIspac[i]!.token, { mode: 'add' }))
        if (opened) {
          this.host.applyWorkspace(opened)
          openedAny = true
        }
      }
      if (openedAny) await this.refreshSideLists()
    })
  }

  /** Reopens one previously open SSIS solution/project/package from a Hot-Exit opaque token validated by Main. */
  async restoreSessionWorkspace(token: string, displayName?: string): Promise<SsisWorkspaceSnapshot | null> {
    const ssis = this.host.api.ssisStudio
    if (!ssis || this.host.isDisposed() || !token) return null
    const discard = () => { if (ssis.discardSessionRestore) void ssis.discardSessionRestore(token).catch(() => {}) }
    if (this.host.workspace?.ssisEnabled === false || !ssis.restoreSessionWorkspace) { discard(); return null }
    const seq = ++this.restoreSeq
    this.host.patch({ restoringWorkspaceName: displayName?.trim() || 'SSIS workspace' })
    try {
      await waitForNextPaint()
      if (this.host.isDisposed() || this.restoreSeq !== seq) { discard(); return null }
      const result = await this.restoreSessionToken(token)
      if (result.status === 'failed' && !this.host.isDisposed()) this.host.patch({ error: result.error })
      if (result.status !== 'restored') return null
      await this.refreshSideLists()
      return result.snapshot
    } finally {
      if (!this.host.isDisposed() && this.restoreSeq === seq && this.host.getSnapshot().restoringWorkspaceName !== null) {
        this.host.patch({ restoringWorkspaceName: null })
      }
    }
  }

  /** Restores one token inside a multi-solution Hot Exit batch without clearing existing restored solutions. */
  async restoreSessionToken(
    token: string,
    options?: { readonly beforeApply?: (snapshot: SsisWorkspaceSnapshot) => void }
  ): Promise<{ readonly status: 'restored'; readonly snapshot: SsisWorkspaceSnapshot } | { readonly status: 'aborted' } | { readonly status: 'failed'; readonly error: string }> {
    const ssis = this.host.api.ssisStudio
    if (!ssis || this.host.isDisposed() || !token) return { status: 'aborted' }
    if (this.host.workspace?.ssisEnabled === false || !ssis.restoreSessionWorkspace) {
      if (ssis.discardSessionRestore) void ssis.discardSessionRestore(token).catch(() => {})
      return { status: 'aborted' }
    }
    const restoreCb: (snapshot: SsisWorkspaceSnapshot) => void = snapshot => {
      options?.beforeApply?.(snapshot)
    }
    this.inFlightRestoreCallback = restoreCb
    try {
      const res = await ssis.restoreSessionWorkspace(token)
      if (this.host.isDisposed()) return { status: 'aborted' }
      if (!res.ok) return { status: 'failed', error: res.error }
      if (!res.value) return { status: 'aborted' }
      options?.beforeApply?.(res.value)
      this.host.applyWorkspace(res.value, { fromSessionRestore: true })
      return { status: 'restored', snapshot: res.value }
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : 'Could not reopen workspace.' }
    } finally {
      if (this.inFlightRestoreCallback === restoreCb) this.inFlightRestoreCallback = undefined
    }
  }

  setRestoringWorkspaceName(name: string | null): void { if (!this.host.isDisposed()) this.host.patch({ restoringWorkspaceName: name }) }
  getRestoreSeq(): number { return this.restoreSeq }

  async pinRecent(id: string, pinned: boolean): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      if (ssis.updateSolutionMeta) {
        const res = unwrap(await ssis.updateSolutionMeta({ recentId: id, favorite: pinned }))
        this.host.patch({ recent: res.recent })
        this.host.applyWorkspace(res.workspace)
      } else {
        const next = unwrap(await ssis.pinRecent(id, pinned))
        this.host.patch({ recent: next })
      }
    })
  }

  async removeRecent(id: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const next = unwrap(await ssis.removeRecent(id))
      this.host.patch({ recent: next })
    })
  }

  async closeSolution(options?: SsisCloseSolutionInput): Promise<void> {
    const ssis = this.host.api.ssisStudio
    const snap = this.host.getSnapshot()
    const workspaces = activeWorkspacesFromSnapshot(snap)
    if (!ssis || workspaces.length === 0) return

    const closeAll = options?.all === true
    const explicitId = options?.solutionId
    const targetSol = closeAll
      ? undefined
      : (explicitId ? solutionById(workspaces, explicitId) : (solutionById(workspaces, snap.activeSolutionId) ?? workspaces[0]))

    if (!closeAll && !targetSol) return

    const closingSolutions = closeAll ? workspaces : [targetSol!]
    const closingProjectIds = new Set<string>()
    const closingPackageIds = new Set<string>()
    for (const sol of closingSolutions) {
      for (const pid of projectIdsForSolution(sol)) closingProjectIds.add(pid)
      for (const pkgId of packageIdsForSolution(sol)) closingPackageIds.add(pkgId)
    }

    const closingEntireWorkspace = closeAll || workspaces.length <= 1
    const execScope = closingEntireWorkspace ? undefined : { projectIds: closingProjectIds, packageIds: closingPackageIds }

    await this.packageRuns.whileClosing(closingPackageIds, () => this.host.runBusy(async () => {
      if (!await this.host.confirmActiveExecutions(execScope)) return
      if (!await this.host.confirmDirty(closingEntireWorkspace ? undefined : closingProjectIds, {
        commitDiscard: false,
        ...(closingEntireWorkspace ? {} : { packageIds: closingPackageIds })
      })) return
      // Send close in the same turn. Waiting for one slow stop would let another
      // package finish reading and launch before main learns its owner is closing.
      const stopping = this.host.stopActiveExecutions(execScope)
      this.bumpRestoreSeq()

      const ipcArgs: SsisCloseSolutionInput | undefined = closeAll
        ? { all: true }
        : (explicitId || workspaces.length > 1)
          ? { solutionId: targetSol!.solutionId }
          : undefined
      const [closed] = await Promise.all([ipcArgs ? ssis.closeSolution(ipcArgs) : ssis.closeSolution(), stopping])
      const next = unwrap(closed)

      if (closingEntireWorkspace) {
        this.host.dirtyMap.clear()
      } else {
        for (const [id, entry] of [...this.host.dirtyMap.entries()]) {
          const matchesProject = !!entry.doc.projectId && closingProjectIds.has(entry.doc.projectId)
          const matchesPkg = [...closingPackageIds].some(pkgId => isPackageDirtyDoc(entry.doc, pkgId))
          if (matchesProject || matchesPkg) this.host.dirtyMap.delete(id)
        }
      }
      this.host.syncDirtyList()
      this.host.applyWorkspace(next)

      const after = this.host.getSnapshot()
      if (after.workspaces.length === 0) {
        this.host.patch({
          filter: '',
          selectedNodeKey: null,
          activePanelId: null,
          activeScriptSession: null,
          activeScriptDiagnostics: [],
          activeScriptBuildOutcome: null,
          perfByPackage: {},
          heatMapEnabledByPackage: {}
        })
      }
    }))
  }

  async loadProject(projectId: string): Promise<void> {
    await this.host.runBusy(() => this.readProject(projectId))
  }

  /** `loadProject` for a caller that loads several in one busy state and says itself which of them failed. */
  async readProject(projectId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    const next = unwrap(await ssis.loadProject(projectId))
    this.host.applyWorkspace(next, { preserveRestoreSeq: true })
    await this.refreshVault()
  }

  async unloadProject(projectId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      if (!await this.host.confirmActiveExecutions({ projectId })) return
      if (!await this.host.confirmDirty(projectId, { commitDiscard: false })) return
      await this.host.stopActiveExecutions({ projectId })
      const next = unwrap(await ssis.unloadProject(projectId))
      for (const [id, entry] of [...this.host.dirtyMap.entries()]) {
        if (entry.doc.projectId === projectId) this.host.dirtyMap.delete(id)
      }
      this.host.syncDirtyList()
      this.host.applyWorkspace(next)
    })
  }

  async unlockProject(input: SsisUnlockProjectInput): Promise<SsisUnlockProjectResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    const result = unwrap(await ssis.unlockProject(input))
    if (!this.host.isDisposed()) {
      this.host.applyWorkspace(result.workspace, { preserveRestoreSeq: true })
      if (result.warning) this.host.patch({ notice: result.warning })
      await this.refreshVault()
    }
    return result
  }

  async setStartupProject(projectId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const next = unwrap(await ssis.setStartupProject(projectId))
      this.host.applyWorkspace(next, { preserveRestoreSeq: true })
    })
  }

  async trustWorkspace(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const arg = typeof target === 'string'
        ? target
        : target
          ? target
          : this.host.getSnapshot().activeSolutionId
            ? { solutionId: this.host.getSnapshot().activeSolutionId! }
            : undefined
      const next = unwrap(await ssis.trustWorkspace(arg))
      this.host.applyWorkspace(next, { preserveRestoreSeq: true })
    })
  }

  async revokeTrust(target?: string | { readonly projectId?: string; readonly solutionId?: string }): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const arg = typeof target === 'string'
        ? target
        : target
          ? target
          : this.host.getSnapshot().activeSolutionId
            ? { solutionId: this.host.getSnapshot().activeSolutionId! }
            : undefined
      const next = unwrap(await ssis.revokeTrust(arg))
      this.host.applyWorkspace(next, { preserveRestoreSeq: true })
    })
  }

  async pickProjectFolder(): Promise<SsisPickedFolder | null> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return null
    return unwrap(await ssis.pickProjectFolder())
  }

  async createProject(input: SsisCreateProjectInput): Promise<SsisWorkspaceSnapshot> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) throw new Error('SSIS Studio IPC is unavailable.')
    this.bumpRestoreSeq()
    const snap = this.host.getSnapshot()
    const effectiveOpenMode: SsisWorkspaceOpenMode = input.openMode ?? 'replace'
    const replacesWorkspace = input.mode === 'newSolution' && effectiveOpenMode === 'replace' && snap.workspace.kind !== 'none'
    if (replacesWorkspace && !await this.host.confirmActiveExecutions()) {
      throw new Error('Canceled: stop running SSIS packages first.')
    }
    if (replacesWorkspace && !await this.host.confirmDirty(undefined, { commitDiscard: false })) {
      throw new Error('Canceled: save or discard unsaved SSIS Studio changes first.')
    }
    const targetSolutionId = input.mode === 'addToSolution'
      ? (input.solutionId ?? snap.newProjectSolutionId ?? snap.activeSolutionId ?? undefined)
      : undefined
    const effectiveInput: SsisCreateProjectInput = {
      ...input,
      ...(input.mode === 'newSolution' ? { openMode: effectiveOpenMode } : {}),
      ...(targetSolutionId ? { solutionId: targetSolutionId } : {})
    }
    const next = unwrap(await ssis.createProject(effectiveInput))
    if (!this.host.isDisposed()) {
      if (replacesWorkspace) {
        this.host.dirtyMap.clear()
        this.host.syncDirtyList()
      }
      this.host.applyWorkspace(next)
      this.host.patch({ newProjectModalOpen: false, newProjectSolutionId: null })
      await this.refreshSideLists()
    }
    return next
  }

  async refreshVault(): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    const result = await ssis.listVault()
    if (!this.host.isDisposed() && result.ok) this.host.patch({ vault: result.value })
  }

  async forgetProjectPassword(entryId: string): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const snap = this.host.getSnapshot()
      const vaultEntry = snap.vault.entries.find(e => e.id === entryId)
      const allProjects = allProjectsOf(activeWorkspacesFromSnapshot(snap))
      const matchingProjects = vaultEntry
        ? allProjects.filter(p => p.projectKey === vaultEntry.projectKey || p.name === vaultEntry.projectName)
        : []
      const matchingIds = new Set(matchingProjects.map(p => p.id))
      if (matchingIds.size > 0 && !await this.host.confirmActiveExecutions({ projectIds: matchingIds })) return
      if (matchingIds.size > 0 && !await this.host.confirmDirty(matchingIds, { commitDiscard: false })) return
      if (matchingIds.size > 0) await this.host.stopActiveExecutions({ projectIds: matchingIds })
      const next = unwrap(await ssis.forgetProjectPassword(entryId))
      if (matchingIds.size > 0) {
        for (const [id, entry] of [...this.host.dirtyMap.entries()]) {
          if (entry.doc.projectId && matchingIds.has(entry.doc.projectId)) this.host.dirtyMap.delete(id)
        }
        this.host.syncDirtyList()
      }
      this.host.applyWorkspace(next, { preserveRestoreSeq: true })
      await this.refreshVault()
    })
  }

  async clearVault(): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis) return
    await this.host.runBusy(async () => {
      const snap = this.host.getSnapshot()
      const vaultedProjects = allProjectsOf(activeWorkspacesFromSnapshot(snap)).filter(p => (
        p.vaultUnlocked || snap.vault.entries.some(e => e.projectKey === p.projectKey || e.projectName === p.name)
      ))
      const vaultedIds = new Set(vaultedProjects.map(p => p.id))
      if (vaultedIds.size > 0) {
        if (!await this.host.confirmActiveExecutions({ projectIds: vaultedIds })) return
        if (!await this.host.confirmDirty(vaultedIds, { commitDiscard: false })) return
        await this.host.stopActiveExecutions({ projectIds: vaultedIds })
      }
      const next = unwrap(await ssis.clearVault())
      if (vaultedIds.size > 0) {
        for (const [id, entry] of [...this.host.dirtyMap.entries()]) {
          if (entry.doc.projectId && vaultedIds.has(entry.doc.projectId)) this.host.dirtyMap.delete(id)
        }
        this.host.syncDirtyList()
      }
      this.host.applyWorkspace(next, { preserveRestoreSeq: true })
      await this.refreshVault()
    })
  }

  async refreshSideLists(): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis || this.host.isDisposed()) return
    const [recent, vault] = await Promise.all([ssis.listRecent(), ssis.listVault()])
    if (this.host.isDisposed()) return
    if (recent.ok) this.host.patch({ recent: recent.value })
    if (vault.ok) this.host.patch({ vault: vault.value })
  }
}
