import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { SsisStudioApi } from '../../../shared/contracts'
import type { SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { scriptLangLimits } from '../../../shared/ssis-lang-host/methods'
import { PackageDesignerSessionStore, type PackageSubTab } from './canvas/PackageDesignerSessionStore'
import type { SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import { SemanticDiffSessionStore } from './diff/SemanticDiffSessionStore'
import { EnvMatrixSessionStore } from './env-matrix/EnvMatrixSessionStore'
import { ProjectParamsSessionStore } from './params/ProjectParamsSessionStore'
import { ColumnLineageStore } from './properties/column-lineage-store'
import { SsisPropertiesStore } from './properties/properties-store'
import { ScriptSessionStore, scriptSessionKey, type ScriptStoreApi } from './scripts/ScriptSessionStore'
import type { SemanticDiffInitialTarget } from './SemanticDiffView'
import { isPackageDesignerDirtyDoc } from './services/changed-files'
import type { SsisStudioService } from './SsisStudioService'
import { VariablesSessionStore } from './variables/VariablesSessionStore'

export type SsisDocumentKind =
  | 'package'
  | 'script'
  | 'projectParams'
  | 'envMatrix'
  | 'connections'
  | 'overview'
  | 'semanticDiff'

export interface SsisDocument {
  readonly id: string
  readonly kind: SsisDocumentKind
  readonly name: string
  readonly solutionId?: string
  readonly projectId?: string
  readonly packageId?: string
  readonly scriptKey?: string
  readonly diffId?: string
  readonly pinned: boolean
  readonly dirty: boolean
  readonly initialSubTab?: PackageSubTab
  readonly navigationRequest?: SsisPackageNavigationRequest
  readonly initialDiffTarget?: SemanticDiffInitialTarget
}

export interface SsisDocumentSnapshot {
  readonly documents: readonly SsisDocument[]
  readonly activeId: string
  readonly busy: boolean
}

export interface SsisDocumentServiceDeps {
  readonly ssisStudio: Pick<
    SsisStudioService,
    | 'getSnapshot'
    | 'subscribe'
    | 'registerDirtyDocument'
    | 'markDocumentClean'
    | 'confirmDirtyDocument'
    | 'saveAllDirty'
    | 'dirtyCloseGuard'
    | 'savePackageGraph'
    | 'savePackageLayout'
    | 'saveDataFlow'
    | 'getProjectParams'
    | 'saveProjectParams'
    | 'setSecret'
    | 'getPackageVariables'
    | 'savePackageVariables'
    | 'packageLinks'
  > & Partial<Pick<
    SsisStudioService,
    | 'confirmPackageDirty'
    | 'lintPackage'
    | 'analyzePortability'
    | 'detachActiveDataViewers'
    | 'scrubDataViewers'
    | 'dataViewersClosed'
    | 'closePackage'
    | 'closeSemanticDiff'
    | 'onDidDeactivate'
    | 'onSolutionClosed'
    | 'onDidDiscardDirtyDocument'
    | 'onDidReloadPackage'
    | 'checkExternalChanges'
    | 'registerActivePropertiesTargetProvider'
    | 'registerVariablesPackageProvider'
    | 'registerPackageTabProvider'
    | 'saveProjectProperties'
    | 'savePackageProperties'
    | 'saveConnection'
    | 'setActiveSolution'
    | 'solutionForProject'
    | 'solutionForPackage'
  >>
  readonly monaco: typeof Monaco
  readonly scriptApi?: ScriptStoreApi & Pick<Partial<SsisStudioApi>, 'openScript'>
  readonly getModelOptions?: () => Monaco.editor.ITextModelUpdateOptions
  readonly canPopOutDocument?: (doc: SsisDocument) => boolean
  /** Reload modified files unless there are unsaved changes. */
  readonly autoReload?: () => boolean
  readonly notify?: (input: { readonly key: string; readonly severity: 'info' | 'warning' | 'error'; readonly message: string }) => void
  readonly dismissNotice?: (key: string) => void
}

export const maxConcurrentScriptDocuments = scriptLangLimits.maxSessions

export const ssisPackageDocId = (packageId: string): string => `ssis-pkg:${packageId}`
export const ssisScriptDocId = (projectId: string, sourcePath: string): string =>
  `ssis-script:${scriptSessionKey(projectId, sourcePath)}`
export const ssisParamsDocId = (projectId: string): string => `ssis-params:${projectId}`
export const ssisEnvMatrixDocId = (projectId: string): string => `ssis-env-matrix:${projectId}`
export const ssisConnectionsDocId = (projectId: string): string => `ssis-connections:${projectId}`
export const ssisOverviewDocId = (solutionId?: string): string => `ssis-overview:${solutionId || 'workspace'}`
export const ssisDiffDocId = (diffId: string): string => `ssis-diff:${diffId}`

export function afterCloseDocument(documents: readonly SsisDocument[], closingId: string): string {
  const idx = documents.findIndex(d => d.id === closingId)
  if (idx < 0) return documents[0]?.id ?? ''
  return documents[idx + 1]?.id ?? documents[idx - 1]?.id ?? ''
}

function isWorkspaceList(
  value: SsisWorkspaceSnapshot | readonly SsisWorkspaceSnapshot[]
): value is readonly SsisWorkspaceSnapshot[] {
  return Array.isArray(value)
}

export function collectWorkspaceValidIds(
  wsOrList: SsisWorkspaceSnapshot | readonly SsisWorkspaceSnapshot[]
): {
  readonly solutionIds: ReadonlySet<string>
  readonly loadedProjectIds: ReadonlySet<string>
  readonly validPackageIds: ReadonlySet<string>
} {
  const list: readonly SsisWorkspaceSnapshot[] = isWorkspaceList(wsOrList)
    ? wsOrList
    : (wsOrList.workspaces && wsOrList.workspaces.length > 0 ? wsOrList.workspaces : (wsOrList.kind === 'none' ? [] : [wsOrList]))
  const solutionIds = new Set<string>()
  const loadedProjectIds = new Set<string>()
  const validPackageIds = new Set<string>()
  for (const ws of list) {
    if (ws.kind === 'none') continue
    if (ws.solutionId) solutionIds.add(ws.solutionId)
    if (ws.kind === 'standalone') {
      const standId = ws.standalonePackage?.id ?? ws.solutionId
      if (standId) loadedProjectIds.add(standId)
      if (ws.solutionId) loadedProjectIds.add(ws.solutionId)
    } else {
      for (const p of ws.projects) {
        if (p.state === 'loaded') loadedProjectIds.add(p.id)
      }
    }
    if (ws.standalonePackage) validPackageIds.add(ws.standalonePackage.id)
    for (const p of ws.projects) {
      if (p.state === 'loaded') {
        for (const pkg of p.packages) validPackageIds.add(pkg.id)
      }
    }
  }
  return { solutionIds, loadedProjectIds, validPackageIds }
}

export function dirtyDocIdsForDocument(
  doc: SsisDocument,
  dirtyDocs: readonly { readonly id: string }[],
  scripts: Pick<ScriptSessionStore, 'getDirtyDocIds' | 'get'>
): readonly string[] {
  if (doc.kind === 'package' && doc.packageId) {
    const pkgId = doc.packageId
    return dirtyDocs.filter(d => isPackageDesignerDirtyDoc(d.id, pkgId)).map(d => d.id)
  }
  if (doc.kind === 'script' && doc.scriptKey) {
    const fromStore = new Set(scripts.getDirtyDocIds(doc.scriptKey))
    const sessionId = scripts.get(doc.scriptKey)?.session.sessionId
    if (sessionId) {
      const prefix = `ssis-script:${sessionId}:`
      for (const d of dirtyDocs) {
        if (d.id.startsWith(prefix)) fromStore.add(d.id)
      }
    }
    return [...fromStore]
  }
  if (doc.kind === 'projectParams' && doc.projectId) {
    const target = `ssis-params:${doc.projectId}`
    return dirtyDocs.some(d => d.id === target) ? [target] : []
  }
  return []
}

export function isSsisDocumentValidForWorkspace(
  doc: SsisDocument,
  options: {
    readonly solutionChanged: boolean
    readonly workspaceCleared: boolean
    readonly solutionIds?: ReadonlySet<string>
    readonly loadedProjectIds: ReadonlySet<string>
    readonly validPackageIds: ReadonlySet<string>
    readonly hasDiff: (diffId: string) => boolean
  }
): boolean {
  if (options.solutionChanged) return false
  if (options.workspaceCleared) {
    return doc.kind === 'semanticDiff' && doc.diffId !== undefined && options.hasDiff(doc.diffId)
  }
  if (doc.kind === 'overview') {
    if (doc.solutionId && options.solutionIds && options.solutionIds.size > 0) {
      return options.solutionIds.has(doc.solutionId)
    }
    return true
  }
  if (doc.kind === 'package' && doc.packageId) return options.validPackageIds.has(doc.packageId)
  if (doc.kind === 'script' && doc.projectId) return options.loadedProjectIds.has(doc.projectId)
  if ((doc.kind === 'projectParams' || doc.kind === 'envMatrix' || doc.kind === 'connections') && doc.projectId) {
    return options.loadedProjectIds.has(doc.projectId)
  }
  if (doc.kind === 'semanticDiff') {
    if (doc.projectId) return options.loadedProjectIds.has(doc.projectId)
    if (doc.solutionId && options.solutionIds && options.solutionIds.size > 0) {
      return options.solutionIds.has(doc.solutionId)
    }
    return true
  }
  return true
}

export function reconcileSsisDocumentsForWorkspace(
  snap: SsisDocumentSnapshot,
  options: {
    readonly solutionChanged: boolean
    readonly workspaceCleared: boolean
    readonly solutionIds?: ReadonlySet<string>
    readonly loadedProjectIds: ReadonlySet<string>
    readonly validPackageIds: ReadonlySet<string>
    readonly hasDiff: (diffId: string) => boolean
    readonly isDocDirty: (doc: SsisDocument) => boolean
  }
): SsisDocumentSnapshot | null {
  let changed = false
  const kept: SsisDocument[] = []
  for (const doc of snap.documents) {
    if (!isSsisDocumentValidForWorkspace(doc, options)) {
      changed = true
      continue
    }
    const dirty = options.isDocDirty(doc)
    if (dirty !== doc.dirty) {
      kept.push({ ...doc, dirty })
      changed = true
    } else {
      kept.push(doc)
    }
  }
  if (!changed) return null
  const nextActive = snap.activeId && kept.some(d => d.id === snap.activeId)
    ? snap.activeId
    : (kept[0]?.id ?? '')
  return { ...snap, documents: kept, activeId: nextActive }
}

export function moveDocumentInList(documents: readonly SsisDocument[], id: string, to: number): readonly SsisDocument[] | null {
  const from = documents.findIndex(d => d.id === id)
  if (from < 0) return null
  const clamped = Math.max(0, Math.min(documents.length - 1, to))
  if (from === clamped) return null
  const next = [...documents]
  const [item] = next.splice(from, 1)
  next.splice(clamped, 0, item!)
  return next
}

export function reorderDocumentList(documents: readonly SsisDocument[], ids: readonly string[]): readonly SsisDocument[] | null {
  const byId = new Map(documents.map(d => [d.id, d]))
  const next: SsisDocument[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const doc = byId.get(id)
    if (doc && !seen.has(id)) {
      seen.add(id)
      next.push(doc)
    }
  }
  for (const doc of documents) {
    if (!seen.has(doc.id)) next.push(doc)
  }
  if (next.length === documents.length && next.every((d, i) => d === documents[i])) return null
  return next
}

export function disposeSsisStoreEntryForDocument(
  doc: SsisDocument,
  stores: {
    readonly packages: { disposePackage(id: string): void }
    readonly scripts: { disposeSession(k: string, opts?: { readonly closeMainSession?: boolean }): void }
    readonly projectParams: { disposeProject(id: string): void }
    readonly envMatrix: { disposeProject(id: string): void }
    readonly semanticDiff: { disposeDiff(id: string): void }
  }
): void {
  if (doc.kind === 'package' && doc.packageId) stores.packages.disposePackage(doc.packageId)
  else if (doc.kind === 'script' && doc.scriptKey) stores.scripts.disposeSession(doc.scriptKey, { closeMainSession: true })
  else if (doc.kind === 'projectParams' && doc.projectId) stores.projectParams.disposeProject(doc.projectId)
  else if (doc.kind === 'envMatrix' && doc.projectId) stores.envMatrix.disposeProject(doc.projectId)
  else if (doc.kind === 'semanticDiff' && doc.diffId) stores.semanticDiff.disposeDiff(doc.diffId)
}

export function pruneSsisStoresForWorkspace(
  stores: {
    readonly packages: { listPackageIds(): readonly string[]; disposePackage(id: string): void; disposeAll(): void }
    readonly scripts: { listKeys(): readonly string[]; get(k: string): { readonly session: { readonly projectId: string } } | undefined; disposeSession(k: string, opts?: { readonly closeMainSession?: boolean }): void; disposeAll(opts?: { readonly closeMainSession?: boolean }): void }
    readonly projectParams: { listProjectIds(): readonly string[]; disposeProject(id: string): void; disposeAll(): void }
    readonly envMatrix: { listProjectIds(): readonly string[]; disposeProject(id: string): void; disposeAll(): void }
    readonly semanticDiff: { listIds(): readonly string[]; get(id: string): { readonly mode: string; readonly projectId?: string } | undefined; disposeDiff(id: string): void; disposeAll(): void }
    readonly variables: { listPackageIds(): readonly string[]; readonly boundTarget: { readonly packageId: string } | null; disposePackage(id: string): void; disposeAll(): void }
  },
  options: {
    readonly solutionChanged: boolean
    readonly workspaceCleared: boolean
    readonly loadedProjectIds: ReadonlySet<string>
    readonly validPackageIds: ReadonlySet<string>
  }
): void {
  if (options.solutionChanged || options.workspaceCleared) {
    stores.packages.disposeAll()
    stores.scripts.disposeAll({ closeMainSession: true })
    stores.projectParams.disposeAll()
    stores.envMatrix.disposeAll()
    stores.variables.disposeAll()
    if (options.solutionChanged) {
      stores.semanticDiff.disposeAll()
    } else {
      for (const diffId of stores.semanticDiff.listIds()) {
        const diffSess = stores.semanticDiff.get(diffId)
        if (diffSess && diffSess.mode !== 'localFile') {
          stores.semanticDiff.disposeDiff(diffId)
        }
      }
    }
    return
  }
  for (const pkgId of stores.packages.listPackageIds()) {
    if (!options.validPackageIds.has(pkgId)) stores.packages.disposePackage(pkgId)
  }
  for (const pkgId of stores.variables.listPackageIds()) {
    if (!options.validPackageIds.has(pkgId)) stores.variables.disposePackage(pkgId)
  }
  if (stores.variables.boundTarget && !options.validPackageIds.has(stores.variables.boundTarget.packageId)) {
    stores.variables.disposePackage(stores.variables.boundTarget.packageId)
  }
  for (const scriptKey of stores.scripts.listKeys()) {
    const rec = stores.scripts.get(scriptKey)
    if (rec && !options.loadedProjectIds.has(rec.session.projectId)) {
      stores.scripts.disposeSession(scriptKey, { closeMainSession: true })
    }
  }
  for (const projId of stores.projectParams.listProjectIds()) {
    if (!options.loadedProjectIds.has(projId)) stores.projectParams.disposeProject(projId)
  }
  for (const projId of stores.envMatrix.listProjectIds()) {
    if (!options.loadedProjectIds.has(projId)) stores.envMatrix.disposeProject(projId)
  }
  for (const diffId of stores.semanticDiff.listIds()) {
    const diffSess = stores.semanticDiff.get(diffId)
    if (diffSess?.projectId && !options.loadedProjectIds.has(diffSess.projectId)) {
      stores.semanticDiff.disposeDiff(diffId)
    }
  }
}

export function createSsisSessionStores(deps: SsisDocumentServiceDeps, isPackageOpen: (packageId: string) => boolean) {
  const { ssisStudio, monaco, scriptApi, getModelOptions } = deps
  const properties = new SsisPropertiesStore({
    isPackageOpen,
    ...(ssisStudio.saveProjectProperties ? { saveProjectProperties: input => ssisStudio.saveProjectProperties!(input) } : {}),
    ...(ssisStudio.savePackageProperties ? { savePackageProperties: input => ssisStudio.savePackageProperties!(input) } : {}),
    ...(ssisStudio.saveConnection ? { saveConnection: (input, pendingPwd) => ssisStudio.saveConnection!(input, pendingPwd) } : {}),
    registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
    markDocumentClean: id => ssisStudio.markDocumentClean(id),
    confirmDirtyDocument: docId => ssisStudio.confirmDirtyDocument(docId),
    ...(deps.notify ? { notify: deps.notify } : {}),
    ...(deps.dismissNotice ? { dismissNotice: deps.dismissNotice } : {})
  })
  return {
    packages: new PackageDesignerSessionStore({
      savePackageGraph: input => ssisStudio.savePackageGraph(input),
      savePackageLayout: input => ssisStudio.savePackageLayout(input),
      saveDataFlow: input => ssisStudio.saveDataFlow(input),
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
      isLinking: pkgId => ssisStudio.packageLinks.isLocked(pkgId),
      afterLink: (pkgId, write) => ssisStudio.packageLinks.after(pkgId, write),
      componentIdsMoved: (pkgId, { taskId, rekey }) => properties.followComponentIds(pkgId, taskId, rekey),
      ...(ssisStudio.lintPackage ? { lintPackage: pkgId => ssisStudio.lintPackage!(pkgId) } : {}),
      ...(ssisStudio.analyzePortability ? { analyzePortability: (pkgId, targetId) => ssisStudio.analyzePortability!(pkgId, targetId) } : {}),
      ...(ssisStudio.detachActiveDataViewers ? { detachActiveDataViewers: pkgId => ssisStudio.detachActiveDataViewers!(pkgId) } : {}),
      ...(ssisStudio.scrubDataViewers ? { scrubDataViewers: pkgId => ssisStudio.scrubDataViewers!(pkgId) } : {})
    }),
    scripts: new ScriptSessionStore({
      monaco,
      ...(scriptApi ? { api: scriptApi } : {}),
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
      ...(getModelOptions ? { getModelOptions } : {})
    }),
    projectParams: new ProjectParamsSessionStore({
      loadParams: projectId => ssisStudio.getProjectParams(projectId),
      saveParams: input => ssisStudio.saveProjectParams(input),
      setSecret: input => ssisStudio.setSecret(input),
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
      ...(deps.notify ? { notify: deps.notify } : {})
    }),
    envMatrix: new EnvMatrixSessionStore(),
    semanticDiff: new SemanticDiffSessionStore(),
    variables: new VariablesSessionStore({
      loadVariables: (projectId, packageId) => ssisStudio.getPackageVariables(projectId, packageId),
      saveVariables: input => ssisStudio.savePackageVariables(input),
      refuseEdit: packageId => ssisStudio.packageLinks.refuse(packageId),
      isLinking: packageId => ssisStudio.packageLinks.runs(packageId),
      whenUnlocked: packageId => ssisStudio.packageLinks.whenFree(packageId),
      isPackageOpen,
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
      confirmDirtyDocument: docId => ssisStudio.confirmDirtyDocument(docId)
    }),
    properties,
    columnLineage: new ColumnLineageStore()
  }
}
