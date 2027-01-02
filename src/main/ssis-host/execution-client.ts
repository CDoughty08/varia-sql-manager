import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { cancelReasons, type CancelReason } from '../../shared/ipc/wire/protocol'
import {
  ssisHostTargetBands,
  type SsisHostMethods,
  type SsisHostProbeResult,
  type SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import {
  ssisDataViewerLimits,
  ssisExecutionLimits,
  ssisExecutionLogLevels,
  ssisExecutionScopes,
  ssisExecutionSpanSchema,
  ssisNodeExecutionStatuses,
  ssisNodePerfStatSchema,
  type SsisActiveExecutionSnapshot,
  type SsisDataViewerAttachSpec,
  type SsisDataViewerControlInput,
  type SsisDataViewerControlResult,
  type SsisExecutionEvent,
  type SsisExecutionScope,
  type SsisResumeExecutionResult,
  type SsisStartExecutionResult,
  type SsisStopExecutionResult
} from '../../shared/ssis-studio/execution.ts'
import type { SsisExecutionTargetKind } from '../../shared/ssis-studio/portability.ts'
import type { SsisHostProbeOptions, SsisHostRequestOptions } from './supervisor'

/**
 * Minimal Varia.SsisHost transport contract needed by SsisHostExecutionClient.
 * Satisfied by `SsisHostSupervisor` and by lightweight Node mock sidecars in Vitest.
 */
export interface SsisHostExecutionTransport {
  readonly supported: boolean
  probe(targetBand?: SsisHostTargetBand, options?: SsisHostProbeOptions): Promise<SsisHostProbeResult>
  stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }>
  abortStage?(stageId: string, options?: SsisHostRequestOptions): Promise<unknown>
  runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']>
  resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']>
  stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']>
  controlDataViewer?(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']>
  /**
   * Optional router hook returning a run-pinned transport bound strictly to the provider resolved at `start()` time
   * so mid-run target switches never reroute control, cancel, abortStage, or fallback restart to another provider.
   */
  resolveExecutionTransport?(targetId?: string): SsisHostExecutionTransport | undefined
  /** A run-owned transport, never shared with another run, metadata request or editor. */
  createIsolatedExecutionHost?(): SsisHostExecutionTransport | undefined
  cancel(generation: number, id: number, reason: CancelReason): void
  restart?(): Promise<void>
  stop(): Promise<void>
}

export interface HostExecutionStartParams {
  /** Main-only decision based on the prepared package or project snapshot. */
  readonly isolateWindowsHost?: boolean
  /** Main-only ownership check for launches still awaiting a host probe or staging. */
  readonly isCurrent?: () => boolean
  readonly trusted: boolean
  readonly packageId: string
  readonly packageName: string
  readonly kind?: 'package' | 'project'
  readonly scope: SsisExecutionScope
  readonly targetBand: SsisHostTargetBand
  readonly packageXml?: string
  readonly ispacBytes?: Uint8Array
  readonly packageEntryName?: string
  readonly packagePassword?: string
  readonly allowUserKey?: boolean
  readonly targetExecutableId?: string
  readonly selectedExecutableIds?: readonly string[]
  readonly pauseAtStart?: boolean
  readonly workspaceRoot?: string
  readonly targetId?: string
  readonly targetKind?: SsisExecutionTargetKind
  readonly hybridMode?: {
    readonly remoteHostLabel: string
    readonly remoteTargetNodeIds: readonly string[]
  }
  readonly dataViewers?: readonly SsisDataViewerAttachSpec[]
}

export interface SsisHostExecutionClientDeps {
  readonly host?: SsisHostExecutionTransport
  readonly onEvent?: (event: SsisExecutionEvent) => void
  /** Package XML payloads larger than this UTF-8 byte threshold transfer via PR 1C chunked stage RPC (`ssisHost.stage.*`). */
  readonly inlineThresholdBytes?: number
  /** Grace window (ms) after ssisHost.exec.stop and CANCEL before falling back to host restart/kill. */
  readonly stopGraceMs?: number
}

interface PendingWideRow {
  readonly rowIndex: number
  readonly totalCols: number
  readonly cells: (string | null)[]
  readonly received: Uint8Array
  receivedCount: number
}

/** The rows of one viewer: what the host says it sampled against what arrived and what is known to be missing. */
interface ViewerRowCounts {
  iteration: number
  /** Sampled by earlier sessions of this viewer: one cut short is replaced when a loop runs its data flow again, and counts from 0. */
  before: number
  sampled: number
  delivered: number
  omitted: number
}

interface ActiveRunEntry {
  readonly host: SsisHostExecutionTransport
  snapshot: SsisActiveExecutionSnapshot
  generation?: number
  requestId?: number
  stopping: boolean
  stopRequest?: Promise<SsisStopExecutionResult>
  settled: boolean
  done: Promise<void>
  readonly pendingWideRows: Map<string, PendingWideRow>
  readonly viewerRows: Map<string, ViewerRowCounts>
}

const DEFAULT_INLINE_THRESHOLD_BYTES = 1_500_000
const DEFAULT_STOP_GRACE_MS = 2_500
/** How long a stopped run may take to end by itself, with its totals, before CANCEL ends the request. */
const STOP_ANSWER_MS = 1_000

const hostStartedEventSchema = z.object({
  type: z.literal('execution.started'),
  runId: z.string().min(1).max(64),
  scope: z.enum(ssisExecutionScopes),
  targetBand: z.enum(ssisHostTargetBands),
  ssisHostPid: z.number().int().min(1),
  skippedExecutableIds: z.array(z.string().max(ssisExecutionLimits.maxIdChars)).max(2048).optional()
}).strict()

const hostPausedEventSchema = z.object({
  type: z.literal('execution.paused'),
  runId: z.string().min(1).max(64),
  ssisHostPid: z.number().int().min(1),
  scriptProxyPid: z.number().int().min(1).optional(),
  targetBand: z.enum(ssisHostTargetBands),
  scope: z.enum(ssisExecutionScopes),
  message: z.string().max(ssisExecutionLimits.maxMessageChars)
}).strict()

const hostResumedEventSchema = z.object({
  type: z.literal('execution.resumed'),
  runId: z.string().min(1).max(64),
  ssisHostPid: z.number().int().min(1)
}).strict()

const hostScriptProxyEventSchema = z.object({
  type: z.literal('execution.scriptProxy'),
  runId: z.string().min(1).max(64),
  ssisHostPid: z.number().int().min(1),
  scriptProxyPid: z.number().int().min(1)
}).strict()

const hostNodeStatusEventSchema = z.object({
  type: z.literal('execution.nodeStatus'),
  runId: z.string().min(1).max(64),
  updates: z.array(z.object({
    executableId: z.string().max(ssisExecutionLimits.maxIdChars).optional(),
    refId: z.string().max(ssisExecutionLimits.maxIdChars).optional(),
    name: z.string().max(ssisExecutionLimits.maxSourceChars).optional(),
    status: z.enum(ssisNodeExecutionStatuses),
    durationMs: z.number().int().min(0).optional(),
    startedAtMs: z.number().int().min(0).optional(),
    endedAtMs: z.number().int().min(0).optional(),
    hostOrigin: z.string().min(1).max(160).optional(),
    nodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
    parentNodeId: z.string().min(1).max(ssisExecutionLimits.maxIdChars).optional(),
    kind: z.string().min(1).max(64).optional()
  }).strict()).max(512)
}).strict()

const hostRunPerfOutcomeSchema = z.object({
  spans: z.array(ssisExecutionSpanSchema).max(ssisExecutionLimits.maxSpans).optional(),
  nodeStats: z.array(ssisNodePerfStatSchema).max(ssisExecutionLimits.maxNodeStats).optional(),
  spansTruncated: z.boolean().optional(),
  totalSpanCount: z.number().int().min(0).optional()
}).strict()

const hostRowCountsEventSchema = z.object({
  type: z.literal('execution.rowCounts'),
  runId: z.string().min(1).max(64),
  updates: z.array(z.object({
    pathId: z.string().max(ssisExecutionLimits.maxSourceChars).optional(),
    pathName: z.string().max(ssisExecutionLimits.maxSourceChars).optional(),
    sourceName: z.string().max(ssisExecutionLimits.maxSourceChars).optional(),
    destName: z.string().max(ssisExecutionLimits.maxSourceChars).optional(),
    rows: z.number().int().min(0),
    active: z.boolean()
  }).strict()).max(512)
}).strict()

const hostLogEventSchema = z.object({
  type: z.literal('execution.log'),
  runId: z.string().min(1).max(64),
  entries: z.array(z.object({
    seq: z.number().int().min(1),
    timestamp: z.string().max(64),
    level: z.enum(ssisExecutionLogLevels),
    source: z.string().max(ssisExecutionLimits.maxSourceChars),
    message: z.string().max(ssisExecutionLimits.maxMessageChars),
    code: z.number().int().optional(),
    rows: z.number().int().min(0).optional(),
    hostOrigin: z.string().min(1).max(160).optional()
  }).strict()).max(256),
  droppedCount: z.number().int().min(0).optional()
}).strict()

const hostViewerMetaEventSchema = z.object({
  type: z.literal('execution.viewerMeta'),
  runId: z.string().min(1).max(64),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  taskId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  pathId: z.string().min(1).max(ssisExecutionLimits.maxIdChars),
  pathName: z.string().max(ssisExecutionLimits.maxSourceChars),
  iterationIndex: z.number().int().min(1),
  columns: z.array(z.object({
    name: z.string().max(ssisDataViewerLimits.maxColumnNameChars),
    lineageId: z.string().max(512),
    dataType: z.string().max(64),
    length: z.number().int().min(0).optional(),
    precision: z.number().int().min(0).optional(),
    scale: z.number().int().min(0).optional()
  }).strict()).max(ssisDataViewerLimits.maxColumns),
  optimizedOutCount: z.number().int().min(0),
  columnsTruncated: z.boolean(),
  paused: z.boolean()
}).strict()

const hostWideRowSchema = z.object({
  rowIndex: z.number().int().min(0),
  colOffset: z.number().int().min(0).max(ssisDataViewerLimits.maxColumns),
  totalCols: z.number().int().min(1).max(ssisDataViewerLimits.maxColumns),
  cells: z.array(z.string().max(ssisDataViewerLimits.maxCellChars).nullable()).max(ssisDataViewerLimits.maxColumns),
  done: z.boolean()
}).strict()

const hostViewerBatchEventSchema = z.object({
  type: z.literal('execution.viewerBatch'),
  runId: z.string().min(1).max(64),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  seq: z.number().int().min(1),
  iterationIndex: z.number().int().min(1),
  bufferIndex: z.number().int().min(1),
  rows: z.array(z.array(z.string().max(ssisDataViewerLimits.maxCellChars).nullable()).max(ssisDataViewerLimits.maxColumns)).max(ssisDataViewerLimits.maxBatchRows),
  wideRow: hostWideRowSchema.optional(),
  totalRowsSeen: z.number().int().min(0),
  rowsSampled: z.number().int().min(0),
  truncatedCells: z.number().int().min(0),
  rowsCapped: z.boolean(),
  bytesCapped: z.boolean(),
  paused: z.boolean(),
  endOfRowset: z.boolean()
}).strict()

/** The little that a rejected batch must still say for its rows to be counted as left out. */
const rejectedViewerBatchSchema = z.object({
  type: z.literal('execution.viewerBatch'),
  runId: z.string().min(1).max(64),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  rows: z.custom<readonly unknown[]>(value => Array.isArray(value)).optional().catch(undefined),
  wideRow: z.object({ done: z.boolean() }).optional().catch(undefined)
})

const hostViewerStatusEventSchema = z.object({
  type: z.literal('execution.viewerStatus'),
  runId: z.string().min(1).max(64),
  viewerId: z.string().min(1).max(ssisDataViewerLimits.maxViewerIdChars),
  state: z.string().min(1).max(32),
  iterationIndex: z.number().int().min(0),
  totalRowsSeen: z.number().int().min(0),
  rowsSampled: z.number().int().min(0)
}).strict()

const hostEventSchema = z.discriminatedUnion('type', [
  hostStartedEventSchema,
  hostPausedEventSchema,
  hostResumedEventSchema,
  hostScriptProxyEventSchema,
  hostNodeStatusEventSchema,
  hostRowCountsEventSchema,
  hostLogEventSchema,
  hostViewerMetaEventSchema,
  hostViewerBatchEventSchema,
  hostViewerStatusEventSchema
])

/**
 * Main-process client supervising local SSIS execution in `Varia.SsisHost` (PR 5B).
 * - Cleanly reports `{ supported: false, reason }` on non-Windows or missing local SSIS runtime.
 * - Transfers package XML strictly in memory (inline sensitive frame ≤ 1.5 MiB or PR 1C chunked
 *   `stageSnapshot` > 1.5 MiB; zero plaintext temp files; sensitive buffers zeroed in `finally`).
 * - Streams validated `IDTSEvents` / row counts / Pause-at-Start PID updates to the renderer.
 * - Supports Resume (`ssisHost.exec.resume`) and Stop (`ssisHost.exec.stop`, then a `CANCEL` frame, then a kill fallback).
 */
export class SsisHostExecutionClient {
  private readonly inlineThresholdBytes: number
  private readonly stopGraceMs: number
  private readonly activeByRunId = new Map<string, ActiveRunEntry>()
  private readonly activeByPackageId = new Map<string, ActiveRunEntry>()
  private readonly startingPackages = new Map<string, symbol>()
  private resetEpoch = 0

  constructor(private readonly deps: SsisHostExecutionClientDeps = {}) {
    this.inlineThresholdBytes = deps.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES
    this.stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  }

  get supported(): boolean {
    return !!this.deps.host?.supported
  }

  getActiveRuns(): readonly SsisActiveExecutionSnapshot[] {
    return [...this.activeByRunId.values()].map(entry => entry.snapshot)
  }

  getActiveForPackage(packageId: string): SsisActiveExecutionSnapshot | null {
    return this.activeByPackageId.get(packageId)?.snapshot ?? null
  }

  async start(params: HostExecutionStartParams): Promise<SsisStartExecutionResult> {
    if (!params.trusted) {
      throw Object.assign(
        new Error('This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages locally.'),
        { code: 'SSIS_UNTRUSTED_WORKSPACE' }
      )
    }

    const rawHost = this.deps.host
    const sharedHost = rawHost?.resolveExecutionTransport ? rawHost.resolveExecutionTransport(params.targetId) : rawHost
    if (!sharedHost || !sharedHost.supported) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Local SSIS package execution requires Windows with a local SQL Server Integration Services runtime.'
      }
    }

    if (this.activeByPackageId.has(params.packageId) || this.startingPackages.has(params.packageId)) {
      throw new Error(`Package "${params.packageName}" is already running locally. Stop the active run first.`)
    }

    const host = params.isolateWindowsHost ? sharedHost.createIsolatedExecutionHost?.() : sharedHost
    if (!host) {
      return {
        supported: false,
        reason: 'host-unavailable',
        message: 'This package needs a fresh Windows SSIS host. The selected target cannot start one.'
      }
    }
    let launched = false
    const epoch = this.resetEpoch
    const startToken = Symbol('start')
    // Reserve synchronously before awaiting host.probe so concurrent start() calls for the same package cannot race.
    this.startingPackages.set(params.packageId, startToken)
    try {
      // Probe installed ManagedDTS bands cleanly before launching execution.
      let probeResult: SsisHostProbeResult
      try {
        probeResult = await host.probe(params.targetBand, { allowInstalledFallback: true })
      } catch (error) {
        if (this.resetEpoch !== epoch) {
          return {
            supported: false,
            reason: 'host-unavailable',
            message: 'SSIS execution was canceled because the workbench was reset or closed.'
          }
        }
        if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'SSIS_HOST_BAND_BUSY') {
          throw error
        }
        const detail = error instanceof Error && error.message ? error.message : 'Varia.SsisHost could not be started.'
        return {
          supported: false,
          reason: 'host-unavailable',
          message: detail
        }
      }

      // Until the run is registered below, a scoped solution close cannot find it to stop it.
      if (this.resetEpoch !== epoch || params.isCurrent?.() === false) {
        return {
          supported: false,
          reason: 'host-unavailable',
          message: 'SSIS execution was canceled because the workbench was reset or closed.'
        }
      }

      if (!probeResult.supported) {
        return {
          supported: false,
          reason: 'windows-only',
          message: 'Local SSIS package execution requires Windows.'
        }
      }

      const installedBands = probeResult.bands.filter(b => b.installed)
      if (installedBands.length === 0) {
        return {
          supported: false,
          reason: 'runtime-missing',
          message: 'No local SQL Server Integration Services runtime (15.0 / 16.0 / 17.0) was detected on this machine. Install SSIS to execute packages locally.'
        }
      }

      const effectiveBand: SsisHostTargetBand = installedBands.some(b => b.band === params.targetBand)
        ? params.targetBand
        : installedBands[installedBands.length - 1]!.band

      const runId = randomUUID()
      const pauseAtStart = params.pauseAtStart === true
      let resolveDone!: () => void
      const done = new Promise<void>(resolve => { resolveDone = resolve })

      const entry: ActiveRunEntry = {
        host,
        snapshot: {
          runId,
          packageId: params.packageId,
          packageName: params.packageName,
          scope: params.scope,
          status: 'starting',
          targetBand: effectiveBand,
          ...(params.targetKind ? { targetKind: params.targetKind } : {}),
          startedAt: new Date().toISOString()
        },
        stopping: false,
        settled: false,
        done,
        pendingWideRows: new Map(),
        viewerRows: new Map()
      }

      this.activeByRunId.set(runId, entry)
      this.activeByPackageId.set(params.packageId, entry)

      // Launch execution in the background so `start()` returns immediately and events stream live over IPC.
      launched = true
      void this.driveRun(host, entry, params, effectiveBand, pauseAtStart, epoch, resolveDone)

      return {
        supported: true,
        runId,
        packageId: params.packageId,
        packageName: params.packageName,
        scope: params.scope,
        targetBand: effectiveBand,
        pauseAtStart
      }
    } finally {
      if (this.startingPackages.get(params.packageId) === startToken) {
        this.startingPackages.delete(params.packageId)
      }
      if (!launched && params.isolateWindowsHost) await host.stop().catch(() => {})
    }
  }

  async resume(runId: string): Promise<SsisResumeExecutionResult> {
    const entry = this.activeByRunId.get(runId)
    if (!entry) {
      return { runId, resumed: false, found: false }
    }
    const host = entry.host
    return host.resumeExecution(
      { runId },
      entry.generation !== undefined ? { generation: entry.generation } : {}
    )
  }

  async stop(runId: string): Promise<SsisStopExecutionResult> {
    const entry = this.activeByRunId.get(runId)
    if (!entry) {
      return { runId, stopped: false, found: false }
    }
    // Renderer stop and solution teardown can overlap. Share the entire stop/cancel/kill sequence.
    if (entry.stopRequest) return entry.stopRequest
    entry.stopRequest = this.stopRun(entry)
    try {
      return await entry.stopRequest
    } finally {
      entry.stopRequest = undefined
    }
  }

  private async stopRun(entry: ActiveRunEntry): Promise<SsisStopExecutionResult> {
    const { runId } = entry.snapshot
    entry.stopping = true
    const host = entry.host

    // Always dispatch stop/cancel/restart strictly to the provider pinned when this run started,
    // even if the user switched execution targets or disconnected another target mid-run.
    // exec.stop alone first: the run then ends by itself and answers with its final span and task totals, which a
    // CANCEL frame would cut off. CANCEL follows when the host does not know the run or does not answer in time.
    const stopping = host.stopExecution(
      { runId },
      entry.generation !== undefined ? { generation: entry.generation } : {}
    ).catch(() => undefined)
    let answerTimer: ReturnType<typeof setTimeout> | undefined
    const unanswered = await Promise.race([
      entry.done.then(() => false),
      stopping.then(result => result?.found ? new Promise<never>(() => {}) : true),
      new Promise<boolean>(resolve => { answerTimer = setTimeout(() => resolve(true), Math.min(STOP_ANSWER_MS, this.stopGraceMs)) })
    ])
    clearTimeout(answerTimer)
    if (unanswered && !entry.settled && entry.generation !== undefined && entry.requestId !== undefined) {
      host.cancel(entry.generation, entry.requestId, cancelReasons.user)
    }
    await stopping

    // Wait up to stopGraceMs for graceful settlement; if still stuck in a COM call, fall back to restart/kill on the pinned host.
    if (!entry.settled) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = await Promise.race([
        entry.done.then(() => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), this.stopGraceMs) })
      ])
      if (timer) clearTimeout(timer)
      if (timedOut && !entry.settled) {
        try {
          if (typeof host.restart === 'function') await host.restart()
          else await host.stop()
        } catch {
          // Host already closed.
        }
        return { runId, stopped: true, found: true, forced: true }
      }
    }

    return { runId, stopped: true, found: true }
  }

  async controlDataViewer(input: SsisDataViewerControlInput): Promise<SsisDataViewerControlResult> {
    const entry = this.activeByRunId.get(input.runId)
    if (!entry || !entry.host.controlDataViewer) {
      return { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: false, found: false, state: 'not_found' }
    }
    return entry.host.controlDataViewer(
      { runId: input.runId, viewerId: input.viewerId, action: input.action },
      entry.generation !== undefined ? { generation: entry.generation } : {}
    )
  }

  async reset(): Promise<void> {
    this.resetEpoch++
    this.startingPackages.clear()
    const runIds = [...this.activeByRunId.keys()]
    await Promise.allSettled(runIds.map(runId => this.stop(runId)))
  }

  private async driveRun(
    host: SsisHostExecutionTransport,
    entry: ActiveRunEntry,
    params: HostExecutionStartParams,
    effectiveBand: SsisHostTargetBand,
    pauseAtStart: boolean,
    epoch: number,
    resolveDone: () => void
  ): Promise<void> {
    const isProject = params.kind === 'project'
    const payloadBytes = isProject
      ? (params.ispacBytes ? Buffer.from(params.ispacBytes) : Buffer.alloc(0))
      : Buffer.from(params.packageXml ?? '', 'utf8')
    const startedMs = Date.now()
    const viewerParams = params.dataViewers && params.dataViewers.length > 0 ? params.dataViewers : undefined
    try {
      let runParams: SsisHostMethods['ssisHost.exec.run']['params']
      let pinnedGeneration: number | undefined

      if (isProject || payloadBytes.byteLength > this.inlineThresholdBytes) {
        const staged = await host.stageSnapshot(payloadBytes, { kind: isProject ? 'project' : 'package', targetBand: effectiveBand })
        pinnedGeneration = staged.generation
        entry.generation = staged.generation
        // If stop() or reset() was invoked while chunked staging was in flight, abort the stage and exit without launching execution.
        if (entry.stopping || this.resetEpoch !== epoch || params.isCurrent?.() === false) {
          await host.abortStage?.(staged.stageId, { generation: staged.generation }).catch(() => {})
          this.emit({
            type: 'completed',
            runId: entry.snapshot.runId,
            packageId: entry.snapshot.packageId,
            status: 'cancelled',
            elapsedMs: Date.now() - startedMs,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            message: 'Local SSIS execution was canceled before starting.'
          })
          return
        }
        runParams = {
          trusted: true,
          runId: entry.snapshot.runId,
          kind: isProject ? 'project' : 'package',
          scope: params.scope,
          stageId: staged.stageId,
          ...(isProject && params.packageEntryName ? { packageEntryName: params.packageEntryName } : {}),
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          targetBand: effectiveBand,
          ...(params.targetExecutableId ? { targetExecutableId: params.targetExecutableId } : {}),
          ...(params.selectedExecutableIds && params.selectedExecutableIds.length > 0 ? { selectedExecutableIds: params.selectedExecutableIds } : {}),
          pauseAtStart,
          ...(params.workspaceRoot ? { workspaceRoot: params.workspaceRoot, requireWorkspacePluginPin: true } : {}),
          ...(params.hybridMode ? { hybridMode: params.hybridMode } : {}),
          ...(viewerParams ? { dataViewers: viewerParams } : {})
        }
      } else {
        if (entry.stopping || this.resetEpoch !== epoch) {
          this.emit({
            type: 'completed',
            runId: entry.snapshot.runId,
            packageId: entry.snapshot.packageId,
            status: 'cancelled',
            elapsedMs: Date.now() - startedMs,
            errorCount: 0,
            warningCount: 0,
            droppedEvents: 0,
            message: 'Local SSIS execution was canceled before starting.'
          })
          return
        }
        runParams = {
          trusted: true,
          runId: entry.snapshot.runId,
          kind: 'package',
          scope: params.scope,
          packageXmlBase64: payloadBytes.toString('base64'),
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          targetBand: effectiveBand,
          ...(params.targetExecutableId ? { targetExecutableId: params.targetExecutableId } : {}),
          ...(params.selectedExecutableIds && params.selectedExecutableIds.length > 0 ? { selectedExecutableIds: params.selectedExecutableIds } : {}),
          pauseAtStart,
          ...(params.workspaceRoot ? { workspaceRoot: params.workspaceRoot, requireWorkspacePluginPin: true } : {}),
          ...(params.hybridMode ? { hybridMode: params.hybridMode } : {}),
          ...(viewerParams ? { dataViewers: viewerParams } : {})
        }
      }

      const result = await host.runExecution(runParams, {
        ...(pinnedGeneration !== undefined ? { generation: pinnedGeneration } : {}),
        targetBand: effectiveBand,
        onSent: (id, gen) => {
          entry.requestId = id
          entry.generation = gen
          // If stop() or reset() raced with framing before onSent fired, immediately deliver CANCEL + stopExecution.
          if (entry.stopping || this.resetEpoch !== epoch) {
            host.cancel(gen, id, cancelReasons.user)
            void host.stopExecution({ runId: entry.snapshot.runId }, { generation: gen }).catch(() => {})
          }
        },
        onEvent: raw => this.handleHostEvent(entry, raw)
      })

      const finalStatus = entry.stopping || this.resetEpoch !== epoch || result.status === 'cancelled'
        ? 'cancelled'
        : result.status === 'succeeded'
          ? 'succeeded'
          : 'failed'

      const perfParsed = hostRunPerfOutcomeSchema.safeParse({
        ...(result.spans !== undefined ? { spans: result.spans } : {}),
        ...(result.nodeStats !== undefined ? { nodeStats: result.nodeStats } : {}),
        ...(result.spansTruncated !== undefined ? { spansTruncated: result.spansTruncated } : {}),
        ...(result.totalSpanCount !== undefined ? { totalSpanCount: result.totalSpanCount } : {})
      })
      const perf = perfParsed.success ? perfParsed.data : undefined

      this.settleViewerRows(entry)
      this.emit({
        type: 'completed',
        runId: entry.snapshot.runId,
        packageId: entry.snapshot.packageId,
        status: finalStatus,
        elapsedMs: result.elapsedMs,
        ssisHostPid: result.ssisHostPid,
        ...(result.scriptProxyPid !== undefined ? { scriptProxyPid: result.scriptProxyPid } : {}),
        errorCount: result.errorCount,
        warningCount: result.warningCount,
        droppedEvents: result.droppedEvents,
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(perf?.spans ? { spans: perf.spans } : {}),
        ...(perf?.nodeStats ? { nodeStats: perf.nodeStats } : {}),
        ...(perf?.spansTruncated !== undefined ? { spansTruncated: perf.spansTruncated } : {}),
        ...(perf?.totalSpanCount !== undefined ? { totalSpanCount: perf.totalSpanCount } : {})
      })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined
      const cancelled = entry.stopping || this.resetEpoch !== epoch || code === 'CANCELLED'
      const message = cancelled
        ? 'Local SSIS execution was canceled.'
        : error instanceof Error && error.message
          ? error.message
          : 'Local SSIS execution failed unexpectedly.'

      this.settleViewerRows(entry)
      this.emit({
        type: 'completed',
        runId: entry.snapshot.runId,
        packageId: entry.snapshot.packageId,
        status: cancelled ? 'cancelled' : 'failed',
        elapsedMs: Math.max(0, Date.now() - startedMs),
        ...(entry.snapshot.ssisHostPid !== undefined ? { ssisHostPid: entry.snapshot.ssisHostPid } : {}),
        ...(entry.snapshot.scriptProxyPid !== undefined ? { scriptProxyPid: entry.snapshot.scriptProxyPid } : {}),
        errorCount: cancelled ? 0 : 1,
        warningCount: 0,
        droppedEvents: 0,
        message,
        ...(code ? { code } : {})
      })
    } finally {
      payloadBytes.fill(0)
      entry.pendingWideRows.clear()
      entry.settled = true
      if (this.activeByRunId.get(entry.snapshot.runId) === entry) {
        this.activeByRunId.delete(entry.snapshot.runId)
      }
      if (this.activeByPackageId.get(entry.snapshot.packageId) === entry) {
        this.activeByPackageId.delete(entry.snapshot.packageId)
      }
      if (params.isolateWindowsHost) await host.stop().catch(() => {})
      resolveDone()
    }
  }

  private handleHostEvent(entry: ActiveRunEntry, raw: unknown): boolean {
    const parsed = hostEventSchema.safeParse(raw)
    if (!parsed.success) {
      // A malformed frame must not kill the stream, but rows it carried are missing from the viewer, so say so.
      const rejected = rejectedViewerBatchSchema.safeParse(raw)
      if (rejected.success && rejected.data.runId === entry.snapshot.runId) {
        const { viewerId, rows, wideRow } = rejected.data
        const lastWideChunk = wideRow?.done === true
        if (lastWideChunk) entry.pendingWideRows.delete(viewerId)
        this.omitViewerRows(entry, viewerId, (rows?.length ?? 0) + (lastWideChunk ? 1 : 0))
      }
      return true
    }
    const ev = parsed.data
    if (ev.runId !== entry.snapshot.runId) return true

    const packageId = entry.snapshot.packageId
    switch (ev.type) {
      case 'execution.started':
        entry.snapshot = {
          ...entry.snapshot,
          status: 'running',
          ssisHostPid: ev.ssisHostPid
        }
        this.emit({
          type: 'started',
          runId: ev.runId,
          packageId,
          packageName: entry.snapshot.packageName,
          scope: ev.scope,
          targetBand: ev.targetBand,
          ...(entry.snapshot.targetKind ? { targetKind: entry.snapshot.targetKind } : {}),
          ssisHostPid: ev.ssisHostPid,
          skippedExecutableIds: ev.skippedExecutableIds ?? []
        })
        return true

      case 'execution.paused':
        entry.snapshot = {
          ...entry.snapshot,
          status: 'paused',
          ssisHostPid: ev.ssisHostPid,
          ...(ev.scriptProxyPid !== undefined ? { scriptProxyPid: ev.scriptProxyPid } : {}),
          pauseMessage: ev.message
        }
        this.emit({
          type: 'paused',
          runId: ev.runId,
          packageId,
          ssisHostPid: ev.ssisHostPid,
          ...(ev.scriptProxyPid !== undefined ? { scriptProxyPid: ev.scriptProxyPid } : {}),
          targetBand: ev.targetBand,
          ...(entry.snapshot.targetKind ? { targetKind: entry.snapshot.targetKind } : {}),
          scope: ev.scope,
          message: ev.message
        })
        return true

      case 'execution.resumed':
        entry.snapshot = {
          ...entry.snapshot,
          status: 'running',
          ssisHostPid: ev.ssisHostPid,
          pauseMessage: undefined
        }
        this.emit({
          type: 'resumed',
          runId: ev.runId,
          packageId,
          ssisHostPid: ev.ssisHostPid
        })
        return true

      case 'execution.scriptProxy':
        entry.snapshot = {
          ...entry.snapshot,
          ssisHostPid: ev.ssisHostPid,
          scriptProxyPid: ev.scriptProxyPid
        }
        this.emit({
          type: 'scriptProxy',
          runId: ev.runId,
          packageId,
          ssisHostPid: ev.ssisHostPid,
          scriptProxyPid: ev.scriptProxyPid
        })
        return true

      case 'execution.nodeStatus':
        this.emit({
          type: 'nodeStatus',
          runId: ev.runId,
          packageId,
          updates: ev.updates
        })
        return true

      case 'execution.rowCounts':
        this.emit({
          type: 'rowCounts',
          runId: ev.runId,
          packageId,
          updates: ev.updates
        })
        return true

      case 'execution.log':
        this.emit({
          type: 'log',
          runId: ev.runId,
          packageId,
          entries: ev.entries,
          ...(ev.droppedCount !== undefined ? { droppedCount: ev.droppedCount } : {})
        })
        return true

      case 'execution.viewerMeta': {
        const counts = this.viewerRowsOf(entry, ev.viewerId)
        if (ev.iterationIndex <= counts.iteration) {
          counts.before += counts.sampled
          counts.sampled = 0
        }
        counts.iteration = ev.iterationIndex
        this.emit({
          type: 'viewerMeta',
          runId: ev.runId,
          packageId,
          viewerId: ev.viewerId,
          taskId: ev.taskId,
          pathId: ev.pathId,
          pathName: ev.pathName,
          iterationIndex: ev.iterationIndex,
          columns: ev.columns,
          optimizedOutCount: ev.optimizedOutCount,
          columnsTruncated: ev.columnsTruncated,
          paused: ev.paused
        })
        return true
      }

      case 'execution.viewerBatch': {
        const counts = this.viewerRowsOf(entry, ev.viewerId)
        counts.sampled = Math.max(counts.sampled, ev.rowsSampled)
        let rows: (readonly (string | null)[])[] = ev.rows as (readonly (string | null)[])[]
        if (ev.wideRow) {
          let acc = entry.pendingWideRows.get(ev.viewerId)
          if (acc && acc.rowIndex !== ev.wideRow.rowIndex) this.omitViewerRows(entry, ev.viewerId, 1)
          if (!acc || acc.rowIndex !== ev.wideRow.rowIndex || acc.totalCols !== ev.wideRow.totalCols) {
            acc = {
              rowIndex: ev.wideRow.rowIndex,
              totalCols: ev.wideRow.totalCols,
              cells: new Array<string | null>(ev.wideRow.totalCols).fill(null),
              received: new Uint8Array(ev.wideRow.totalCols),
              receivedCount: 0
            }
            entry.pendingWideRows.set(ev.viewerId, acc)
          }
          for (let i = 0; i < ev.wideRow.cells.length; i++) {
            const targetCol = ev.wideRow.colOffset + i
            if (targetCol >= 0 && targetCol < acc.totalCols) {
              acc.cells[targetCol] = ev.wideRow.cells[i] ?? null
              if (acc.received[targetCol] === 0) {
                acc.received[targetCol] = 1
                acc.receivedCount++
              }
            }
          }
          if (!ev.wideRow.done) {
            return true
          }
          entry.pendingWideRows.delete(ev.viewerId)
          // Only emit a wide row when every column [0..totalCols) was actually received;
          // discard incomplete rows rather than emitting bogus NULLs.
          if (acc.receivedCount === acc.totalCols) {
            rows = [...rows, acc.cells]
          } else {
            this.omitViewerRows(entry, ev.viewerId, 1)
          }
        } else if (entry.pendingWideRows.delete(ev.viewerId)) {
          // A non-wide batch supersedes any stale incomplete wide-row buffer for this viewer.
          this.omitViewerRows(entry, ev.viewerId, 1)
        }
        counts.delivered += rows.length
        this.emit({
          type: 'viewerBatch',
          runId: ev.runId,
          packageId,
          viewerId: ev.viewerId,
          seq: ev.seq,
          iterationIndex: ev.iterationIndex,
          bufferIndex: ev.bufferIndex,
          rows,
          totalRowsSeen: ev.totalRowsSeen,
          rowsSampled: ev.rowsSampled,
          truncatedCells: ev.truncatedCells,
          rowsCapped: ev.rowsCapped,
          bytesCapped: ev.bytesCapped,
          paused: ev.paused,
          endOfRowset: ev.endOfRowset
        })
        return true
      }

      case 'execution.viewerStatus': {
        const counts = this.viewerRowsOf(entry, ev.viewerId)
        counts.sampled = Math.max(counts.sampled, ev.rowsSampled)
        this.emit({
          type: 'viewerStatus',
          runId: ev.runId,
          packageId,
          viewerId: ev.viewerId,
          state: ev.state,
          iterationIndex: ev.iterationIndex,
          totalRowsSeen: ev.totalRowsSeen,
          rowsSampled: ev.rowsSampled
        })
        // The host's own count is settled only once the path is done or cut short.
        if (ev.state === 'completed' || ev.state === 'released') this.reconcileViewerRows(entry, ev.viewerId, counts)
        return true
      }
    }
  }

  private viewerRowsOf(entry: ActiveRunEntry, viewerId: string): ViewerRowCounts {
    let counts = entry.viewerRows.get(viewerId)
    if (!counts) entry.viewerRows.set(viewerId, counts = { iteration: 0, before: 0, sampled: 0, delivered: 0, omitted: 0 })
    return counts
  }

  /** The host may drop a batch when its queue is full, which only its count of sampled rows shows. */
  private reconcileViewerRows(entry: ActiveRunEntry, viewerId: string, counts: ViewerRowCounts): void {
    this.omitViewerRows(entry, viewerId, Math.max(0, counts.before + counts.sampled - counts.delivered - counts.omitted))
  }

  /** At the end of a run, for the viewers whose path never said that it was done: detached, or lost with their host. */
  private settleViewerRows(entry: ActiveRunEntry): void {
    for (const [viewerId, counts] of entry.viewerRows) this.reconcileViewerRows(entry, viewerId, counts)
  }

  private omitViewerRows(entry: ActiveRunEntry, viewerId: string, rows: number): void {
    if (rows === 0) return
    const counts = this.viewerRowsOf(entry, viewerId)
    counts.omitted += rows
    this.emit({ type: 'viewerOmitted', runId: entry.snapshot.runId, packageId: entry.snapshot.packageId, viewerId, omittedRows: counts.omitted })
  }

  private emit(event: SsisExecutionEvent): void {
    try {
      this.deps.onEvent?.(event)
    } catch {
      // Isolate listener errors so execution lifecycle stays clean.
    }
  }
}
