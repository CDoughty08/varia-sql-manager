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
} from '../../../../shared/ssis-studio/script-lang'
import type {
  SsisScriptEnsureExternalizedInput,
  SsisScriptEnsureExternalizedView,
  SsisScriptInspectTargetInput,
  SsisScriptInspectTargetView,
  SsisScriptLinkSharedInput,
  SsisScriptLinkSharedView,
  SsisScriptPromoteToSharedInput,
  SsisScriptPromoteToSharedView,
  SsisScriptSyncWrappersInput,
  SsisScriptSyncWrappersView,
  SsisScriptUpdateConfigInput,
  SsisScriptUpdateConfigView
} from '../../../../shared/ssis-studio/scripts'
import type { Disposable } from '../../core/types'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../../services/files'
import { isPackageDesignerDirtyDoc, isPackageDirtyDoc, saveOneByOne, ssisEditorPackageId, ssisEditorsWithChanges, waitForLink, type SsisEditorKind } from './changed-files'
import { unwrap, type RegisterDirtyDocumentOptions, type SsisOpenPackageRef, type SsisServiceHost } from './types'

/**
 * Manages dirty document registration/confirmation, active panel/tab save & close helpers,
 * open package refs, and legacy single-script session compatibility for `SsisStudioService`.
 */
export class SsisDirtyAndPanelsController {
  private openingScriptKey: string | null = null
  private panelCloseHandler: ((panelId: string) => Promise<boolean> | boolean) | null = null
  private activePropertiesTargetProvider: (() => { readonly dirtyDocId?: string; readonly livePackageId?: string } | null) | null = null
  private shownVariablesPackage: (() => string | undefined) | null = null
  private hasPackageTab: ((packageId: string) => boolean) | null = null
  /** What opens once the question about a package's unsaved properties is answered: the latest request for it. */
  private readonly openingPackages = new Map<string, () => void>()
  private readonly discardListeners = new Set<(docId: string) => void>()

  readonly dirtyCloseGuard: SsisDirtyCloseGuard = {
    dirtyDocuments: () => this.host.getSnapshot().dirtyDocuments,
    saveDocument: async id => {
      await waitForLink(this.host, id)
      const entry = this.host.dirtyMap.get(id)
      if (!entry) return true
      const saved = await entry.onSave()
      if (saved && this.host.dirtyMap.get(id) === entry) {
        this.host.dirtyMap.delete(id)
        this.host.syncDirtyList()
      }
      return saved
    },
    documentRevision: id => this.host.dirtyMap.get(id)?.doc.revision,
    cancelClose: (id, answered = []) => {
      const { dirtyMap } = this.host
      for (const other of answered) dirtyMap.get(other)?.onStay?.()
      // A package has no window of its own to bring forward: the editor asked about last stands in for it.
      if (id !== undefined) [id, ...[...answered].reverse()].map(other => dirtyMap.get(other)?.onCancel).find(raise => raise)?.()
    },
    prepareClose: id => { this.host.dirtyMap.get(id)?.onPrepare?.() },
    leaveDocument: async id => { await this.host.dirtyMap.get(id)?.onLeave?.() }
  }

  constructor(
    private readonly host: SsisServiceHost,
    private readonly closeSearchDock: () => void,
    private readonly closeSemanticDiff: () => void
  ) {}

  registerPanelCloseHandler(handler: (panelId: string) => Promise<boolean> | boolean): Disposable {
    this.panelCloseHandler = handler
    return { dispose: () => { if (this.panelCloseHandler === handler) this.panelCloseHandler = null } }
  }

  clearPanelCloseHandler(): void {
    this.panelCloseHandler = null
  }

  registerActivePropertiesTargetProvider(
    provider: () => { readonly dirtyDocId?: string; readonly livePackageId?: string } | null
  ): Disposable {
    this.activePropertiesTargetProvider = provider
    return { dispose: () => { if (this.activePropertiesTargetProvider === provider) this.activePropertiesTargetProvider = null } }
  }

  /** The package whose variables the Variables pane shows, which need not be the one whose tab is in front. */
  registerVariablesPackageProvider(provider: () => string | undefined): Disposable {
    this.shownVariablesPackage = provider
    return { dispose: () => { if (this.shownVariablesPackage === provider) this.shownVariablesPackage = null } }
  }

  /** The unsaved edits in the Variables pane. Another package can have some too, out of view. */
  private shownVariablesDocs(): readonly SsisDirtyDocument[] {
    const packageId = this.shownVariablesPackage?.()
    return packageId === undefined ? [] : this.host.getSnapshot().dirtyDocuments.filter(doc => doc.id === `ssis-vars:${packageId}`)
  }

  /** The document tabs, which also hold packages restored at startup that `openPackages` does not have. */
  registerPackageTabProvider(provider: (packageId: string) => boolean): Disposable {
    this.hasPackageTab = provider
    return { dispose: () => { if (this.hasPackageTab === provider) this.hasPackageTab = null } }
  }

  onDidDiscardDirtyDocument(listener: (docId: string) => void): Disposable {
    this.discardListeners.add(listener)
    return { dispose: () => { this.discardListeners.delete(listener) } }
  }

  private emitDiscarded(docId: string): void {
    for (const listener of [...this.discardListeners]) listener(docId)
  }

  registerDirtyDocument(doc: SsisDirtyDocument, onSave: () => Promise<boolean>, options?: RegisterDirtyDocumentOptions): Disposable {
    this.host.dirtyMap.set(doc.id, { doc, onSave, ...options })
    this.host.syncDirtyList()
    return {
      dispose: () => {
        if (this.host.dirtyMap.get(doc.id)?.doc === doc) {
          this.host.dirtyMap.delete(doc.id)
          this.host.syncDirtyList()
        }
      }
    }
  }

  markDocumentClean(id: string): void {
    if (this.host.dirtyMap.delete(id)) this.host.syncDirtyList()
  }

  /** Drops a document's unsaved edits without asking, for a user who already chose to lose them. */
  discardDirtyDocument(docId: string): void {
    this.markDocumentClean(docId)
    this.emitDiscarded(docId)
  }

  async confirmDirtyDocument(docId: string): Promise<boolean> {
    this.dirtyCloseGuard.prepareClose?.(docId)
    const entry = this.host.dirtyMap.get(docId)
    if (!entry) return true
    const { doc } = entry
    const decision = unwrap(await this.host.api.confirmClose(doc.name))
    if (this.host.isDisposed()) return false
    if (decision === 'cancel') {
      this.dirtyCloseGuard.cancelClose?.(doc.id)
      return false
    }
    if (decision === 'save') {
      const saved = await this.dirtyCloseGuard.saveDocument(doc.id)
      if (!saved || this.host.isDisposed()) return false
      if (this.host.dirtyMap.get(doc.id)?.doc.revision !== undefined) {
        this.host.patch({ error: `${doc.name} changed while saving. Review the latest changes before closing.` })
        return false
      }
    } else {
      const current = this.host.dirtyMap.get(doc.id)
      if (current && current.doc.revision !== doc.revision) {
        this.host.patch({ error: `${doc.name} changed while confirming close. Review the latest changes before closing.` })
        return false
      }
      this.markDocumentClean(doc.id)
      this.emitDiscarded(doc.id)
    }
    return true
  }

  private async confirmDirtyBySelector(
    selectDocs: () => readonly SsisDirtyDocument[],
    options?: { readonly commitDiscard?: boolean }
  ): Promise<boolean> {
    const commitDiscard = options?.commitDiscard ?? true, discardedRevisions = new Map<string, number>()
    let canceledId: string | undefined, settled = false
    try {
      do {
        settled = await this.askDirtyBySelector(selectDocs, discardedRevisions, id => { canceledId = id })
        if (settled && commitDiscard) for (const id of [...discardedRevisions.keys()]) {
          this.discardDirtyDocument(id)
          discardedRevisions.delete(id)
        }
        // The editor that linked applies the rest of its changes after the link, which may be new ones to ask about.
      } while (settled && await this.host.packageLinks.whenFree())
    } finally {
      if (!settled && !this.host.isDisposed()) this.dirtyCloseGuard.cancelClose?.(canceledId, [...discardedRevisions.keys()])
    }
    return settled
  }

  private async askDirtyBySelector(
    selectDocs: () => readonly SsisDirtyDocument[],
    discardedRevisions: Map<string, number>,
    canceled: (id: string) => void
  ): Promise<boolean> {
    const skippedIds = new Set<string>()
    for (;;) {
      const nextDoc = selectDocs().find(doc => !discardedRevisions.has(doc.id) && !skippedIds.has(doc.id))
      if (!nextDoc) break
      this.dirtyCloseGuard.prepareClose?.(nextDoc.id)
      const liveEntry = this.host.dirtyMap.get(nextDoc.id)
      const doc = liveEntry?.doc ?? nextDoc
      const decision = unwrap(await this.host.api.confirmClose(doc.name))
      if (this.host.isDisposed()) return false
      if (decision === 'cancel') {
        canceled(doc.id)
        return false
      }
      if (decision === 'save') {
        const saved = await this.dirtyCloseGuard.saveDocument(doc.id)
        if (!saved || this.host.isDisposed()) return false
        if (this.host.dirtyMap.get(doc.id)?.doc.revision !== undefined) {
          throw new Error(`${doc.name} changed while saving. Review the latest changes before closing.`)
        }
        if (!liveEntry) skippedIds.add(doc.id)
      } else {
        await this.dirtyCloseGuard.leaveDocument?.(doc.id)
        if (this.host.isDisposed()) return false
        const current = this.host.dirtyMap.get(doc.id)
        if (current && current.doc.revision !== doc.revision) {
          throw new Error(`${doc.name} changed while confirming close. Review the latest changes before closing.`)
        }
        if (current) discardedRevisions.set(doc.id, doc.revision)
        else skippedIds.add(doc.id)
      }
    }
    for (const [id, approvedRev] of discardedRevisions) {
      const current = this.host.dirtyMap.get(id)
      if (current && current.doc.revision !== approvedRev) {
        throw new Error(`${current.doc.name} changed while confirming close. Review the latest changes before closing.`)
      }
    }
    return true
  }

  async confirmDirtyDocs(docs: readonly SsisDirtyDocument[], options?: { readonly commitDiscard?: boolean }): Promise<boolean> {
    if (docs.length === 0) return true
    const initialIds = new Set(docs.map(doc => doc.id))
    const editorPackageIds = [...new Set(docs.map(ssisEditorPackageId).filter(id => !!id))] as string[]
    return this.confirmDirtyBySelector(() => {
      const live = this.host.getSnapshot().dirtyDocuments
      const matched = live.filter(doc =>
        initialIds.has(doc.id)
        || editorPackageIds.some(pkgId => isPackageDesignerDirtyDoc(doc.id, pkgId))
      )
      if (matched.length > 0) return matched
      return docs.filter(doc => this.host.dirtyMap.has(doc.id))
    }, options)
  }

  async confirmDirty(
    scope?: string | ReadonlySet<string>,
    options?: { readonly commitDiscard?: boolean; readonly packageIds?: ReadonlySet<string> }
  ): Promise<boolean> {
    return this.confirmDirtyBySelector(() => {
      const all = this.host.getSnapshot().dirtyDocuments
      if (!scope && !options?.packageIds) return all
      return all.filter(doc => {
        if (typeof scope === 'string' && doc.projectId === scope) return true
        if (scope instanceof Set && doc.projectId && scope.has(doc.projectId)) return true
        return [...options?.packageIds ?? []].some(pkgId => isPackageDirtyDoc(doc, pkgId))
      })
    }, options)
  }

  private async confirmDirtyScript(sessionId: string): Promise<boolean> {
    const prefix = `ssis-script:${sessionId}:`
    return this.confirmDirtyDocs(this.host.getSnapshot().dirtyDocuments.filter(doc => doc.id.startsWith(prefix)))
  }

  setActivePanel(panelId: string | null): void {
    const cur = this.host.getSnapshot()
    const nextPkgId = panelId?.startsWith('ssis-pkg-') ? panelId.slice('ssis-pkg-'.length) : cur.activePackageId
    const validPkgId = nextPkgId && cur.openPackages.some(p => p.id === nextPkgId) ? nextPkgId : cur.activePackageId
    if (cur.activePanelId === panelId && cur.activePackageId === validPkgId) return
    this.host.patch({ activePanelId: panelId, activePackageId: validPkgId })
  }

  private activeDirtyIds(): string[] {
    const snap = this.host.getSnapshot()
    const panelId = snap.activePanelId
    if (panelId) {
      if (panelId === 'ssis-start' || panelId === 'ssis-explorer' || panelId === 'ssis-search-dock' || panelId === 'ssis-semantic-diff' || panelId.startsWith('ssis-env-matrix-')) return []
      if (panelId === 'ssis-script') {
        if (!snap.activeScriptSession) return []
        const prefix = `ssis-script:${snap.activeScriptSession.sessionId}:`
        return snap.dirtyDocuments.filter(doc => doc.id.startsWith(prefix)).map(doc => doc.id)
      }
      if (panelId.startsWith('ssis-pkg-')) {
        const pkgId = panelId.slice('ssis-pkg-'.length)
        return snap.dirtyDocuments.filter(doc => isPackageDesignerDirtyDoc(doc.id, pkgId)).map(doc => doc.id)
      }
      if (panelId.startsWith('ssis-params-')) {
        const projectId = panelId.slice('ssis-params-'.length)
        return snap.dirtyDocuments.filter(doc => doc.id === `ssis-params:${projectId}`).map(doc => doc.id)
      }
      if (panelId === 'ssis-variables-dock') return this.shownVariablesDocs().map(doc => doc.id)
      if (panelId === 'ssis-properties-dock') {
        const target = this.activePropertiesTargetProvider?.()
        if (target?.livePackageId) {
          const pkgId = target.livePackageId
          return snap.dirtyDocuments.filter(doc => isPackageDesignerDirtyDoc(doc.id, pkgId)).map(doc => doc.id)
        }
        if (target?.dirtyDocId) {
          return snap.dirtyDocuments.some(doc => doc.id === target.dirtyDocId) ? [target.dirtyDocId] : []
        }
        const propDocs = snap.dirtyDocuments.filter(doc => doc.id.startsWith('ssis-props:'))
        if (propDocs.length > 0) return propDocs.map(doc => doc.id)
        if (snap.activePackageId) {
          const pkgId = snap.activePackageId
          return snap.dirtyDocuments.filter(doc => isPackageDesignerDirtyDoc(doc.id, pkgId)).map(doc => doc.id)
        }
        return []
      }
    }
    if (snap.activeScriptSession) {
      const prefix = `ssis-script:${snap.activeScriptSession.sessionId}:`
      return snap.dirtyDocuments.filter(doc => doc.id.startsWith(prefix)).map(doc => doc.id)
    }
    if (snap.activePackageId) {
      const pkgId = snap.activePackageId
      const ids = snap.dirtyDocuments.filter(doc => isPackageDesignerDirtyDoc(doc.id, pkgId) || doc.id === `ssis-vars:${pkgId}`).map(doc => doc.id)
      if (ids.length > 0) return ids
    }
    if (snap.selectedNodeKey) {
      const ids = snap.dirtyDocuments.filter(doc => doc.projectId && snap.selectedNodeKey!.includes(doc.projectId)).map(doc => doc.id)
      if (ids.length > 0) return ids
    }
    return snap.dirtyDocuments.length === 1 ? [snap.dirtyDocuments[0]!.id] : []
  }

  canSaveActive(): boolean { return this.activeDirtyIds().length > 0 }
  saveActive(): Promise<boolean> {
    // Once it has saved, the Variables pane can move on to another package, which is not what was to be saved.
    const shown = this.host.getSnapshot().activePanelId === 'ssis-variables-dock' ? this.activeDirtyIds() : undefined
    return saveOneByOne(this.dirtyCloseGuard, this.host.dirtyMap, () => shown ?? this.activeDirtyIds())
  }
  hasDirtyDocuments(): boolean { return this.host.getSnapshot().dirtyDocuments.length > 0 }
  saveAllDirty(): Promise<boolean> { return saveOneByOne(this.dirtyCloseGuard, this.host.dirtyMap, () => this.host.getSnapshot().dirtyDocuments.map(doc => doc.id)) }
  canCloseActive(): boolean {
    const snap = this.host.getSnapshot()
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
    const snap = this.host.getSnapshot()
    const panelId = snap.activePanelId
    if (panelId) {
      if (panelId === 'ssis-start' || panelId === 'ssis-explorer') return false
      if (panelId === 'ssis-script') return snap.activeScriptSession ? this.closeScript() : false
      if (panelId === 'ssis-semantic-diff') { if (!snap.semanticDiffOpen) return false; this.closeSemanticDiff(); return true }
      if (panelId === 'ssis-search-dock') { if (!snap.searchDockOpen) return false; this.closeSearchDock(); return true }
      if (panelId.startsWith('ssis-pkg-')) return this.closePackageGuarded(panelId.slice('ssis-pkg-'.length))
      if (panelId.startsWith('ssis-params-') || panelId.startsWith('ssis-env-matrix-') || panelId === 'ssis-variables-dock') {
        if (this.panelCloseHandler) return await this.panelCloseHandler(panelId)
        if (panelId.startsWith('ssis-params-')) return this.confirmDirtyDocument(`ssis-params:${panelId.slice('ssis-params-'.length)}`)
        if (panelId === 'ssis-variables-dock') return this.confirmDirtyDocs(this.shownVariablesDocs())
        return true
      }
      return false
    }
    if (snap.activeScriptSession) return this.closeScript()
    if (snap.semanticDiffOpen) { this.closeSemanticDiff(); return true }
    if (snap.activePackageId) return this.closePackageGuarded(snap.activePackageId)
    return false
  }

  /** `opened` runs as the package opens: at once, or after the user has answered for its unsaved properties, and never on Cancel. */
  openPackage(pkg: SsisOpenPackageRef, opened?: () => void): void {
    const closedPropsDocId = `ssis-props:package:${pkg.id}`
    const open = (): void => { this.openPackageNow(pkg); opened?.() }
    // A package that has a tab only comes to the front: its designer takes the edits made in Properties once it has loaded.
    if (this.host.dirtyMap.has(closedPropsDocId) && !this.hasPackageTab?.(pkg.id)) {
      const asked = this.openingPackages.has(pkg.id)
      this.openingPackages.set(pkg.id, open)
      if (!asked) void this.openPackageOnceAnswered(pkg.id, closedPropsDocId)
      return
    }
    open()
  }

  private async openPackageOnceAnswered(packageId: string, closedPropsDocId: string): Promise<void> {
    let open: (() => void) | undefined
    try {
      if (await this.confirmDirtyDocument(closedPropsDocId) && !this.host.isDisposed()) open = this.openingPackages.get(packageId)
    } catch (error) {
      if (!this.host.isDisposed()) this.host.patch({ error: error instanceof Error ? error.message : 'Could not open package.' })
    } finally {
      this.openingPackages.delete(packageId)
    }
    open?.()
  }

  private openPackageNow(pkg: SsisOpenPackageRef): void {
    this.host.workspace?.switchTo('ssis')
    const cur = this.host.getSnapshot()
    const resolvedSolId = pkg.solutionId ?? (pkg.projectId ? this.host.solutionForProject(pkg.projectId)?.solutionId : this.host.solutionForPackage(pkg.id)?.solutionId)
    const normalized: SsisOpenPackageRef = resolvedSolId ? { ...pkg, solutionId: resolvedSolId } : pkg
    const existing = cur.openPackages.find(item => item.id === normalized.id)
    const openPackages = existing
      ? (existing.name === normalized.name && existing.projectId === normalized.projectId && existing.solutionId === normalized.solutionId
          ? cur.openPackages
          : cur.openPackages.map(item => (item.id === normalized.id ? normalized : item)))
      : [...cur.openPackages, normalized]
    this.host.patch({ openPackages, activePackageId: normalized.id, activePanelId: `ssis-pkg-${normalized.id}`, packageActivationSeq: cur.packageActivationSeq + 1 })
  }

  syncActivePackageFromDock(packageId: string | null): void {
    const cur = this.host.getSnapshot()
    if (cur.activePackageId === packageId) return
    if (packageId && !cur.openPackages.some(p => p.id === packageId)) return
    this.host.patch({ activePackageId: packageId })
  }

  closePackage(packageId: string): void {
    this.host.detachActiveDataViewers(packageId)
    this.host.scrubDataViewers(packageId)
    const cur = this.host.getSnapshot()
    const openPackages = cur.openPackages.filter(item => item.id !== packageId)
    const activePackageId = cur.activePackageId === packageId ? (openPackages[openPackages.length - 1]?.id ?? null) : cur.activePackageId
    const activePanelId = cur.activePanelId === `ssis-pkg-${packageId}` ? (activePackageId ? `ssis-pkg-${activePackageId}` : null) : cur.activePanelId
    this.host.patch({ openPackages, activePackageId, activePanelId })
  }

  /** Asks about the package's open editors with changes; `kinds` narrows it to the ones that are about to go. */
  async confirmPackageEditorsDirty(packageId: string, kinds?: readonly SsisEditorKind[]): Promise<boolean> {
    try {
      const ok = await this.confirmDirtyBySelector(
        () => ssisEditorsWithChanges(this.host.getSnapshot().dirtyDocuments, packageId, kinds)
      )
      return ok && !this.host.isDisposed()
    } catch (error) {
      this.host.patch({ error: error instanceof Error ? error.message : 'Could not confirm open editor changes.' })
      return false
    }
  }

  async confirmPackageDirty(packageId: string): Promise<boolean> {
    try {
      const ok = await this.confirmDirtyBySelector(
        () => this.host.getSnapshot().dirtyDocuments.filter(doc => isPackageDesignerDirtyDoc(doc.id, packageId))
      )
      return ok && !this.host.isDisposed()
    } catch (error) {
      this.host.patch({ error: error instanceof Error ? error.message : 'Could not close package.' })
      return false
    }
  }

  async closePackageGuarded(packageId: string): Promise<boolean> {
    if (!await this.confirmPackageDirty(packageId)) return false
    this.closePackage(packageId)
    return true
  }

  async openScript(
    input: SsisScriptOpenInput,
    options?: { readonly forceReopen?: boolean }
  ): Promise<SsisScriptEditorSession | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.openScript) return undefined
    this.host.workspace?.switchTo('ssis')
    const ownerKey = input.projectId ?? input.packageId ?? ''
    const current = this.host.getSnapshot().activeScriptSession
    const sameSession = Boolean(
      current
      && current.projectId === ownerKey
      && current.sourcePath === input.sourcePath
      && (!input.targetId || current.targetId === input.targetId)
    )
    if (!options?.forceReopen && sameSession && current) {
      if (this.host.getSnapshot().activePanelId !== 'ssis-script') {
        this.host.patch({ activePanelId: 'ssis-script' })
      }
      return current
    }
    const targetKey = `${ownerKey}\0${input.sourcePath}`
    if (this.openingScriptKey === targetKey) return undefined
    this.openingScriptKey = targetKey
    try {
      return await this.host.runBusy(async () => {
        const prev = this.host.getSnapshot().activeScriptSession
        if (prev) {
          const prevMatches = prev.projectId === ownerKey
            && prev.sourcePath === input.sourcePath
            && (!input.targetId || prev.targetId === input.targetId)
          if (!options?.forceReopen && prevMatches) {
            if (this.host.getSnapshot().activePanelId !== 'ssis-script') {
              this.host.patch({ activePanelId: 'ssis-script' })
            }
            return prev
          }
          if (!await this.confirmDirtyScript(prev.sessionId)) return undefined
          if (ssis.closeScriptSession) await ssis.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
        }
        const opened = unwrap(await ssis.openScript!(input))
        this.host.patch({ activeScriptSession: opened, activeScriptDiagnostics: [], activeScriptBuildOutcome: null, activePanelId: 'ssis-script' })
        return opened
      })
    } finally {
      if (this.openingScriptKey === targetKey) this.openingScriptKey = null
    }
  }

  setActiveScriptSession(session: SsisScriptEditorSession | null, diagnostics: readonly ScriptLangDiagnosticItem[] = [], buildOutcome: SsisScriptTierABuildOutcome | null = null): void {
    const cur = this.host.getSnapshot()
    const activePanelId = session ? 'ssis-script' : (cur.activePanelId === 'ssis-script' ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null) : cur.activePanelId)
    this.host.patch({ activeScriptSession: session, activeScriptDiagnostics: diagnostics, activeScriptBuildOutcome: buildOutcome, activePanelId })
  }

  async closeScript(): Promise<boolean> {
    const prev = this.host.getSnapshot().activeScriptSession
    if (!prev) return true
    if (!await this.confirmDirtyScript(prev.sessionId)) return false
    const cur = this.host.getSnapshot()
    const activePanelId = cur.activePanelId === 'ssis-script' ? (cur.activePackageId ? `ssis-pkg-${cur.activePackageId}` : null) : cur.activePanelId
    this.host.patch({ activeScriptSession: null, activeScriptDiagnostics: [], activeScriptBuildOutcome: null, activePanelId })
    if (this.host.api.ssisStudio?.closeScriptSession) await this.host.api.ssisStudio.closeScriptSession({ sessionId: prev.sessionId }).catch(() => {})
    return true
  }

  async inspectScriptTarget(input: SsisScriptInspectTargetInput): Promise<SsisScriptInspectTargetView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.inspectScriptTarget) throw new Error('Script target inspection is unavailable in this session.')
    return unwrap(await ssis.inspectScriptTarget(input))
  }

  async ensureScriptExternalized(input: SsisScriptEnsureExternalizedInput): Promise<SsisScriptEnsureExternalizedView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.ensureScriptExternalized) throw new Error('Script externalization is unavailable in this session.')
    const result = unwrap(await ssis.ensureScriptExternalized(input))
    const owner = input.projectId ? this.host.solutionForProject(input.projectId) : this.host.solutionForPackage(input.packageId)
    void this.host.refreshSharedScripts(owner?.solutionId)
    return result
  }

  async updateScriptConfig(input: SsisScriptUpdateConfigInput): Promise<SsisScriptUpdateConfigView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.updateScriptConfig) throw new Error('Script configuration update is unavailable in this session.')
    return unwrap(await ssis.updateScriptConfig(input))
  }

  async syncScriptWrappers(input: SsisScriptSyncWrappersInput): Promise<SsisScriptSyncWrappersView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.syncScriptWrappers) throw new Error('Script wrapper sync is unavailable in this session.')
    return unwrap(await ssis.syncScriptWrappers(input))
  }

  async linkSharedScript(input: SsisScriptLinkSharedInput): Promise<SsisScriptLinkSharedView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.linkSharedScript) throw new Error('Link Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.linkSharedScript(input))
    const owner = input.projectId ? this.host.solutionForProject(input.projectId) : this.host.solutionForPackage(input.packageId)
    void this.host.refreshSharedScripts(owner?.solutionId)
    return result
  }

  async promoteScriptToShared(input: SsisScriptPromoteToSharedInput): Promise<SsisScriptPromoteToSharedView> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.promoteScriptToShared) throw new Error('Promote to Shared Script is unavailable in this session.')
    const result = unwrap(await ssis.promoteScriptToShared(input))
    const owner = input.projectId ? this.host.solutionForProject(input.projectId) : this.host.solutionForPackage(input.packageId)
    void this.host.refreshSharedScripts(owner?.solutionId)
    return result
  }

  async updateScriptManifestReferences(input: SsisScriptUpdateManifestRefsInput): Promise<SsisScriptUpdateManifestRefsResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.updateScriptManifestReferences) throw new Error('Script reference editor is unavailable in this session.')
    return unwrap(await ssis.updateScriptManifestReferences(input))
  }

  async createScriptFile(input: SsisScriptCreateFileInput): Promise<SsisScriptCreateFileResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.createScriptFile) throw new Error('Script file creation is unavailable in this session.')
    return unwrap(await ssis.createScriptFile(input))
  }

  async listSolutionCSharpLibraries(input: SsisScriptListCSharpLibrariesInput): Promise<SsisScriptListCSharpLibrariesResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.listSolutionCSharpLibraries) throw new Error('Solution C# library discovery is unavailable in this session.')
    return unwrap(await ssis.listSolutionCSharpLibraries(input))
  }

  async verifyNuGetPackage(input: SsisScriptVerifyNuGetInput): Promise<SsisScriptVerifyNuGetResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.verifyNuGetPackage) throw new Error('NuGet package verification is unavailable in this session.')
    return unwrap(await ssis.verifyNuGetPackage(input))
  }
}
