import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { SsisStudioApi } from '../../../shared/contracts'
import type { SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import { scriptLangLimits } from '../../../shared/ssis-lang-host/methods'
import { PackageDesignerSessionStore, type PackageSubTab } from './canvas/PackageDesignerSessionStore'
import type { SsisPackageNavigationRequest } from './canvas/PackageDesignerTab'
import { SemanticDiffSessionStore } from './diff/SemanticDiffSessionStore'
import { EnvMatrixSessionStore } from './env-matrix/EnvMatrixSessionStore'
import { ProjectParamsSessionStore } from './params/ProjectParamsSessionStore'
import { ScriptSessionStore, scriptSessionKey, type ScriptStoreApi } from './scripts/ScriptSessionStore'
import type { SemanticDiffInitialTarget } from './SemanticDiffView'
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
  > & Partial<Pick<
    SsisStudioService,
    | 'lintPackage'
    | 'analyzePortability'
    | 'detachActiveDataViewers'
    | 'scrubDataViewers'
    | 'onDidDeactivate'
  >>
  readonly monaco: typeof Monaco
  readonly scriptApi?: ScriptStoreApi & Pick<Partial<SsisStudioApi>, 'openScript'>
  readonly getModelOptions?: () => Monaco.editor.ITextModelUpdateOptions
  readonly canPopOutDocument?: (doc: SsisDocument) => boolean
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

export function collectWorkspaceValidIds(ws: SsisWorkspaceSnapshot): {
  readonly loadedProjectIds: ReadonlySet<string>
  readonly validPackageIds: ReadonlySet<string>
} {
  const loadedProjectIds = new Set<string>()
  if (ws.kind === 'standalone') {
    const standId = ws.standalonePackage?.id ?? ws.solutionId
    if (standId) loadedProjectIds.add(standId)
  } else {
    for (const p of ws.projects) {
      if (p.state === 'loaded') loadedProjectIds.add(p.id)
    }
  }
  const validPackageIds = new Set<string>()
  if (ws.standalonePackage) validPackageIds.add(ws.standalonePackage.id)
  for (const p of ws.projects) {
    if (p.state === 'loaded') {
      for (const pkg of p.packages) validPackageIds.add(pkg.id)
    }
  }
  return { loadedProjectIds, validPackageIds }
}

export function dirtyDocIdsForDocument(
  doc: SsisDocument,
  dirtyDocs: readonly { readonly id: string }[],
  scripts: Pick<ScriptSessionStore, 'getDirtyDocIds' | 'get'>
): readonly string[] {
  if (doc.kind === 'package' && doc.packageId) {
    const pkgId = doc.packageId
    const dfPrefix = `df:${pkgId}:`
    return dirtyDocs.filter(d => d.id === `pkg:${pkgId}` || d.id.startsWith(dfPrefix)).map(d => d.id)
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
    readonly loadedProjectIds: ReadonlySet<string>
    readonly validPackageIds: ReadonlySet<string>
    readonly hasDiff: (diffId: string) => boolean
  }
): boolean {
  if (options.solutionChanged) return false
  if (options.workspaceCleared) {
    return doc.kind === 'semanticDiff' && doc.diffId !== undefined && options.hasDiff(doc.diffId)
  }
  if (doc.kind === 'package' && doc.packageId) return options.validPackageIds.has(doc.packageId)
  if (doc.kind === 'script' && doc.projectId) return options.loadedProjectIds.has(doc.projectId)
  if ((doc.kind === 'projectParams' || doc.kind === 'envMatrix' || doc.kind === 'connections') && doc.projectId) {
    return options.loadedProjectIds.has(doc.projectId)
  }
  if (doc.kind === 'semanticDiff' && doc.projectId) return options.loadedProjectIds.has(doc.projectId)
  return true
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

export function createSsisSessionStores(deps: SsisDocumentServiceDeps) {
  const { ssisStudio, monaco, scriptApi, getModelOptions } = deps
  return {
    packages: new PackageDesignerSessionStore({
      savePackageGraph: input => ssisStudio.savePackageGraph(input),
      savePackageLayout: input => ssisStudio.savePackageLayout(input),
      saveDataFlow: input => ssisStudio.saveDataFlow(input),
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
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
      markDocumentClean: id => ssisStudio.markDocumentClean(id)
    }),
    envMatrix: new EnvMatrixSessionStore(),
    semanticDiff: new SemanticDiffSessionStore(),
    variables: new VariablesSessionStore({
      loadVariables: (projectId, packageId) => ssisStudio.getPackageVariables(projectId, packageId),
      saveVariables: input => ssisStudio.savePackageVariables(input),
      registerDirtyDocument: (doc, onSave) => ssisStudio.registerDirtyDocument(doc, onSave),
      markDocumentClean: id => ssisStudio.markDocumentClean(id),
      confirmDirtyDocument: docId => ssisStudio.confirmDirtyDocument(docId)
    })
  }
}
