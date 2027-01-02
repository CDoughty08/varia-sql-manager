import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, SaveDialogOptions } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import { localColumnPages, localPage } from '../../shared/results/local-table'
import { exportText, MAX_TRANSPOSED_ROWS, type PageAt, type TextColumn, type TextFormat, type WriteChunk } from '../../shared/results/text-writer'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  limitViewerExportName,
  ssisDataViewerControlSchema,
  ssisDataViewerExportSchema,
  ssisDataViewerLimits,
  ssisDataViewerScrubSchema,
  ssisResumeExecutionSchema,
  ssisStartExecutionSchema,
  ssisStopExecutionSchema,
  isNumericSsisDataType,
  ssisBaseType,
  type SsisActiveExecutionSnapshot,
  type SsisDataViewerColumn,
  type SsisDataViewerControlInput,
  type SsisDataViewerControlResult,
  type SsisDataViewerExportFormat,
  type SsisDataViewerExportInput,
  type SsisDataViewerExportResult,
  type SsisDataViewerScrubInput,
  type SsisExecutionEvent,
  type SsisResumeExecutionResult,
  type SsisStartExecutionInput,
  type SsisStartExecutionResult,
  type SsisStopExecutionResult
} from '../../shared/ssis-studio/execution.ts'
import { sanitizeFileName } from '../file-names'
import type { SsisHostExecutionClient } from '../ssis-host/execution-client'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisExecutionRouter } from './execution-router'
import type { SsisDeployCoordinator } from './deploy-handlers'
import { materializeProjectStream } from './project-stream'
import type { SsisStudioSessionService } from './session'
import { asFailure } from './failure'

export class SsisExecutionUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages locally.') {
    super(message)
    this.name = 'SsisExecutionUntrustedError'
  }
}

export interface SsisViewerExportTarget {
  readonly path: string
  readonly format: SsisDataViewerExportFormat
}

export interface SsisExecutionServiceDeps {
  readonly compileScripts?: SsisDeployCoordinator['compileForExecution']
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend'>
    & Partial<Pick<SsisStudioSessionService, 'resolveConnectionProject' | 'getUnlockedProjectPassword' | 'isSolutionClosing'>>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly client: Pick<SsisHostExecutionClient, 'supported' | 'getActiveRuns' | 'start' | 'resume' | 'stop' | 'reset'>
    & Partial<Pick<SsisHostExecutionClient, 'controlDataViewer'>>
  readonly hostSupported?: () => boolean
  readonly router?: Pick<SsisExecutionRouter, 'resolveProvider' | 'resolveExecutableProvider'>
  readonly getWindow?: () => BrowserWindow | null
  /** Injectable save dialog hook for Vitest tests (defaults to Electron dialog.showSaveDialog). */
  readonly chooseExportFile?: (suggestedName: string, preferredFormat?: SsisDataViewerExportFormat) => Promise<SsisViewerExportTarget | null>
  /** Test sink for sequential chunks. Production writes them to one atomic file. */
  readonly writeExportFile?: (path: string, data: Uint8Array) => Promise<void>
}

export interface SsisStudioExecutionIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly execution: SsisExecutionService
}

interface StoredViewerBuffer {
  readonly runId: string
  readonly viewerId: string
  readonly packageId: string
  pathName: string
  columns: SsisDataViewerColumn[]
  rows: (string | null)[][]
  receivedRows: number
  byteSize: number
  bytesCapped: boolean
}

const MAX_TOMBSTONED_VIEWERS = 2048

const EXPORT_PAGE_ROWS = 512
const TRANSPOSE_PAGE_BYTES = 4 * 1024 * 1024

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2025') return '17.0'
  return '16.0'
}

function toTextColumns(columns: readonly SsisDataViewerColumn[]): TextColumn[] {
  return columns.map(col => {
    const dt = ssisBaseType(col.dataType)
    const dataType = dt === 'DT_BOOL'
      ? 'bit'
      : isNumericSsisDataType(dt)
        ? 'decimal'
        : 'nvarchar'
    return { name: col.name, dataType, wire: 'text' }
  })
}

function sanitizeExportFileName(raw: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim()
  // Keep the dialog's shorter stem and apply the platform byte limit and reserved-name rules.
  return sanitizeFileName(limitViewerExportName(cleaned, 96).replace(/[. ]+$/, '') || 'DataViewer')
}

function formatFromExtension(filePath: string, fallback: SsisDataViewerExportFormat): SsisDataViewerExportFormat {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.json') return 'json'
  if (ext === '.tsv' || ext === '.txt') return 'tsv'
  if (ext === '.csv') return 'csv'
  return fallback
}

async function writeExportAtomic<T>(targetPath: string, produce: (write: WriteChunk) => Promise<T>): Promise<T> {
  const dir = dirname(targetPath)
  const tempPath = join(dir, `.varia-export-${randomBytes(8).toString('hex')}.tmp`)
  const file = await fs.open(tempPath, 'wx')
  try {
    let result: T
    try {
      result = await produce(chunk => file.writeFile(chunk))
    } finally {
      await file.close()
    }
    await fs.rename(tempPath, targetPath)
    return result
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {})
    throw error
  }
}

/**
 * Bounded Main-process store holding live Data Viewer samples (`<= 512` cols, `<= 50,000` rows/viewer, `<= 32 MiB` total)
 * for dedicated `varia:ssis-studio-viewer-export` formatting and lifecycle scrubbing.
 */
export class SsisDataViewerBufferStore {
  private readonly buffers = new Map<string, StoredViewerBuffer>()
  private readonly tombstonedKeys = new Set<string>()
  private readonly tombstonedRuns = new Set<string>()
  private totalBytes = 0

  get totalBufferedBytes(): number {
    return this.totalBytes
  }

  get bufferCount(): number {
    return this.buffers.size
  }

  getBuffer(runId: string, viewerId: string): {
    readonly pathName: string
    readonly columns: readonly SsisDataViewerColumn[]
    readonly rows: readonly (readonly (string | null)[])[]
    readonly receivedRows: number
    readonly byteSize: number
    readonly bytesCapped: boolean
  } | undefined {
    return this.buffers.get(`${runId}:${viewerId}`)
  }

  private rememberTombstone(set: Set<string>, key: string): void {
    set.add(key)
    if (set.size > MAX_TOMBSTONED_VIEWERS) {
      const oldest = set.keys().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
  }

  private isTombstoned(runId: string, viewerId: string): boolean {
    return this.tombstonedRuns.has(runId) || this.tombstonedKeys.has(`${runId}:${viewerId}`)
  }

  recordEvent(event: SsisExecutionEvent): void {
    if (event.type === 'viewerMeta') {
      if (this.isTombstoned(event.runId, event.viewerId)) return
      const key = `${event.runId}:${event.viewerId}`
      const existing = this.buffers.get(key)
      const cols = event.columns.slice(0, ssisDataViewerLimits.maxColumns)
      if (existing) {
        existing.columns = [...cols]
        existing.pathName = event.pathName
      } else {
        this.buffers.set(key, {
          runId: event.runId,
          viewerId: event.viewerId,
          packageId: event.packageId,
          pathName: event.pathName,
          columns: [...cols],
          rows: [],
          receivedRows: 0,
          byteSize: 0,
          bytesCapped: false
        })
      }
      return
    }

    if (event.type === 'viewerBatch') {
      if (this.isTombstoned(event.runId, event.viewerId)) return
      const key = `${event.runId}:${event.viewerId}`
      let buf = this.buffers.get(key)
      if (!buf) {
        buf = {
          runId: event.runId,
          viewerId: event.viewerId,
          packageId: event.packageId,
          pathName: event.viewerId,
          columns: [],
          rows: [],
          receivedRows: 0,
          byteSize: 0,
          bytesCapped: false
        }
        this.buffers.set(key, buf)
      }

      buf.receivedRows += event.rows.length
      // The grid uses source row indices. Once one row is missing, appending a
      // smaller row (or resuming after another viewer closes) would reuse its index.
      if (buf.bytesCapped) return
      for (const rawRow of event.rows) {
        if (buf.rows.length >= ssisDataViewerLimits.maxRowsPerViewer) {
          buf.bytesCapped = true
          break
        }
        const colLimit = buf.columns.length > 0 ? buf.columns.length : Math.min(rawRow.length, ssisDataViewerLimits.maxColumns)
        const clampedRow: (string | null)[] = new Array(colLimit)
        let rowBytes = 16
        for (let c = 0; c < colLimit; c++) {
          const rawCell = rawRow[c] ?? null
          if (rawCell === null) {
            clampedRow[c] = null
            rowBytes += 2
          } else {
            const cell = rawCell.length > ssisDataViewerLimits.maxCellChars
              ? rawCell.slice(0, ssisDataViewerLimits.maxCellChars)
              : rawCell
            clampedRow[c] = cell
            rowBytes += Buffer.byteLength(cell, 'utf8') + 4
          }
        }
        if (this.totalBytes + rowBytes > ssisDataViewerLimits.maxBufferBytes) {
          buf.bytesCapped = true
          break
        }
        buf.rows.push(clampedRow)
        buf.byteSize += rowBytes
        this.totalBytes += rowBytes
      }
    }
  }

  tombstoneRun(runId: string): void {
    this.rememberTombstone(this.tombstonedRuns, runId)
  }

  scrub(filter?: SsisDataViewerScrubInput): number {
    if (filter?.runId && filter?.viewerId) {
      this.rememberTombstone(this.tombstonedKeys, `${filter.runId}:${filter.viewerId}`)
    } else if (filter?.runId) {
      this.rememberTombstone(this.tombstonedRuns, filter.runId)
    }

    let removed = 0
    for (const [key, buf] of [...this.buffers.entries()]) {
      const matchRun = !filter?.runId || buf.runId === filter.runId
      const matchViewer = !filter?.viewerId || buf.viewerId === filter.viewerId
      const matchPkg = !filter?.packageId || buf.packageId === filter.packageId
      if (matchRun && matchViewer && matchPkg) {
        if (filter?.packageId && !filter.viewerId) {
          this.rememberTombstone(this.tombstonedRuns, buf.runId)
        } else {
          this.rememberTombstone(this.tombstonedKeys, key)
        }
        this.totalBytes = Math.max(0, this.totalBytes - buf.byteSize)
        // Detach array refs rather than mutating in place so concurrent export snapshots stay immutable.
        buf.rows = []
        buf.columns = []
        buf.byteSize = 0
        this.buffers.delete(key)
        removed++
      }
    }
    if (this.buffers.size === 0) this.totalBytes = 0
    return removed
  }
}

/**
 * Main-process orchestration service for Local Execution, Partial Subset Run, Pause at Start,
 * and PR 7B Live Data Viewers:
 * - Enforces exact-root Workspace Trust (`SSIS_UNTRUSTED_WORKSPACE`) BEFORE touching `Varia.SsisHost` or reading XML/streams.
 * - Routes project-deployment packages with attached Data Viewers through PR 7G's in-memory
 *   `buildValidationProjectStream` (`ProtectionLevelOverride: ServerStorage`, 64 MiB cap) so `$Project::*`
 *   parameters and project `.conmgr` connections stay intact during XML tap splicing.
 * - Maintains bounded Main-held viewer buffers (`<= 512` cols, `<= 50k` rows, `<= 32 MiB`) scrubbed on panel close,
 *   new run start, solution close, and `resetRendererState`.
 * - Exposes dedicated `varia:ssis-studio-viewer-export` using `src/shared/results/text-writer.ts` (CSV/JSON/TSV + Transpose).
 */
export class SsisExecutionService {
  readonly viewerBuffers = new SsisDataViewerBufferStore()
  private resetEpoch = 0

  constructor(private readonly deps: SsisExecutionServiceDeps) {}

  getActiveRuns(): readonly SsisActiveExecutionSnapshot[] {
    return this.deps.client.getActiveRuns()
  }

  recordExecutionEvent(event: SsisExecutionEvent): void {
    this.viewerBuffers.recordEvent(event)
  }

  scrubDataViewers(filter?: SsisDataViewerScrubInput): { readonly scrubbed: number } {
    // Also tombstone active in-flight runs whose first viewerMeta/viewerBatch has not yet arrived.
    if (!filter?.viewerId) {
      const activeRuns = typeof this.deps.client.getActiveRuns === 'function' ? this.deps.client.getActiveRuns() : []
      for (const run of activeRuns) {
        const matchPkg = !filter?.packageId || run.packageId === filter.packageId
        const matchRun = !filter?.runId || run.runId === filter.runId
        if (matchPkg && matchRun) {
          this.viewerBuffers.tombstoneRun(run.runId)
        }
      }
    }
    return { scrubbed: this.viewerBuffers.scrub(filter) }
  }

  async start(input: SsisStartExecutionInput): Promise<SsisStartExecutionResult> {
    // 1. Resolve opaque packageId strictly via SsisWorkspaceRegistry (never accepts raw paths from renderer).
    const target = this.deps.session.resolvePackageTarget(input.packageId)
    const epoch = this.resetEpoch
    // A scoped close does not reset the host. Keep the launch bound to its original session
    // across asynchronous reads and the host probe, even if the same file is reopened.
    const isCurrent = () => {
      if (epoch !== this.resetEpoch) return false
      if (target.solutionId && this.deps.session.isSolutionClosing?.(target.solutionId)) return false
      try {
        const current = this.deps.session.resolvePackageTarget(input.packageId)
        return current.solutionId === target.solutionId && current.solutionSessionId === target.solutionSessionId
          && current.projectId === target.projectId && current.canonicalRoot === target.canonicalRoot
          && current.canonicalPath === target.canonicalPath
      } catch {
        // The resolver rejects handles removed by a close or project unload.
        return false
      }
    }
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('SSIS execution was canceled because the package was closed or replaced.')
    }

    // 2. Enforce exact-root Workspace Trust BEFORE touching Varia.SsisHost or reading package XML!
    const isTrusted = await this.deps.trust.isTrusted(target.canonicalRoot)
    assertCurrent()
    if (!isTrusted) {
      throw new SsisExecutionUntrustedError()
    }

    // 3. Respect selected execution target in SsisExecutionRouter before touching Varia.SsisHost.
    const activeProvider = this.deps.router?.resolveExecutableProvider()
    if (this.deps.router && !activeProvider) {
      const selected = this.deps.router.resolveProvider()
      return {
        supported: false,
        reason: 'host-unavailable',
        message: selected?.unavailableReason ?? 'The selected SSIS execution target is not available for package execution.'
      }
    }

    // 3b. When running in opt-in Hybrid Split mode, evaluate portability guardrails upfront and collect
    //     Windows-only leaf node IDs so ineligible packages fail closed recommending full remote execution.
    let hybridMode: { readonly remoteHostLabel: string; readonly remoteTargetNodeIds: readonly string[] } | undefined
    if (activeProvider?.kind === 'hybridSplit') {
      let projectPath: string | undefined
      if (target.projectId && this.deps.session.resolveConnectionProject) {
        const proj = this.deps.session.resolveConnectionProject(target.projectId)
        if (!proj.isStandalone) projectPath = proj.canonicalPath
      }
      const sharedFileRoots = 'sharedFileRoots' in activeProvider
        && Array.isArray((activeProvider as { sharedFileRoots?: unknown }).sharedFileRoots)
        ? (activeProvider as { sharedFileRoots: readonly string[] }).sharedFileRoots
        : undefined
      const report = await this.deps.session.invokeBackend('ssisStudio.portability.analyze', {
        rootPath: target.canonicalRoot,
        packagePath: target.canonicalPath,
        ...(projectPath ? { projectPath } : {}),
        ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
        ...(target.projectKey ? { projectKey: target.projectKey } : {}),
        ...(sharedFileRoots && sharedFileRoots.length > 0 ? { sharedFileRoots } : {})
      })
      assertCurrent()
      if (!report.summary.hybridEligible) {
        const reason = report.summary.hybridBlockedReasons.length > 0
          ? report.summary.hybridBlockedReasons.join(' ')
          : 'This package is not eligible for Task-Level Hybrid Split Execution.'
        return {
          supported: false,
          reason: 'host-unavailable',
          message: `${reason} Switch target to full Remote Windows execution instead.`
        }
      }
      // M4: Consume strictly non-container leaf executable IDs (never Connection Manager IDs from nodeTiers!).
      const remoteTargetNodeIds = report.summary.hybridLeafNodeIds && report.summary.hybridLeafNodeIds.length > 0
        ? report.summary.hybridLeafNodeIds
        : []
      if (remoteTargetNodeIds.length === 0) {
        return {
          supported: false,
          reason: 'host-unavailable',
          message: 'No Windows-only leaf tasks were identified for Task-Level Hybrid Split Execution. Run on Local .NET or Remote Windows instead.'
        }
      }
      const remoteHostLabel = 'remoteHostLabel' in activeProvider && typeof (activeProvider as { remoteHostLabel?: unknown }).remoteHostLabel === 'string'
        ? (activeProvider as { remoteHostLabel: string }).remoteHostLabel
        : activeProvider.shortLabel
      hybridMode = { remoteHostLabel, remoteTargetNodeIds }
    }

    // 4. Fast non-Windows clean diagnostic before reading package XML.
    const supported = this.deps.hostSupported ? this.deps.hostSupported() : this.deps.client.supported
    if (!supported) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Local SSIS package execution requires Windows with a local SQL Server Integration Services runtime.'
      }
    }

    // Scrub previous run's viewer buffers for this package before starting a new run.
    this.viewerBuffers.scrub({ packageId: target.packageId })

    const hasViewers = !!input.dataViewers && input.dataViewers.length > 0
    const isLocalWindows = !activeProvider || activeProvider.kind === 'localWindows'
    const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined
    using batch = await this.deps.compileScripts?.(target, activeProvider?.kind ?? 'localWindows')
    const compiledScripts = batch?.scripts ?? []
    // The backend also sees embedded scripts, project children and opaque packages, which
    // do not necessarily produce a compiled script reference for the entry package. Reuse
    // the Windows host only when the backend explicitly classified the snapshot as safe.
    const isolateWindowsHost = (snapshot: { readonly requiresIsolatedWindowsHost?: boolean }) =>
      isLocalWindows && (compiledScripts.length > 0 || snapshot.requiresIsolatedWindowsHost !== false)
    const targetBand = targetBandFor(batch?.targetServerVersion ?? target.targetServerVersion)
    assertCurrent()

    // 4. Route ALL non-standalone Project-Deployment packages through PR 7G's in-memory
    //    `buildValidationProjectStream` (64 MiB cap) so `$Project::*`
    //    parameters and project `.conmgr` connections stay intact (with or without attached Data Viewers).
    if (target.projectId && this.deps.session.resolveConnectionProject) {
      const proj = this.deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) {
        const streamMeta = await this.deps.session.invokeBackend('ssisStudio.diagnostics.buildValidationProjectStream', {
          compiledScripts,
          useConnectionPasswords: true,
          ...(activeProvider?.kind === 'localCrossPlatform' ? { forLocalDotNet: true } : {}),
          rootPath: target.canonicalRoot,
          projectPath: proj.canonicalPath,
          packagePath: target.canonicalPath,
          ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
          ...(target.projectKey ? { projectKey: target.projectKey } : {}),
          ...(isLocalWindows ? { allowUserKeyForLocalHost: true } : {})
        })

        let ispacBytes: Buffer | undefined
        try {
          ispacBytes = await materializeProjectStream(
            (method, params, reqId) => this.deps.session.invokeBackend(method, params, reqId),
            streamMeta,
            undefined,
            assertCurrent
          )
          assertCurrent()
          const packageName = basename(streamMeta.packageEntryName, '.dtsx') || streamMeta.packageEntryName
          return await this.deps.client.start({
            isCurrent,
            trusted: true,
            packageId: target.packageId,
            packageName,
            kind: 'project',
            isolateWindowsHost: isolateWindowsHost(streamMeta),
            scope: input.scope,
            targetBand,
            ispacBytes,
            packageEntryName: streamMeta.packageEntryName,
            ...(packagePassword ? { packagePassword } : {}),
            ...(isLocalWindows ? { allowUserKey: true } : {}),
            ...(input.targetExecutableId ? { targetExecutableId: input.targetExecutableId } : {}),
            ...(input.selectedExecutableIds ? { selectedExecutableIds: input.selectedExecutableIds } : {}),
            pauseAtStart: input.pauseAtStart === true,
            workspaceRoot: target.canonicalRoot,
            ...(activeProvider ? { targetId: activeProvider.targetId, targetKind: activeProvider.kind } : {}),
            ...(hybridMode ? { hybridMode } : {}),
            ...(hasViewers ? { dataViewers: input.dataViewers } : {})
          })
        } finally {
          ispacBytes?.fill(0)
        }
      }
    }

    // 5. Read logical package XML strictly in memory via Varia.Ssis.Core.
    const projectKey = target.projectKey ?? this.deps.session.resolveConnectionProject?.(target.packageId).projectKey
    const readRes = await this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
      compiledScripts,
      useConnectionPasswords: true,
      ...(activeProvider?.kind === 'localCrossPlatform' ? { forLocalDotNet: true } : {}),
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(projectKey ? { projectKey } : {}),
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(isLocalWindows ? { allowUserKeyForLocalHost: true } : {})
    })

    assertCurrent()
    return this.deps.client.start({
      isCurrent,
      trusted: true,
      packageId: target.packageId,
      packageName: readRes.packageName,
      kind: 'package',
      isolateWindowsHost: isolateWindowsHost(readRes),
      scope: input.scope,
      targetBand,
      packageXml: readRes.packageXml,
      ...(packagePassword ? { packagePassword } : {}),
      ...(isLocalWindows ? { allowUserKey: true } : {}),
      ...(input.targetExecutableId ? { targetExecutableId: input.targetExecutableId } : {}),
      ...(input.selectedExecutableIds ? { selectedExecutableIds: input.selectedExecutableIds } : {}),
      pauseAtStart: input.pauseAtStart === true,
      workspaceRoot: target.canonicalRoot,
      ...(activeProvider ? { targetId: activeProvider.targetId, targetKind: activeProvider.kind } : {}),
      ...(hybridMode ? { hybridMode } : {}),
      ...(hasViewers ? { dataViewers: input.dataViewers } : {})
    })
  }

  resume(runId: string): Promise<SsisResumeExecutionResult> {
    return this.deps.client.resume(runId)
  }

  stop(runId: string): Promise<SsisStopExecutionResult> {
    return this.deps.client.stop(runId)
  }

  async controlDataViewer(input: SsisDataViewerControlInput): Promise<SsisDataViewerControlResult> {
    if (!this.deps.client.controlDataViewer) {
      return { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: false, found: false, state: 'unsupported' }
    }
    return this.deps.client.controlDataViewer(input)
  }

  async exportDataViewer(input: SsisDataViewerExportInput): Promise<SsisDataViewerExportResult | null> {
    const buf = this.viewerBuffers.getBuffer(input.runId, input.viewerId)
    if (!buf || buf.columns.length === 0) {
      throw new Error('No buffered Data Viewer data is available to export for this viewer.')
    }

    // Snapshot immutable columns and rows BEFORE awaiting the OS save dialog so concurrent scrub()
    // or live batch arrivals cannot mutate or corrupt the exported data (TOCTOU protection).
    const columnsSnapshot = [...buf.columns]
    const rowsSnapshot = buf.rows.slice()
    const bufferedBytes = buf.byteSize
    const pathNameSnapshot = buf.pathName

    if (input.headerColumn !== undefined && input.headerColumn >= columnsSnapshot.length) {
      throw new Error('Selected transpose header column is out of range.')
    }

    let effectiveRowOrder: readonly number[] | undefined
    const displayPositions: number[] | undefined = input.rowOrder && input.transposed && input.headerColumn === undefined ? [] : undefined
    let omittedRows = input.rowOrder ? 0 : buf.receivedRows - rowsSnapshot.length
    if (input.rowOrder) {
      const clamped: number[] = []
      for (let i = 0; i < input.rowOrder.length; i++) {
        const idx = input.rowOrder[i]!
        if (!Number.isInteger(idx) || idx < 0) {
          throw new Error('Export row order contains an invalid row index.')
        }
        // Apply the grid's transpose limit before compacting the selection. A
        // missing row must not bring a later, hidden position into the export.
        if (idx >= rowsSnapshot.length || (input.transposed && i >= MAX_TRANSPOSED_ROWS)) {
          omittedRows++
          continue
        }
        clamped.push(idx)
        displayPositions?.push(i)
      }
      effectiveRowOrder = clamped
    }

    const suggested = sanitizeExportFileName(input.suggestedName ?? `${pathNameSnapshot || 'DataViewer'}_sample`)
    const preferredFormat: SsisDataViewerExportFormat = input.format ?? 'csv'
    const chosen = this.deps.chooseExportFile
      ? await this.deps.chooseExportFile(suggested, preferredFormat)
      : await this.showExportDialog(suggested, preferredFormat)
    if (!chosen) return null

    const format: TextFormat = chosen.format
    const transposed = input.transposed === true
    const headers = input.includeHeaders ?? true
    const nullText: 'empty' | 'NULL' = input.nullText ?? (format === 'csv' ? 'empty' : 'NULL')
    const textColumns = toTextColumns(columnsSnapshot)
    const totalRows = effectiveRowOrder ? effectiveRowOrder.length : rowsSnapshot.length

    const table = { columns: columnsSnapshot, rows: rowsSnapshot }
    // A small transpose fits in one page reused for every column. Account for localPage's
    // initial buffers, validity bits, offsets and UTF-8 growth. Repeated rows could exceed
    // the original buffer's byte count, so keep projecting those one column at a time.
    const pageBytes = columnsSnapshot.length * (Math.max(64, totalRows * 16) + 5 * (totalRows + 1)) + bufferedBytes * 3
    const singlePage = transposed && totalRows <= EXPORT_PAGE_ROWS && pageBytes <= TRANSPOSE_PAGE_BYTES
      && (!effectiveRowOrder || new Set(effectiveRowOrder).size === totalRows)
    let pageAt: PageAt
    if (!transposed) {
      pageAt = (row, last = row, selected) =>
        localPage(table, effectiveRowOrder, row, Math.min(EXPORT_PAGE_ROWS, last - row + 1), selected)
    } else if (singlePage) {
      let cached: ReturnType<PageAt> | undefined
      pageAt = () => cached ??= localPage(table, effectiveRowOrder)
    } else {
      pageAt = localColumnPages(table, effectiveRowOrder, EXPORT_PAGE_ROWS)
    }
    const produce = (writeChunk: WriteChunk) => exportText(
      {
        columns: textColumns,
        pageAt,
        writeChunk,
        rows: totalRows,
        displayPositions,
        format,
        headers,
        nullText,
        transposed,
        ...(transposed && input.headerColumn !== undefined ? { headerColumn: input.headerColumn } : {})
      },
      () => new Promise(resolve => setImmediate(resolve))
    )

    const sink = this.deps.writeExportFile
    const writer = await (sink ? produce(chunk => sink(chosen.path, chunk)) : writeExportAtomic(chosen.path, produce))
    return {
      fileName: basename(chosen.path),
      format,
      rows: writer.rows,
      bytes: writer.bytes,
      transposed,
      capped: writer.capped + omittedRows
    }
  }

  async reset(): Promise<void> {
    this.resetEpoch++
    this.viewerBuffers.scrub()
    await this.deps.client.reset()
  }

  private async showExportDialog(suggestedName: string, preferredFormat: SsisDataViewerExportFormat): Promise<SsisViewerExportTarget | null> {
    const win = this.deps.getWindow?.() ?? null
    const filters: { name: string; extensions: string[] }[] = preferredFormat === 'json'
      ? [
          { name: 'JSON Files', extensions: ['json'] },
          { name: 'CSV Files', extensions: ['csv'] },
          { name: 'Tab-Delimited Files', extensions: ['tsv', 'txt'] }
        ]
      : preferredFormat === 'tsv'
        ? [
            { name: 'Tab-Delimited Files', extensions: ['tsv', 'txt'] },
            { name: 'CSV Files', extensions: ['csv'] },
            { name: 'JSON Files', extensions: ['json'] }
          ]
        : [
            { name: 'CSV Files', extensions: ['csv'] },
            { name: 'Tab-Delimited Files', extensions: ['tsv', 'txt'] },
            { name: 'JSON Files', extensions: ['json'] }
          ]

    const options: SaveDialogOptions = {
      title: 'Export Live Data Viewer Buffer (May Contain Sensitive Pipeline Data)',
      defaultPath: `${suggestedName}.${preferredFormat}`,
      filters
    }
    const { dialog } = await import('electron')
    const picked = win && !win.isDestroyed()
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return null
    return {
      path: picked.filePath,
      format: formatFromExtension(picked.filePath, preferredFormat)
    }
  }
}

/** Registers strict main-only local execution & Data Viewer IPC channels (`varia:ssis-studio-exec-*`, `varia:ssis-studio-viewer-*`). */
export function registerSsisStudioExecutionIpc(deps: SsisStudioExecutionIpcDeps): void {
  const { ipcMain, trusted, execution } = deps

  const register = <T>(channel: string, action: (arg: unknown) => Promise<T> | T, fallback: string): void => {
    ipcMain.handle(channel, async (event, arg): Promise<ApiResult<T>> => {
      if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
      try {
        return { ok: true, value: await action(arg) }
      } catch (error) {
        return asFailure(error, fallback)
      }
    })
  }

  register('varia:ssis-studio-exec-state', () => execution.getActiveRuns(), 'Could not read local SSIS execution state.')

  register('varia:ssis-studio-exec-start', async arg => {
    const input = ssisStartExecutionSchema.parse(arg)
    return execution.start(input)
  }, 'Could not start local SSIS execution.')

  register('varia:ssis-studio-exec-resume', async arg => {
    const { runId } = ssisResumeExecutionSchema.parse(arg)
    return execution.resume(runId)
  }, 'Could not resume paused SSIS execution.')

  register('varia:ssis-studio-exec-stop', async arg => {
    const { runId } = ssisStopExecutionSchema.parse(arg)
    return execution.stop(runId)
  }, 'Could not stop local SSIS execution.')

  register('varia:ssis-studio-viewer-control', async arg => {
    const input = ssisDataViewerControlSchema.parse(arg)
    return execution.controlDataViewer(input)
  }, 'Could not control live SSIS Data Viewer.')

  register('varia:ssis-studio-viewer-scrub', arg => {
    const input = ssisDataViewerScrubSchema.parse(arg ?? {})
    return execution.scrubDataViewers(input)
  }, 'Could not scrub live SSIS Data Viewer buffers.')

  register('varia:ssis-studio-viewer-export', async arg => {
    const input = ssisDataViewerExportSchema.parse(arg)
    return execution.exportDataViewer(input)
  }, 'Could not export live SSIS Data Viewer buffer.')
}
