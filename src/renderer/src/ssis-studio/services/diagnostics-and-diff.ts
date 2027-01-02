import { gitDiffTitle } from '../../../../shared/page-title'
import type { SsisLintPackageResult, SsisValidatePackageResult } from '../../../../shared/ssis-studio/diagnostics'
import type {
  SsisBranchDiffListResult,
  SsisDiffCompareInput,
  SsisDiffContextInput,
  SsisDiffListBranchFilesInput,
  SsisDiffLoadPrInput,
  SsisDiffMode,
  SsisDiffPickedFile,
  SsisGitDiffContextResult,
  SsisPrDiffResolution,
  SsisSemanticDiffResultDto
} from '../../../../shared/ssis-studio/diff'
import type {
  SsisEnvApplySyncInput,
  SsisEnvApplySyncView,
  SsisEnvGenerateSyncScriptInput,
  SsisEnvGenerateSyncScriptView,
  SsisEnvMatrixLoadInput,
  SsisEnvMatrixLoadView
} from '../../../../shared/ssis-studio/env-matrix'
import type {
  SsisExtensionsCatalogResult,
  SsisListExtensionsInput
} from '../../../../shared/ssis-studio/extensions'
import type { SsisProjectEnvPreview } from '../env-matrix-merge'
import { requireSavedScripts } from './script-saves'
import { unwrap, type SsisPackageDiagnosticsState, type SsisServiceHost } from './types'

/**
 * Handles SSIS offline/live diagnostics, Semantic Git Diff, SSISDB Environment Matrix,
 * and installed SSIS Extensions discovery across all open solutions.
 */
export class SsisDiagnosticsAndDiffController {
  /** Clear the package's visible diagnostics stream, keeping any earlier run while a failed build is shown. */
  clearExecutionOutput(packageId: string): void {
    const { diagnosticsByPackage, executionsByPackage } = this.host.getSnapshot()
    const diagnostics = diagnosticsByPackage[packageId]
    if (diagnostics?.buildFailure) {
      // The compiler owns the current output. Retain Problems and the previous execution.
      this.host.patch({ diagnosticsByPackage: {
        ...diagnosticsByPackage,
        [packageId]: { ...diagnostics, buildFailure: { ...diagnostics.buildFailure, outputCleared: true } }
      } })
      return
    }
    const current = executionsByPackage[packageId]
    if (!current) return
    this.host.patch({
      executionsByPackage: {
        ...executionsByPackage,
        [packageId]: { ...current, logs: [], errorCount: 0, warningCount: 0, droppedCount: 0, trimmedCount: 0 }
      }
    })
  }

  readonly lintGenByPackage = new Map<string, number>()
  readonly validateGenByPackage = new Map<string, number>()
  private extensionsSeq = 0

  constructor(private readonly host: SsisServiceHost) {}

  private emptyDiagnosticsState(packageId: string): SsisPackageDiagnosticsState {
    return {
      packageId,
      linterDiagnostics: [],
      validationDiagnostics: [],
      linting: false,
      validating: false,
      lintConfigLoaded: false,
      lintTruncated: false,
      validationTruncated: false,
      validationStatus: 'idle'
    }
  }

  patchPackageDiagnostics(packageId: string, update: Partial<SsisPackageDiagnosticsState>): void {
    if (this.host.isDisposed()) return
    const cur = this.host.getSnapshot().diagnosticsByPackage
    const existing = cur[packageId] ?? this.emptyDiagnosticsState(packageId)
    this.host.patch({
      diagnosticsByPackage: { ...cur, [packageId]: { ...existing, ...update } }
    })
  }

  setBuildDiagnostics(packageId: string, items?: SsisPackageDiagnosticsState['validationDiagnostics']): void {
    if (!items?.length && !this.host.getSnapshot().diagnosticsByPackage[packageId]?.buildFailure) return
    this.patchPackageDiagnostics(packageId, {
      buildFailure: items?.length ? { items, timestamp: new Date().toISOString() } : undefined
    })
  }

  markValidationStale(packageId: string): void {
    const existing = this.host.getSnapshot().diagnosticsByPackage[packageId]
    if (!existing) return
    if (existing.validationDiagnostics.length === 0 && existing.validationStatus === 'idle') return
    if (existing.validationStale) return
    this.patchPackageDiagnostics(packageId, { validationStale: true })
  }

  async lintPackage(packageId: string): Promise<SsisLintPackageResult | undefined> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.lintPackage || this.host.isDisposed()) return undefined
    const gen = (this.lintGenByPackage.get(packageId) ?? 0) + 1
    this.lintGenByPackage.set(packageId, gen)
    this.patchPackageDiagnostics(packageId, { linting: true, lintError: undefined })
    try {
      const result = unwrap(await ssis.lintPackage({ packageId }))
      if (!this.host.isDisposed() && this.lintGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, {
          linting: false,
          lintError: undefined,
          linterDiagnostics: result.diagnostics,
          lintConfigLoaded: result.configLoaded,
          lintTruncated: result.truncated,
          lintRanAt: result.ranAt
        })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not run offline SSIS linter.'
      if (!this.host.isDisposed() && this.lintGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, { linting: false, lintError: message })
      }
      return undefined
    }
  }

  async validatePackage(packageId: string): Promise<SsisValidatePackageResult> {
    const ssis = this.host.api.ssisStudio
    const gen = (this.validateGenByPackage.get(packageId) ?? 0) + 1
    this.validateGenByPackage.set(packageId, gen)
    if (!ssis?.validatePackage) {
      const unsupported: SsisValidatePackageResult = {
        supported: false,
        reason: 'host-unavailable',
        packageId,
        message: 'Live SSIS package validation bridge is unavailable in this session.'
      }
      this.patchPackageDiagnostics(packageId, {
        validating: false,
        validationStatus: 'unsupported',
        validationSummary: unsupported.message
      })
      return unsupported
    }
    this.patchPackageDiagnostics(packageId, { validating: true, validationSummary: undefined, buildFailure: undefined })
    try {
      if (this.host.getSnapshot().dirtyDocuments?.some(doc => doc.id.startsWith('ssis-script:'))) {
        await requireSavedScripts(this.host, packageId)
        if (this.host.isDisposed() || this.validateGenByPackage.get(packageId) !== gen) throw new Error('Validation was canceled.')
      }
      const reply = await ssis.validatePackage({ packageId })
      if (!reply.ok && this.validateGenByPackage.get(packageId) === gen) {
        this.setBuildDiagnostics(packageId, reply.details?.scriptDiagnostics)
      }
      const result = unwrap(reply)
      if (!this.host.isDisposed() && this.validateGenByPackage.get(packageId) === gen) {
        if (!result.supported) {
          this.patchPackageDiagnostics(packageId, {
            validating: false,
            validationStatus: 'unsupported',
            validationSummary: result.message
          })
        } else {
          this.patchPackageDiagnostics(packageId, {
            validating: false,
            validationDiagnostics: result.diagnostics,
            validationTruncated: result.truncated,
            validationStatus: result.status,
            validationMode: result.mode,
            validationElapsedMs: result.elapsedMs,
            validationSummary: result.message,
            validationStale: false,
            validateRanAt: result.ranAt
          })
        }
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not validate SSIS package.'
      if (!this.host.isDisposed() && this.validateGenByPackage.get(packageId) === gen) {
        this.patchPackageDiagnostics(packageId, {
          validating: false,
          validationStatus: 'failed',
          validationSummary: message
        })
      }
      throw error
    }
  }

  clearValidationDiagnostics(packageId: string): void {
    this.validateGenByPackage.set(packageId, (this.validateGenByPackage.get(packageId) ?? 0) + 1)
    if (!this.host.getSnapshot().diagnosticsByPackage[packageId]) return
    this.patchPackageDiagnostics(packageId, {
      // The answer of a check still running is dropped, so it may not leave the button waiting for it.
      validating: false,
      validationStale: false,
      validationDiagnostics: [],
      buildFailure: undefined,
      validationTruncated: false,
      validationStatus: 'idle',
      validationMode: undefined,
      validationElapsedMs: undefined,
      validationSummary: undefined,
      validateRanAt: undefined
    })
  }

  openSemanticDiff(target?: {
    readonly solutionId?: string
    readonly projectId?: string
    readonly packageId?: string
    readonly relativePath?: string
    readonly initialMode?: SsisDiffMode
  }): void {
    this.host.workspace?.switchTo('ssis')
    const current = this.host.getSnapshot()
    this.host.patch({
      semanticDiffOpen: true,
      semanticDiffSeq: current.semanticDiffSeq + 1,
      semanticDiffTarget: target ?? null,
      activePanelId: 'ssis-semantic-diff'
    })
  }

  closeSemanticDiff(): void {
    const current = this.host.getSnapshot()
    if (!current.semanticDiffOpen) return
    const activePanelId = current.activePanelId === 'ssis-semantic-diff'
      ? (current.activePackageId ? `ssis-pkg-${current.activePackageId}` : null)
      : current.activePanelId
    this.host.patch({ semanticDiffOpen: false, semanticDiffTarget: null, activePanelId })
  }

  async getDiffContext(input?: SsisDiffContextInput): Promise<SsisGitDiffContextResult> {
    const fn = this.host.api.ssisStudio?.getDiffContext
    if (!fn) throw new Error(`${gitDiffTitle} bridge is unavailable.`)
    return unwrap(await fn(input))
  }

  async listBranchDiffFiles(input: SsisDiffListBranchFilesInput): Promise<SsisBranchDiffListResult> {
    const fn = this.host.api.ssisStudio?.listBranchDiffFiles
    if (!fn) throw new Error(`${gitDiffTitle} bridge is unavailable.`)
    return unwrap(await fn(input))
  }

  async loadPrDiff(input: SsisDiffLoadPrInput): Promise<SsisPrDiffResolution> {
    const fn = this.host.api.ssisStudio?.loadPrDiff
    if (!fn) throw new Error(`${gitDiffTitle} bridge is unavailable.`)
    return unwrap(await fn(input))
  }

  async pickDiffLocalFile(): Promise<SsisDiffPickedFile | null> {
    const fn = this.host.api.ssisStudio?.pickDiffLocalFile
    if (!fn) throw new Error(`${gitDiffTitle} bridge is unavailable.`)
    return unwrap(await fn())
  }

  async computeSemanticDiff(input: SsisDiffCompareInput): Promise<SsisSemanticDiffResultDto> {
    const fn = this.host.api.ssisStudio?.computeSemanticDiff
    if (!fn) throw new Error(`${gitDiffTitle} bridge is unavailable.`)
    return unwrap(await fn(input))
  }

  async loadEnvMatrix(input: SsisEnvMatrixLoadInput): Promise<SsisEnvMatrixLoadView> {
    const fn = this.host.api.ssisStudio?.loadEnvMatrix
    if (!fn) throw new Error('SSISDB Environment Matrix bridge is unavailable.')
    const view = unwrap(await fn(input))
    if (!this.host.isDisposed()) {
      const current = this.host.getSnapshot()
      const existingPreview = current.envPreviewColumnByProject[input.projectId]
      const hasMultiServerPreview = Boolean(existingPreview?.includes('::') || current.envPreviewByProject[input.projectId])
      const validPreview = hasMultiServerPreview
        ? existingPreview
        : (existingPreview && view.columns.some(c => c.columnId === existingPreview)
          ? existingPreview
          : (view.columns.find(c => c.isReferenced)?.columnId ?? view.columns[0]?.columnId))
      this.host.patch({
        envMatrixByProject: { ...current.envMatrixByProject, [input.projectId]: { ...view, connectionId: input.connectionId } },
        ...(validPreview ? { envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [input.projectId]: validPreview } } : {})
      })
    }
    return view
  }

  setEnvPreviewColumn(projectId: string, columnId: string): void {
    const current = this.host.getSnapshot()
    if (current.envPreviewColumnByProject[projectId] === columnId) return
    this.host.patch({ envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [projectId]: columnId } })
  }

  setProjectEnvPreview(projectId: string, preview: SsisProjectEnvPreview): void {
    const current = this.host.getSnapshot()
    this.host.patch({
      envPreviewColumnByProject: { ...current.envPreviewColumnByProject, [projectId]: preview.columnKey },
      envPreviewByProject: { ...current.envPreviewByProject, [projectId]: preview }
    })
  }

  async generateEnvSyncScript(input: SsisEnvGenerateSyncScriptInput): Promise<SsisEnvGenerateSyncScriptView> {
    const fn = this.host.api.ssisStudio?.generateEnvSyncScript
    if (!fn) throw new Error('SSISDB Environment Sync script bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async applyEnvSync(input: SsisEnvApplySyncInput): Promise<SsisEnvApplySyncView> {
    const fn = this.host.api.ssisStudio?.applyEnvSync
    if (!fn) throw new Error('SSISDB Environment Sync apply bridge is unavailable.')
    return unwrap(await fn(input))
  }

  resolveExtensionsTargetKey(input?: Pick<SsisListExtensionsInput, 'projectId' | 'targetBand'>): string {
    if (input?.targetBand) return `band:${input.targetBand}`
    if (input?.projectId) {
      const proj = this.host.projectById(input.projectId)
      if (proj?.targetServerVersion) return `version:${proj.targetServerVersion}`
      return `project:${input.projectId}`
    }
    return 'default'
  }

  async listExtensions(input?: SsisListExtensionsInput): Promise<SsisExtensionsCatalogResult> {
    const seq = ++this.extensionsSeq
    const targetKey = this.resolveExtensionsTargetKey(input)
    const ssis = this.host.api.ssisStudio
    if (!ssis?.listExtensions) {
      const unsupported: SsisExtensionsCatalogResult = {
        supported: false,
        installed: false,
        tasks: [],
        components: [],
        connections: [],
        truncated: false,
        cached: false,
        reason: 'windows-only',
        message: 'Installed SSIS component discovery is unavailable in this session.'
      }
      if (!this.host.isDisposed() && seq === this.extensionsSeq) {
        this.host.patch({ extensions: unsupported, extensionsLoading: false, extensionsError: '', extensionsTargetKey: targetKey })
      }
      return unsupported
    }
    this.host.patch({ extensionsLoading: true, extensionsError: '' })
    try {
      const result = unwrap(await ssis.listExtensions(input))
      if (!this.host.isDisposed() && seq === this.extensionsSeq) {
        this.host.patch({ extensions: result, extensionsLoading: false, extensionsError: '', extensionsTargetKey: targetKey })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not scan installed SSIS extensions.'
      if (!this.host.isDisposed() && seq === this.extensionsSeq) {
        this.host.patch({ extensionsLoading: false, extensionsError: message })
      }
      throw error
    }
  }
}
