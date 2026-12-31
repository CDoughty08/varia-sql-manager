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
} from '../../../../shared/ssis-studio/blueprints'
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
} from '../../../../shared/ssis-studio/deploy'
import type {
  SsisScriptDetachInput,
  SsisScriptDetachView,
  SsisScriptScanContractInput,
  SsisScriptScanContractView,
  SsisScriptUpdateBindingsInput,
  SsisScriptUpdateBindingsView,
  SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import type {
  SsisFindReferencesInput,
  SsisSearchCategory,
  SsisSearchJumpTarget,
  SsisSolutionSearchInput,
  SsisSolutionSearchMatch,
  SsisSolutionSearchResult,
  SsisSymbolKind
} from '../../../../shared/ssis-studio/search'
import type { ApiResult } from '../../../../shared/contracts'
import { isPackageDesignerDirtyDoc } from './changed-files'
import { unwrap, type SsisServiceHost, type SsisStudioSnapshot } from './types'
import { activeWorkspacesFromSnapshot, allProjectsOf, blueprintsForSolution, librariesAvailable, projectByIdInWorkspaces, sharedScriptsForSolution, solutionKeyOf, unloadedProjectsInScope } from './workspace-collection'

/** The lists that were read, by solution; a failed one is left out, so what is shown stays. */
type LibraryLists<T> = Readonly<Record<string, readonly T[]>>
/** The longest a solution's tree waits for its shared scripts and blueprints. */
const libraryHoldMs = 2000

/**
 * Coordinates multi-solution Search & Find References, per-solution Shared Scripts & Blueprints,
 * and Build/Deploy/Import workflows.
 */
export class SsisSearchAndLibrariesController {
  private searchSeq = 0
  private pendingSkippedRefresh: symbol | undefined
  private activeSearchRequestId: string | null = null
  private navigationSeq = 0

  constructor(private readonly host: SsisServiceHost) {}

  private cancelActiveSearch(): void {
    if (this.activeSearchRequestId) {
      void this.host.cancelRequest(this.activeSearchRequestId)
      this.activeSearchRequestId = null
    }
  }

  /** Publish the reset together with its new scope so a closed solution never has navigable matches. */
  invalidateSearch(): Partial<SsisStudioSnapshot> {
    this.pendingSkippedRefresh = undefined
    this.cancelActiveSearch()
    return {
      searchLoading: false, searchError: '', searchResult: null, searchUnloadedProjects: [],
      searchExecutedQuery: '', searchExecutedMode: 'search'
    }
  }

  private searchScopePatch(solutionId?: string | null, projectId?: string | null): Partial<SsisStudioSnapshot> {
    const cur = this.host.getSnapshot()
    const searchSolutionId = solutionId === undefined ? cur.searchSolutionId : solutionId
    const changedSolution = searchSolutionId !== cur.searchSolutionId
    const searchProjectId = projectId !== undefined ? projectId : changedSolution ? null : cur.searchProjectId
    if (!changedSolution && searchProjectId === cur.searchProjectId) return {}
    return { ...this.invalidateSearch(), searchSolutionId, searchProjectId }
  }

  openDeployModal(projectId?: string, solutionId?: string): void {
    this.host.workspace?.switchTo('ssis')
    const snap = this.host.getSnapshot()
    const targetWs = solutionId ? this.host.solutionById(solutionId) : snap.workspace
    const projects = targetWs && targetWs.kind !== 'none'
      ? targetWs.projects
      : allProjectsOf(activeWorkspacesFromSnapshot(snap))
    const resolved = projectId
      ?? projects.find(p => p.state === 'loaded' && p.startup)?.id
      ?? projects.find(p => p.state === 'loaded')?.id
      ?? allProjectsOf(activeWorkspacesFromSnapshot(snap)).find(p => p.state === 'loaded')?.id
      ?? null
    this.host.patch({ deployModalOpen: true, deployModalProjectId: resolved, error: '' })
  }

  closeDeployModal(): void {
    this.host.patch({ deployModalOpen: false, deployModalProjectId: null })
  }

  openImportModal(): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({ importModalOpen: true, error: '' })
  }

  closeImportModal(): void {
    this.host.setStagedLaunchIspac(null)
    this.host.patch({ importModalOpen: false })
  }

  async buildIspac(input: SsisBuildIspacInput): Promise<SsisBuildIspacView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.buildIspac) throw new Error('SSIS .ispac builder is unavailable in this session.')
    return unwrap(await ssis.buildIspac(input))
  }

  async listCatalog(input: SsisListCatalogInput): Promise<SsisDiffDeployView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.listCatalog) throw new Error('SSISDB catalog browser is unavailable in this session.')
    return unwrap(await ssis.listCatalog(input))
  }

  async diffDeploy(input: SsisDiffDeployInput): Promise<SsisDiffDeployView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.diffDeploy) throw new Error('Pre-Deploy Diff is unavailable in this session.')
    return unwrap(await ssis.diffDeploy(input))
  }

  async deployProject(input: SsisDeployProjectInput): Promise<SsisDeployProjectView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.deployProject) throw new Error('SSISDB deployment is unavailable in this session.')
    return unwrap(await ssis.deployProject(input))
  }

  async pickIspacFile(): Promise<SsisPickedIspacFile | null> {
    const staged = this.host.takeStagedLaunchIspac()
    if (staged) return staged
    const ssis = this.host.api.ssisStudio
    if (!ssis?.pickIspacFile) throw new Error('Local .ispac picker is unavailable in this session.')
    return unwrap(await ssis.pickIspacFile())
  }

  async importProject(input: SsisImportProjectInput): Promise<SsisImportProjectView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.importProject) throw new Error('SSIS project importer is unavailable in this session.')
    const mode = input.mode ?? 'add'
    if (input.openAfterImport !== false) this.host.bumpRestoreSeq()
    const replacesWorkspace = input.openAfterImport !== false && mode === 'replace' && this.host.getSnapshot().workspace.kind !== 'none'
    if (replacesWorkspace && !await this.host.confirmActiveExecutions()) {
      throw new Error('Import canceled: stop running SSIS packages first.')
    }
    if (replacesWorkspace && !await this.host.confirmDirty(undefined, { commitDiscard: false })) {
      throw new Error('Import canceled: save or discard unsaved SSIS Studio changes first.')
    }
    const res = unwrap(await ssis.importProject({ ...input, mode }))
    if (res.workspace) {
      if (replacesWorkspace) {
        this.host.dirtyMap.clear()
        this.host.syncDirtyList()
      }
      this.host.applyWorkspace(res.workspace)
      void this.host.refreshSideLists()
    }
    return res
  }

  openSearchDock(initial?: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly symbolKind?: SsisSymbolKind
    readonly categories?: readonly SsisSearchCategory[]
    readonly solutionId?: string | null
    readonly projectId?: string | null
    readonly autoRun?: boolean
  }): void {
    this.host.workspace?.switchTo('ssis')
    const cur = this.host.getSnapshot()
    const nextMode = initial?.mode ?? cur.searchMode
    const nextQuery = initial?.query !== undefined ? initial.query : cur.searchQuery
    this.host.patch({
      searchDockOpen: true,
      activePanelId: 'ssis-search-dock',
      searchMode: nextMode,
      searchQuery: nextQuery,
      ...(initial?.symbolKind !== undefined ? { searchSymbolKind: initial.symbolKind } : {}),
      ...(initial?.categories !== undefined ? { searchCategories: initial.categories } : {}),
      ...this.searchScopePatch(initial?.solutionId, initial?.projectId),
      searchFocusToken: cur.searchFocusToken + 1,
      searchError: ''
    })
    if (initial?.autoRun && nextQuery.trim().length > 0) {
      void this.runSolutionSearch()
    }
  }

  closeSearchDock(): void {
    const reset = this.pendingSkippedRefresh ? this.invalidateSearch() : undefined
    if (!reset) this.cancelActiveSearch()
    const cur = this.host.getSnapshot()
    const activePanelId = cur.activePanelId === 'ssis-search-dock'
      ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null)
      : cur.activePanelId
    this.host.patch({ ...reset, searchDockOpen: false, searchLoading: false, activePanelId })
  }

  setSearchOptions(patch: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly categories?: readonly SsisSearchCategory[]
    readonly solutionId?: string | null
    readonly projectId?: string | null
    readonly caseSensitive?: boolean
    readonly wholeWord?: boolean
    readonly useRegex?: boolean
    readonly symbolKind?: SsisSymbolKind
  }): void {
    this.host.patch({
      ...(patch.mode !== undefined ? { searchMode: patch.mode } : {}),
      ...(patch.query !== undefined ? { searchQuery: patch.query } : {}),
      ...(patch.categories !== undefined ? { searchCategories: patch.categories } : {}),
      ...this.searchScopePatch(patch.solutionId, patch.projectId),
      ...(patch.caseSensitive !== undefined ? { searchCaseSensitive: patch.caseSensitive } : {}),
      ...(patch.wholeWord !== undefined ? { searchWholeWord: patch.wholeWord } : {}),
      ...(patch.useRegex !== undefined ? { searchUseRegex: patch.useRegex } : {}),
      ...(patch.symbolKind !== undefined ? { searchSymbolKind: patch.symbolKind } : {})
    })
  }

  clearSearchResults(): void {
    this.host.patch(this.invalidateSearch())
  }

  async searchSolution(input: SsisSolutionSearchInput): Promise<SsisSolutionSearchResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.searchSolution) throw new Error('SSIS Studio solution search IPC is unavailable.')
    return unwrap(await ssis.searchSolution(input))
  }

  async findAllReferences(input: SsisFindReferencesInput): Promise<SsisSolutionSearchResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.findAllReferences) throw new Error('SSIS Studio Find All References IPC is unavailable.')
    return unwrap(await ssis.findAllReferences(input))
  }

  async runSolutionSearch(options?: { readonly forceRefresh?: boolean; readonly query?: string }): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.searchSolution || !ssis?.findAllReferences || this.host.isDisposed()) return

    const cur = this.host.getSnapshot()
    const queryText = (options?.query !== undefined ? options.query : cur.searchQuery).trim()
    if (options?.query !== undefined && options.query !== cur.searchQuery) {
      this.host.patch({ searchQuery: options.query })
    }
    if (!queryText) {
      this.clearSearchResults()
      return
    }

    this.cancelActiveSearch()
    const seq = ++this.searchSeq
    const requestId = `ssis-search-${seq}-${Date.now()}`
    this.activeSearchRequestId = requestId
    this.host.patch({ searchLoading: true, searchError: '' })

    try {
      const snap = this.host.getSnapshot()
      const executedMode = snap.searchMode
      const unloaded = unloadedProjectsInScope(activeWorkspacesFromSnapshot(snap), snap.searchSolutionId, snap.searchProjectId).map(({ id, name }) => ({ id, name }))
      const result = executedMode === 'references'
        ? await this.findAllReferences({
          symbolName: queryText,
          symbolKind: snap.searchSymbolKind,
          ...(snap.searchSolutionId ? { solutionId: snap.searchSolutionId } : {}),
          ...(snap.searchProjectId ? { projectId: snap.searchProjectId } : {}),
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
          requestId
        })
        : await this.searchSolution({
          pattern: queryText,
          ...(snap.searchCategories.length > 0 ? { categories: snap.searchCategories } : {}),
          ...(snap.searchSolutionId ? { solutionId: snap.searchSolutionId } : {}),
          ...(snap.searchProjectId ? { projectId: snap.searchProjectId } : {}),
          caseSensitive: snap.searchCaseSensitive,
          wholeWord: snap.searchWholeWord,
          useRegex: snap.searchUseRegex,
          ...(options?.forceRefresh ? { forceRefresh: true } : {}),
          requestId
        })
      if (this.host.isDisposed() || this.activeSearchRequestId !== requestId) return
      this.host.patch({
        searchResult: result,
        searchUnloadedProjects: unloaded,
        searchExecutedQuery: queryText,
        searchExecutedMode: executedMode,
        searchLoading: false,
        searchError: ''
      })
    } catch (error) {
      if (this.host.isDisposed() || this.activeSearchRequestId !== requestId) return
      this.host.patch({ searchLoading: false, searchError: error instanceof Error ? error.message : 'SSIS solution search failed.' })
    } finally {
      if (this.activeSearchRequestId === requestId) this.activeSearchRequestId = null
    }
  }

  /** Loads the projects the shown search left out because they were unloaded, and searches again. One that fails does not stop the others. */
  async loadSkippedProjects(readProject: (projectId: string) => Promise<void>): Promise<void> {
    // A newer query in this scope still benefits from loading, but a scope change must not restart the search.
    const refresh = Symbol()
    this.pendingSkippedRefresh = refresh
    const skipped = this.host.getSnapshot().searchUnloadedProjects
    this.host.patch({ searchLoading: true })
    await this.host.runBusy(async () => {
      const failures: string[] = []
      for (const project of skipped) {
        if (this.host.isDisposed()) return
        const workspaces = activeWorkspacesFromSnapshot(this.host.getSnapshot())
        if (projectByIdInWorkspaces(workspaces, project.id)?.state !== 'unloaded') continue
        try { await readProject(project.id) }
        catch (error) { failures.push(`${project.name} could not be loaded: ${error instanceof Error ? error.message : 'The SSIS Studio operation failed.'}`) }
      }
      if (failures.length > 0) throw new Error(failures.join(' '))
    })
    if (refresh !== this.pendingSkippedRefresh) return
    await this.runSolutionSearch()
    if (refresh === this.pendingSkippedRefresh) this.pendingSkippedRefresh = undefined
  }

  async runFindAllReferences(symbolName: string, symbolKind: SsisSymbolKind = 'auto'): Promise<void> {
    this.openSearchDock({ mode: 'references', query: symbolName, symbolKind, autoRun: true })
  }

  navigateToSearchTarget(
    target: SsisSearchJumpTarget,
    match?: SsisSolutionSearchMatch,
    options?: { readonly openTimeline?: boolean }
  ): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({
      pendingNavigationTarget: {
        seq: ++this.navigationSeq,
        target,
        ...(match ? { match } : {}),
        ...(options?.openTimeline ? { openTimeline: true } : {})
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
    this.host.workspace?.switchTo('ssis')
    this.host.patch({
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

  /**
   * Lists shared scripts and blueprints for every open solution and shows both in one update, so the tree moves once.
   * `opened` are the solutions whose tree waits for it; a slow listing stops holding them after `libraryHoldMs`.
   */
  async refreshLibraries(opened: readonly string[]): Promise<void> {
    const release = () => {
      const { librariesLoading } = this.host.getSnapshot()
      return librariesLoading.some(id => opened.includes(id)) ? { librariesLoading: librariesLoading.filter(id => !opened.includes(id)) } : {}
    }
    const hold = opened.length > 0 ? setTimeout(() => { if (!this.host.isDisposed()) this.host.patch(release()) }, libraryHoldMs) : undefined
    const ids = this.openSolutionKeys()
    const [scripts, blueprints] = await Promise.all([this.listSharedScripts(ids), this.listBlueprints(ids)])
    clearTimeout(hold)
    if (this.host.isDisposed()) return
    this.host.patch({ ...this.sharedScriptsPatch(ids, scripts), ...this.blueprintsPatch(ids, blueprints), ...release() })
  }

  private openSolutionKeys(): readonly string[] {
    return activeWorkspacesFromSnapshot(this.host.getSnapshot()).map(solutionKeyOf).filter(Boolean)
  }

  private listSharedScripts(ids: readonly string[]): Promise<LibraryLists<SsisSharedScriptIndexEntry>> {
    return this.listLibrary(ids, this.host.api.ssisStudio?.listSharedScripts, value => value.sharedScripts)
  }

  private listBlueprints(ids: readonly string[]): Promise<LibraryLists<SsisBlueprintSummaryView>> {
    return this.listLibrary(ids, this.host.api.ssisStudio?.listBlueprints, value => value.blueprints)
  }

  /** Leaves out a solution whose projects are all unloaded: it would list nothing, and the tree keeps what it last listed. */
  private async listLibrary<R, T>(
    ids: readonly string[],
    list: ((input: { readonly solutionId: string }) => Promise<ApiResult<R>>) | undefined,
    itemsOf: (value: R) => readonly T[]
  ): Promise<LibraryLists<T>> {
    if (!list) return {}
    const available = (id: string) => {
      const solution = this.host.solutionById(id)
      return !solution || librariesAvailable(solution)
    }
    const results = await Promise.all(ids.filter(available).map(async id => ({ id, res: await list({ solutionId: id }).catch(() => null) })))
    return Object.fromEntries(results.flatMap(({ id, res }) => res?.ok && available(id) ? [[id, itemsOf(res.value)]] : []))
  }

  private sharedScriptsPatch(ids: readonly string[], listed: LibraryLists<SsisSharedScriptIndexEntry>): Partial<SsisStudioSnapshot> {
    if (Object.keys(listed).length === 0) return {}
    const latest = this.host.getSnapshot()
    const sharedScriptsBySolution = { ...latest.sharedScriptsBySolution, ...listed }
    return { sharedScriptsBySolution, sharedScripts: sharedScriptsBySolution[latest.activeSolutionId ?? ids[0]!] ?? [] }
  }

  private blueprintsPatch(ids: readonly string[], listed: LibraryLists<SsisBlueprintSummaryView>): Partial<SsisStudioSnapshot> {
    if (Object.keys(listed).length === 0) return {}
    const latest = this.host.getSnapshot()
    const blueprintsBySolution = { ...latest.blueprintsBySolution, ...listed }
    return { blueprintsBySolution, blueprints: blueprintsBySolution[latest.activeSolutionId ?? ids[0]!] ?? [] }
  }

  async refreshSharedScripts(solutionId?: string): Promise<readonly SsisSharedScriptIndexEntry[]> {
    if (!this.host.api.ssisStudio?.listSharedScripts || this.host.isDisposed()) return []
    const ids = solutionId ? [solutionId] : this.openSolutionKeys()
    if (ids.length === 0) return []
    const listed = await this.listSharedScripts(ids)
    if (!this.host.isDisposed() && Object.keys(listed).length > 0) this.host.patch(this.sharedScriptsPatch(ids, listed))
    const latest = this.host.getSnapshot()
    return sharedScriptsForSolution(latest, solutionId)
  }

  async scanScriptContract(input: SsisScriptScanContractInput): Promise<SsisScriptScanContractView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.scanScriptContract) throw new Error('Script contract scanner is unavailable in this session.')
    return unwrap(await ssis.scanScriptContract(input))
  }

  async updateScriptBindings(input: SsisScriptUpdateBindingsInput): Promise<SsisScriptUpdateBindingsView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.updateScriptBindings) throw new Error('Script binding editor is unavailable in this session.')
    const updated = unwrap(await ssis.updateScriptBindings(input))
    const owner = this.host.solutionForProject(input.projectId)
    void this.refreshSharedScripts(owner?.solutionId)
    return updated
  }

  async detachSharedScript(input: SsisScriptDetachInput): Promise<SsisScriptDetachView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.detachSharedScript) throw new Error('Detach to Local Copy is unavailable in this session.')
    const detached = unwrap(await ssis.detachSharedScript(input))
    const owner = this.host.solutionForProject(input.projectId)
    void this.refreshSharedScripts(owner?.solutionId)
    return detached
  }

  async refreshBlueprints(solutionId?: string): Promise<readonly SsisBlueprintSummaryView[]> {
    if (!this.host.api.ssisStudio?.listBlueprints || this.host.isDisposed()) return []
    const ids = solutionId ? [solutionId] : this.openSolutionKeys()
    if (ids.length === 0) return []
    const listed = await this.listBlueprints(ids)
    if (!this.host.isDisposed() && Object.keys(listed).length > 0) this.host.patch(this.blueprintsPatch(ids, listed))
    const latest = this.host.getSnapshot()
    return blueprintsForSolution(latest, solutionId)
  }

  async getBlueprint(name: string, solutionId?: string): Promise<SsisBlueprintGetResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.getBlueprint) throw new Error('Blueprint viewer is unavailable in this session.')
    return unwrap(await ssis.getBlueprint(name, solutionId ? { solutionId } : undefined))
  }

  async saveBlueprint(input: SsisBlueprintSaveInput): Promise<SsisBlueprintSaveResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.saveBlueprint) throw new Error('Save as Blueprint is unavailable in this session.')
    const saved = unwrap(await ssis.saveBlueprint(input))
    const owner = input.packageId ? this.host.solutionForPackage(input.packageId) : undefined
    void this.refreshBlueprints(owner?.solutionId)
    return saved
  }

  async instantiateBlueprint(input: SsisBlueprintInstantiateInput): Promise<SsisBlueprintInstantiateResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.instantiateBlueprint) throw new Error('Blueprint instantiation is unavailable in this session.')
    const result = unwrap(await ssis.instantiateBlueprint(input))
    const owner = this.host.solutionForPackage(input.packageId)
    void this.refreshSharedScripts(owner?.solutionId)
    return result
  }

  async deleteBlueprint(input: SsisBlueprintDeleteInput): Promise<SsisBlueprintDeleteResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.deleteBlueprint) throw new Error('Delete Blueprint is unavailable in this session.')
    const result = unwrap(await ssis.deleteBlueprint(input))
    void this.refreshBlueprints(input.solutionId)
    return result
  }

  async insertSharedScript(input: SsisInsertSharedScriptInput): Promise<SsisInsertSharedScriptResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.insertSharedScript) throw new Error('Insert Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.insertSharedScript(input))
    const owner = this.host.solutionForPackage(input.packageId)
    void this.refreshSharedScripts(owner?.solutionId)
    return result
  }

  openBlueprintUpdateModal(filter?: SsisBlueprintCheckUpdatesInput): void {
    this.host.workspace?.switchTo('ssis')
    this.host.patch({
      blueprintUpdateModalOpen: true,
      blueprintUpdateFilter: filter && (filter.packageId || filter.blueprintName || filter.solutionId) ? filter : null
    })
  }

  closeBlueprintUpdateModal(): void {
    if (!this.host.getSnapshot().blueprintUpdateModalOpen) return
    this.host.patch({ blueprintUpdateModalOpen: false, blueprintUpdateFilter: null })
  }

  async checkBlueprintUpdates(input?: SsisBlueprintCheckUpdatesInput): Promise<SsisBlueprintCheckUpdatesResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.checkBlueprintUpdates) throw new Error('Check for Blueprint Updates is unavailable in this session.')
    return unwrap(await ssis.checkBlueprintUpdates(input))
  }

  async previewBlueprintReapply(input: SsisBlueprintPreviewReapplyInput): Promise<SsisBlueprintPreviewReapplyResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.previewBlueprintReapply) throw new Error('Blueprint update preview is unavailable in this session.')
    return unwrap(await ssis.previewBlueprintReapply(input))
  }

  hasDirtyPackageEdits(packageId: string): boolean {
    if (this.host.dirtyMap.has(`ssis-vars:${packageId}`)) return true
    for (const key of this.host.dirtyMap.keys()) {
      if (isPackageDesignerDirtyDoc(key, packageId)) return true
    }
    return false
  }

  async reapplyBlueprint(input: SsisBlueprintReapplyInput): Promise<SsisBlueprintReapplyResult> {
    if (this.hasDirtyPackageEdits(input.packageId)) {
      throw new Error('Save or discard unsaved changes in this package before re-applying a blueprint.')
    }
    const ssis = this.host.api.ssisStudio
    if (!ssis?.reapplyBlueprint) throw new Error('Blueprint re-apply is unavailable in this session.')
    const result = unwrap(await ssis.reapplyBlueprint(input))
    if (result.applied && !this.host.isDisposed()) this.host.raisePackageReload([input.packageId])
    const owner = this.host.solutionForPackage(input.packageId)
    void this.refreshBlueprints(owner?.solutionId)
    void this.refreshSharedScripts(owner?.solutionId)
    return result
  }
}
