import type { ScriptLangDiagnosticItem, SsisScriptEditorSession, SsisScriptOpenInput, SsisScriptTierABuildOutcome } from '../../../shared/ssis-studio/script-lang'
import { SnapshotStore } from '../core/store'
import { gitDiffTitle } from '../../../shared/page-title'
import type { Disposable } from '../core/types'
import type { PackageDesignerSessionStore, PackageSubTab } from './canvas/PackageDesignerSessionStore'
import type { SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import type { SemanticDiffSessionStore } from './diff/SemanticDiffSessionStore'
import type { EnvMatrixSessionStore } from './env-matrix/EnvMatrixSessionStore'
import type { ProjectParamsSessionStore } from './params/ProjectParamsSessionStore'
import type { ColumnLineageStore } from './properties/column-lineage-store'
import type { SsisPropertiesStore } from './properties/properties-store'
import { normalizeScriptSourcePath, scriptSessionKey, type ScriptSessionStore } from './scripts/ScriptSessionStore'
import type { SemanticDiffInitialTarget } from './SemanticDiffView'
import {
  afterCloseDocument, collectWorkspaceValidIds, createSsisSessionStores, dirtyDocIdsForDocument,
  disposeSsisStoreEntryForDocument, maxConcurrentScriptDocuments, moveDocumentInList, pruneSsisStoresForWorkspace,
  reconcileSsisDocumentsForWorkspace, reorderDocumentList, ssisConnectionsDocId, ssisDiffDocId, ssisEnvMatrixDocId,
  ssisOverviewDocId, ssisPackageDocId, ssisParamsDocId, ssisScriptDocId,
  type SsisDocument, type SsisDocumentKind, type SsisDocumentServiceDeps, type SsisDocumentSnapshot
} from './ssis-document-types'
import type { VariablesSessionStore } from './variables/VariablesSessionStore'

export {
  maxConcurrentScriptDocuments, ssisConnectionsDocId, ssisDiffDocId, ssisEnvMatrixDocId, ssisOverviewDocId,
  ssisPackageDocId, ssisParamsDocId, ssisScriptDocId,
  type SsisDocument, type SsisDocumentKind, type SsisDocumentServiceDeps, type SsisDocumentSnapshot
}

/**
 * Owns ordered open SSIS Studio document tabs (`SsisDocument`), `activeId`, `pinned` state,
 * close-successor delegation, unified dirty-close confirmation, and all 6 durable session stores
 * (`packages`, `scripts`, `projectParams`, `envMatrix`, `semanticDiff`, `variables`).
 * Kept separate from `SsisStudioService` so tab/session lifecycle stays cohesive and modular.
 */
export class SsisDocumentService extends SnapshotStore<SsisDocumentSnapshot> implements Disposable {
  readonly packages: PackageDesignerSessionStore
  readonly scripts: ScriptSessionStore
  readonly projectParams: ProjectParamsSessionStore
  readonly envMatrix: EnvMatrixSessionStore
  readonly semanticDiff: SemanticDiffSessionStore
  readonly variables: VariablesSessionStore
  /** Properties pane selection bus, live designer sources and disk-backed drafts. */
  readonly properties: SsisPropertiesStore
  /** Active Data Flow lineage state for the outer Column Lineage pane. */
  readonly columnLineage: ColumnLineageStore

  private successor?: (closingId: string) => string | undefined
  private readonly unsubscribers: (() => void)[] = []
  private readonly openingScriptKeys = new Map<string, Promise<SsisDocument | undefined>>()
  private openEpoch = 0
  private diffCounter = 1
  private prevSolutionIds = new Set<string>()
  private readonly suppressedAutoOverviewKeys = new Set<string>()
  private checking: Promise<void> | undefined
  private disposed = false

  constructor(private readonly deps: SsisDocumentServiceDeps) {
    super({ documents: [], activeId: '', busy: false })
    const { ssisStudio } = deps
    const hasPackageTab = (packageId: string) => this.getSnapshot().documents.some(doc => doc.kind === 'package' && doc.packageId === packageId)
    const stores = createSsisSessionStores(deps, hasPackageTab)
    this.packages = stores.packages
    this.scripts = stores.scripts
    this.projectParams = stores.projectParams
    this.envMatrix = stores.envMatrix
    this.semanticDiff = stores.semanticDiff
    this.variables = stores.variables
    this.properties = stores.properties
    this.columnLineage = stores.columnLineage

    const initSnap = ssisStudio.getSnapshot()
    const initWorkspaces = initSnap.workspaces?.length ? initSnap.workspaces : (initSnap.workspace.kind !== 'none' ? [initSnap.workspace] : [])
    this.prevSolutionIds = new Set(initWorkspaces.map(w => w.solutionId ?? `${w.kind}:${w.name}`).filter(Boolean))
    this.unsubscribers.push(ssisStudio.subscribe(() => this.syncFromStudio()))
    if (ssisStudio.onDidDeactivate) {
      const disp = ssisStudio.onDidDeactivate(() => this.disposeAllSessions())
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.onSolutionClosed) {
      const disp = ssisStudio.onSolutionClosed(() => { this.syncFromStudio() })
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.onDidDiscardDirtyDocument) {
      const disp = ssisStudio.onDidDiscardDirtyDocument(docId => this.properties.discardByDirtyDocId(docId))
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.onDidReloadPackage) {
      const disp = ssisStudio.onDidReloadPackage(packageId => {
        this.packages.discardEdits(packageId)
        this.properties.clearDraft(`package:${packageId}`)
        void this.variables.reload(packageId)
      })
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.registerActivePropertiesTargetProvider) {
      const disp = ssisStudio.registerActivePropertiesTargetProvider(() => this.properties.activeTargetSaveDescriptor())
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.registerVariablesPackageProvider) {
      const disp = ssisStudio.registerVariablesPackageProvider(() => this.variables.boundTarget?.packageId)
      this.unsubscribers.push(() => disp.dispose())
    }
    if (ssisStudio.registerPackageTabProvider) {
      const disp = ssisStudio.registerPackageTabProvider(hasPackageTab)
      this.unsubscribers.push(() => disp.dispose())
    }
  }

  /** Compares open packages with their files when the window gets focus, one check at a time. */
  checkExternalChanges(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.checking ??= this.reviewPackageChanges().catch((error: unknown) => {
      this.deps.notify?.({ key: 'ssis:external-check', severity: 'error', message: error instanceof Error ? error.message : 'The open packages could not be checked for changes.' })
    }).finally(() => { this.checking = undefined })
    return this.checking
  }

  private async reviewPackageChanges(): Promise<void> {
    const names = new Map(this.getSnapshot().documents.flatMap(doc => doc.kind === 'package' && doc.packageId ? [[doc.packageId, doc.name] as const] : []))
    for (const packageId of this.variables.listPackageIds()) if (!names.has(packageId)) names.set(packageId, this.variables.get(packageId)!.packageName)
    const open = [...names].flatMap(([packageId, name]) => {
      const variables = this.variables.fileVersion(packageId)
      const known = [...new Set([...this.packages.fileVersions(packageId), ...variables ? [variables] : []])]
      return known.length ? [{ packageId, name, known }] : []
    })
    await this.deps.ssisStudio.checkExternalChanges?.(open, {
      autoReload: this.deps.autoReload?.() ?? false,
      again: () => { void Promise.resolve(this.checking).then(() => this.checkExternalChanges()) },
      deleted: name => this.deps.notify?.({ key: `ssis:deleted:${name}`, severity: 'warning', message: `${name} was deleted or moved outside Varia SQL Manager. Its tab shows the version that was open.` })
    })
  }

  get(id: string): SsisDocument | undefined { return this.getSnapshot().documents.find(doc => doc.id === id) }
  get active(): SsisDocument | undefined { const snap = this.getSnapshot(); return snap.activeId ? this.get(snap.activeId) : undefined }
  canPopOut(id: string): boolean { const doc = this.get(id); return doc ? (this.deps.canPopOutDocument ? this.deps.canPopOutDocument(doc) : true) : false }
  useCloseSuccessor(successor: (closingId: string) => string | undefined): Disposable {
    this.successor = successor
    return { dispose: () => { if (this.successor === successor) this.successor = undefined } }
  }

  activate(id: string): void {
    const snap = this.getSnapshot()
    const doc = snap.documents.find(d => d.id === id)
    if (!doc) return
    if (snap.activeId !== id) {
      this.publish({ ...snap, activeId: id })
    }
    const ownerSolId = doc.solutionId
      ?? (doc.projectId ? this.deps.ssisStudio.solutionForProject?.(doc.projectId)?.solutionId : undefined)
      ?? (doc.packageId ? this.deps.ssisStudio.solutionForPackage?.(doc.packageId)?.solutionId : undefined)
    if (ownerSolId) {
      this.deps.ssisStudio.setActiveSolution?.(ownerSolId)
    }
    this.followActivePackage()
  }

  /** Points the Variables pane at the package whose tab is now active; a pane with unsaved edits stays where it is. */
  private followActivePackage(): void {
    const doc = this.active
    if (doc?.kind !== 'package' || !doc.packageId) return
    this.variables.followActivePackage({
      ...(doc.projectId ? { projectId: doc.projectId } : {}),
      packageId: doc.packageId,
      packageName: doc.name
    })
  }

  move(id: string, to: number): void {
    const snap = this.getSnapshot()
    const next = moveDocumentInList(snap.documents, id, to)
    if (next) this.publish({ ...snap, documents: next })
  }

  reorder(ids: readonly string[]): void {
    const snap = this.getSnapshot()
    const next = reorderDocumentList(snap.documents, ids)
    if (next) this.publish({ ...snap, documents: next })
  }

  setPinned(id: string, pinned: boolean): boolean {
    const snap = this.getSnapshot()
    const idx = snap.documents.findIndex(d => d.id === id)
    if (idx < 0 || snap.documents[idx]!.pinned === pinned) return false
    const updated = snap.documents.map(d => d.id === id ? { ...d, pinned } : d)
    this.publish({ ...snap, documents: updated })
    return true
  }

  private upsertDocument(doc: SsisDocument, activateDoc = true): SsisDocument {
    const snap = this.getSnapshot()
    const idx = snap.documents.findIndex(d => d.id === doc.id)
    const dirty = this.dirtyDocIdsFor(doc).length > 0
    if (idx >= 0) {
      const prev = snap.documents[idx]!
      const merged: SsisDocument = { ...prev, ...doc, pinned: prev.pinned, dirty }
      const nextDocs = snap.documents.map((d, i) => (i === idx ? merged : d))
      this.publish({
        ...snap,
        documents: nextDocs,
        activeId: activateDoc ? merged.id : snap.activeId
      })
      return merged
    }
    const created: SsisDocument = { ...doc, dirty }
    this.publish({
      ...snap,
      documents: [...snap.documents, created],
      activeId: activateDoc ? created.id : snap.activeId
    })
    return created
  }

  openPackage(input: {
    readonly id: string
    readonly name: string
    readonly projectId?: string
    readonly solutionId?: string
    readonly initialSubTab?: PackageSubTab
    readonly navigationRequest?: SsisPackageNavigationRequest
    readonly activate?: boolean
  }): SsisDocument {
    this.packages.ensure(input.id, input.name, input.projectId, input.initialSubTab)
    const doc = this.upsertDocument({
      id: ssisPackageDocId(input.id),
      kind: 'package',
      name: input.name,
      ...(input.solutionId ? { solutionId: input.solutionId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      packageId: input.id,
      pinned: false,
      dirty: false,
      ...(input.initialSubTab ? { initialSubTab: input.initialSubTab } : {}),
      ...(input.navigationRequest ? { navigationRequest: input.navigationRequest } : {})
    }, input.activate ?? true)
    if (input.activate !== false) this.activate(doc.id)
    return doc
  }

  registerScriptSession(
    session: SsisScriptEditorSession,
    options?: {
      readonly diagnostics?: readonly ScriptLangDiagnosticItem[]
      readonly buildOutcome?: SsisScriptTierABuildOutcome | null
      readonly solutionId?: string
      readonly activate?: boolean
    }
  ): SsisDocument {
    const key = scriptSessionKey(session.projectId, session.sourcePath)
    this.scripts.ensureSession(session, {
      ...(options?.diagnostics ? { initialDiagnostics: options.diagnostics } : {}),
      ...(options?.buildOutcome !== undefined ? { initialBuildOutcome: options.buildOutcome } : {})
    })
    return this.upsertDocument({
      id: ssisScriptDocId(session.projectId, session.sourcePath),
      kind: 'script',
      name: session.scriptName,
      ...(options?.solutionId ? { solutionId: options.solutionId } : {}),
      projectId: session.projectId,
      ...(session.packageId ? { packageId: session.packageId } : {}),
      scriptKey: key,
      pinned: false,
      dirty: false
    }, options?.activate ?? true)
  }

  /** Marks a newly restored solution so `useSsisDocumentSync` skips auto-opening an extra Overview tab when explicit restored tabs are present. */
  markAutoOverviewSuppressed(solutionKey: string): void { if (solutionKey) this.suppressedAutoOverviewKeys.add(solutionKey) }
  /** Consumes a one-shot auto-Overview suppression mark for `solutionKey`. */
  consumeAutoOverviewSuppressed(solutionKey: string): boolean { return solutionKey ? this.suppressedAutoOverviewKeys.delete(solutionKey) : false }

  async openScriptDiagnostic(location: NonNullable<import('../../../shared/ssis-studio/diagnostics').SsisDiagnosticItem['scriptLocation']>, solutionId?: string): Promise<void> {
    const doc = await this.openScript({ ...location.script, solutionId })
    const session = doc?.scriptKey && this.scripts.get(doc.scriptKey)
    if (!session) return
    const matches = [...session.fileByKey].filter(([, file]) => file.relativePath === location.file)
    if (matches.length !== 1) {
      throw new Error(`Could not identify ${location.file} in this script. Check the compiler message and open the source file.`)
    }
    session.activeFileKey = matches[0]![0]
    session.pendingLocation = { line: location.line, column: location.column }
    this.scripts.notify(session.key)
  }

  async openScript(
    input: SsisScriptOpenInput & { readonly solutionId?: string; readonly activate?: boolean }
  ): Promise<SsisDocument | undefined> {
    const ownerId = input.projectId ?? input.packageId
    if (!ownerId) return undefined
    const normalizedPath = normalizeScriptSourcePath(input.sourcePath)
    const key = scriptSessionKey(ownerId, normalizedPath)
    const docId = ssisScriptDocId(ownerId, normalizedPath)
    const existingDoc = this.get(docId)
    if (existingDoc && this.scripts.has(key)) {
      if (input.activate !== false) this.activate(docId)
      return existingDoc
    }
    const existingInFlight = this.openingScriptKeys.get(key)
    if (existingInFlight) return existingInFlight

    const openFn = this.deps.scriptApi?.openScript
    if (!openFn) return undefined
    if (this.scripts.size + this.openingScriptKeys.size >= maxConcurrentScriptDocuments) {
      throw new Error(`Maximum of ${maxConcurrentScriptDocuments} concurrent C# script tabs reached. Close an open script tab first.`)
    }

    const epoch = this.openEpoch
    let finished = false
    let run!: Promise<SsisDocument | undefined>
    run = (async (): Promise<SsisDocument | undefined> => {
      try {
        const res = await openFn({
          ...(input.projectId ? { projectId: input.projectId } : {}),
          sourcePath: input.sourcePath,
          ...(input.scriptName ? { scriptName: input.scriptName } : {}),
          ...(input.packageName ? { packageName: input.packageName } : {}),
          ...(input.packageId ? { packageId: input.packageId } : {}),
          ...(input.targetId ? { targetId: input.targetId } : {}),
          ...(input.kind ? { kind: input.kind } : {})
        })
        const studioSnap = this.deps.ssisStudio.getSnapshot()
        const openWorkspaces = studioSnap.workspaces?.length ? studioSnap.workspaces : (studioSnap.workspace.kind !== 'none' ? [studioSnap.workspace] : [])
        const validIds = collectWorkspaceValidIds(openWorkspaces)
        const validProject = input.projectId
          ? validIds.loadedProjectIds.has(input.projectId) || validIds.validPackageIds.has(input.projectId)
          : Boolean(input.packageId && validIds.validPackageIds.has(input.packageId))
        if (this.disposed || epoch !== this.openEpoch || !validProject) {
          if (res.ok) {
            void this.deps.scriptApi?.closeScriptSession?.({ sessionId: res.value.sessionId }).catch(() => {})
          }
          return undefined
        }
        if (!res.ok) throw new Error(res.error)
        return this.registerScriptSession(res.value, {
          ...(input.solutionId ? { solutionId: input.solutionId } : {}),
          activate: input.activate ?? true
        })
      } finally {
        finished = true
        if (this.openingScriptKeys.get(key) === run) {
          this.openingScriptKeys.delete(key)
        }
        if (!this.disposed) {
          const cur = this.getSnapshot()
          const nextBusy = this.openingScriptKeys.size > 0
          if (cur.busy !== nextBusy) this.publish({ ...cur, busy: nextBusy })
        }
      }
    })()

    if (!finished) {
      this.openingScriptKeys.set(key, run)
      if (!this.disposed) {
        const cur = this.getSnapshot()
        if (!cur.busy) this.publish({ ...cur, busy: true })
      }
    }
    return await run
  }

  /** Updates an open script document in place when `setScriptTier` mints a new Roslyn `sessionId`. */
  updateScriptSession(scriptKey: string, nextSession: SsisScriptEditorSession): SsisDocument | undefined {
    const record = this.scripts.updateSessionInPlace(scriptKey, nextSession)
    const snap = this.getSnapshot()
    const existing = snap.documents.find(d => d.kind === 'script' && d.scriptKey === scriptKey)
    if (!existing) return undefined
    const nextDoc: SsisDocument = {
      ...existing,
      name: record.session.scriptName,
      dirty: this.dirtyDocIdsFor(existing).length > 0
    }
    this.publish({
      ...snap,
      documents: snap.documents.map(d => (d.id === existing.id ? nextDoc : d))
    })
    return nextDoc
  }

  /** Re-keys an open script tab & store record in place when a linked shared script detaches to a local copy. */
  rekeyScriptDocument(oldScriptKey: string, nextSession: SsisScriptEditorSession): SsisDocument | undefined {
    const record = this.scripts.rekeyDetachedSession(oldScriptKey, nextSession)
    const snap = this.getSnapshot()
    const existing = snap.documents.find(d => d.kind === 'script' && d.scriptKey === oldScriptKey)
    if (!existing) return undefined
    const newId = ssisScriptDocId(record.session.projectId, record.session.sourcePath)
    const nextBase: SsisDocument = {
      ...existing,
      id: newId,
      name: record.session.scriptName,
      projectId: record.session.projectId,
      ...(record.session.packageId ? { packageId: record.session.packageId } : {}),
      scriptKey: record.key,
      dirty: false
    }
    const nextDoc: SsisDocument = { ...nextBase, dirty: this.dirtyDocIdsFor(nextBase).length > 0 }
    this.publish({
      ...snap,
      documents: snap.documents.map(d => (d.id === existing.id ? nextDoc : d)),
      activeId: snap.activeId === existing.id ? newId : snap.activeId
    })
    return nextDoc
  }

  openProjectParams(projectId: string, projectName: string, solutionId?: string, activate = true): SsisDocument {
    this.projectParams.ensure(projectId, projectName)
    return this.upsertDocument({ id: ssisParamsDocId(projectId), kind: 'projectParams', name: `Project.params — ${projectName}`, ...(solutionId ? { solutionId } : {}), projectId, pinned: false, dirty: false }, activate)
  }
  openEnvMatrix(projectId: string, projectName: string, solutionId?: string, activate = true): SsisDocument {
    this.envMatrix.ensure(projectId, projectName)
    return this.upsertDocument({ id: ssisEnvMatrixDocId(projectId), kind: 'envMatrix', name: `Env Matrix — ${projectName}`, ...(solutionId ? { solutionId } : {}), projectId, pinned: false, dirty: false }, activate)
  }
  openConnections(projectId: string, projectName: string, solutionId?: string, activate = true): SsisDocument {
    return this.upsertDocument({ id: ssisConnectionsDocId(projectId), kind: 'connections', name: `Connections — ${projectName}`, ...(solutionId ? { solutionId } : {}), projectId, pinned: false, dirty: false }, activate)
  }
  openOverview(solutionId: string | undefined, name: string, activate = true): SsisDocument {
    return this.upsertDocument({ id: ssisOverviewDocId(solutionId), kind: 'overview', name: name || 'Solution Overview', ...(solutionId ? { solutionId } : {}), pinned: false, dirty: false }, activate)
  }

  openSemanticDiff(target?: SemanticDiffInitialTarget & {
    readonly id?: string
    readonly name?: string
    readonly solutionId?: string
  }): SsisDocument {
    const diffId = target?.id ?? `diff-${this.diffCounter++}`
    this.semanticDiff.ensure(diffId, {
      ...(target?.projectId ? { projectId: target.projectId } : {}),
      ...(target?.initialMode ? { initialMode: target.initialMode } : {})
    })
    return this.upsertDocument({
      id: ssisDiffDocId(diffId),
      kind: 'semanticDiff',
      name: target?.name ?? gitDiffTitle,
      ...(target?.solutionId ? { solutionId: target.solutionId } : {}),
      ...(target?.projectId ? { projectId: target.projectId } : {}),
      ...(target?.packageId ? { packageId: target.packageId } : {}),
      diffId,
      pinned: false,
      dirty: false,
      ...(target ? {
        initialDiffTarget: {
          ...(target.projectId ? { projectId: target.projectId } : {}),
          ...(target.packageId ? { packageId: target.packageId } : {}),
          ...(target.relativePath ? { relativePath: target.relativePath } : {}),
          ...(target.initialMode ? { initialMode: target.initialMode } : {})
        }
      } : {})
    })
  }

  dirtyDocIdsFor(doc: SsisDocument): readonly string[] {
    return dirtyDocIdsForDocument(doc, this.deps.ssisStudio.getSnapshot().dirtyDocuments, this.scripts)
  }

  isDirty(id: string): boolean {
    const doc = this.get(id)
    return doc ? this.dirtyDocIdsFor(doc).length > 0 : false
  }

  async save(id: string): Promise<boolean> {
    const doc = this.get(id)
    if (!doc) return true
    const attempted = new Set<string>()
    for (;;) {
      const nextDirtyId = this.dirtyDocIdsFor(doc).find(dirtyId => !attempted.has(dirtyId))
      if (!nextDirtyId) break
      attempted.add(nextDirtyId)
      const ok = await this.deps.ssisStudio.dirtyCloseGuard.saveDocument(nextDirtyId)
      if (!ok || this.disposed) return false
    }
    return true
  }

  async saveAll(): Promise<boolean> {
    return this.deps.ssisStudio.saveAllDirty()
  }

  async close(id: string, options?: { readonly force?: boolean }): Promise<boolean> {
    const doc = this.get(id)
    if (!doc) return true
    if (!options?.force) {
      if (doc.kind === 'package' && doc.packageId && this.deps.ssisStudio.confirmPackageDirty) {
        const ok = await this.deps.ssisStudio.confirmPackageDirty(doc.packageId)
        if (!ok || this.disposed) return false
      } else {
        const confirmed = new Set<string>()
        for (;;) {
          const nextDirtyId = this.dirtyDocIdsFor(doc).find(dirtyId => !confirmed.has(dirtyId))
          if (!nextDirtyId) break
          const ok = await this.deps.ssisStudio.confirmDirtyDocument(nextDirtyId)
          if (!ok || this.disposed) return false
          confirmed.add(nextDirtyId)
        }
      }
    }
    const latest = this.get(id)
    if (!latest) return true

    const snap = this.getSnapshot()
    const nextDocs = snap.documents.filter(d => d.id !== id)
    let nextActive = snap.activeId
    if (snap.activeId === id) {
      const preferred = this.successor?.(id)
      nextActive = preferred && nextDocs.some(d => d.id === preferred)
        ? preferred
        : afterCloseDocument(snap.documents, id)
    }
    disposeSsisStoreEntryForDocument(latest, this)
    this.publish({ ...snap, documents: nextDocs, activeId: nextActive })
    if (latest.kind === 'package' && latest.packageId) {
      this.properties.packageClosed(latest.packageId)
      this.deps.ssisStudio.closePackage?.(latest.packageId)
    } else if (latest.kind === 'semanticDiff' && !nextDocs.some(d => d.kind === 'semanticDiff')) {
      this.deps.ssisStudio.closeSemanticDiff?.()
    }

    if (snap.activeId === id && nextActive) this.activate(nextActive)
    return true
  }

  private async closeMany(ids: readonly string[], options?: { readonly force?: boolean }): Promise<boolean> {
    for (const id of ids) { if (!await this.close(id, options)) return false }
    return true
  }
  closeIds(ids: readonly string[], options?: { readonly force?: boolean }): Promise<boolean> { return this.closeMany(ids, options) }
  closeToRight(id: string): Promise<boolean> {
    const docs = this.getSnapshot().documents, idx = docs.findIndex(d => d.id === id)
    return idx < 0 ? Promise.resolve(true) : this.closeMany(docs.slice(idx + 1).filter(d => !d.pinned).map(d => d.id))
  }
  closeAll(options?: { readonly force?: boolean }): Promise<boolean> { return this.closeMany(this.getSnapshot().documents.map(d => d.id), options) }

  private syncFromStudio(): void {
    if (this.disposed) return
    const studioSnap = this.deps.ssisStudio.getSnapshot()
    const workspaces = studioSnap.workspaces?.length
      ? studioSnap.workspaces
      : (studioSnap.workspace.kind !== 'none' ? [studioSnap.workspace] : [])
    const workspaceCleared = workspaces.length === 0
    const nextSolutionIds = new Set(workspaces.map(w => w.solutionId ?? `${w.kind}:${w.name}`).filter(Boolean))
    // Complete replacement occurs only when ALL previous solutions disappeared while a brand-new set replaced them (e.g. legacy mode:'replace').
    const solutionReplaced = !workspaceCleared
      && this.prevSolutionIds.size > 0
      && [...this.prevSolutionIds].every(id => !nextSolutionIds.has(id))
    this.prevSolutionIds = nextSolutionIds
    if (solutionReplaced || workspaceCleared) {
      this.openEpoch += 1
      this.openingScriptKeys.clear()
    }

    const { solutionIds, loadedProjectIds, validPackageIds } = collectWorkspaceValidIds(workspaces)

    // Propagate updated workspace/project trust across ALL open solutions into live ScriptSessionStore records.
    for (const ws of workspaces) {
      for (const p of ws.projects) {
        if (p.state === 'loaded') {
          this.scripts.updateTrustForProject(p.id, p.trusted)
        }
      }
    }

    pruneSsisStoresForWorkspace(
      {
        packages: this.packages,
        scripts: this.scripts,
        projectParams: this.projectParams,
        envMatrix: this.envMatrix,
        semanticDiff: this.semanticDiff,
        variables: this.variables
      },
      { solutionChanged: solutionReplaced, workspaceCleared, loadedProjectIds, validPackageIds }
    )
    if (solutionReplaced || workspaceCleared) {
      this.properties.disposeAll()
      this.columnLineage.disposeAll()
    } else {
      const propertiesProjectIds = new Set(loadedProjectIds)
      for (const ws of workspaces) {
        for (const p of ws.projects) {
          if (p.state === 'locked') propertiesProjectIds.add(p.id)
        }
      }
      this.properties.prune({ projectIds: propertiesProjectIds, packageIds: validPackageIds })
      this.columnLineage.prune(validPackageIds)
    }

    const snap = this.getSnapshot()
    const nextSnap = reconcileSsisDocumentsForWorkspace(snap, {
      solutionChanged: solutionReplaced,
      workspaceCleared,
      solutionIds,
      loadedProjectIds,
      validPackageIds,
      hasDiff: diffId => this.semanticDiff.has(diffId),
      isDocDirty: doc => this.dirtyDocIdsFor(doc).length > 0
    })
    if (nextSnap) {
      const keptIds = new Set(nextSnap.documents.map(doc => doc.id))
      for (const removed of snap.documents) {
        if (!keptIds.has(removed.id) && removed.kind === 'semanticDiff' && removed.diffId) {
          this.semanticDiff.disposeDiff(removed.diffId)
        }
      }
      this.publish({ ...nextSnap, busy: this.openingScriptKeys.size > 0 })
    } else if (snap.busy !== (this.openingScriptKeys.size > 0)) {
      this.publish({ ...snap, busy: this.openingScriptKeys.size > 0 })
    }
    if (!this.variables.boundTarget || (nextSnap && nextSnap.activeId !== snap.activeId)) this.followActivePackage()
  }

  disposeAllSessions(): void {
    this.openEpoch += 1
    this.openingScriptKeys.clear()
    this.packages.disposeAll()
    this.scripts.disposeAll({ closeMainSession: true })
    this.projectParams.disposeAll()
    this.envMatrix.disposeAll()
    this.semanticDiff.disposeAll()
    this.variables.disposeAll()
    this.properties.disposeAll()
    this.columnLineage.disposeAll()
    const snap = this.getSnapshot()
    if (snap.documents.length > 0 || snap.activeId !== '' || snap.busy) {
      this.publish({ documents: [], activeId: '', busy: false })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.openEpoch += 1
    this.openingScriptKeys.clear()
    this.unsubscribers.splice(0).forEach(stop => stop())
    this.packages.dispose()
    this.scripts.dispose()
    this.projectParams.dispose()
    this.envMatrix.dispose()
    this.semanticDiff.dispose()
    this.variables.dispose()
    this.properties.dispose()
    this.columnLineage.dispose()
    this.clearListeners()
  }
}
