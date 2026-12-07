import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { boundedRecord } from '../../shared/zod-bounds'
import { cancelReasons, type CancelReason } from '../../shared/ipc/wire/protocol'
import {
  ssisHostHybridLimits,
  type SsisHostMethods,
  type SsisHostProbeResult,
  type SsisHostTargetBand,
  type SsisVariableOverrideValue
} from '../../shared/ssis-host/methods'
import {
  hybridTargetIdForRemote,
  type SsisExecutionTargetCapabilities
} from '../../shared/ssis-studio/portability'
import type { SsisHostRequestOptions } from '../ssis-host/supervisor'
import type { ISsisExecutionProvider } from './execution-router'

export const HYBRID_LOCAL_ORIGIN = 'Local .NET'

const SENSITIVE_VAR_NAME_RE = /(?:password|passwd|(?<![a-z])pwd(?![a-z])|secret|token|connection\s*string|connstr|credential|bearer|(?:api|access|private|secret|master|account|shared[_-]?access|encryption|signing|auth|client|subscription)[_-]?key)/i
const SENSITIVE_INLINE_VALUE_RE = /(?:(?:^|;)\s*(?:Password|Pwd|ApiKey|Api\s*Key|AccountKey|SharedAccessKey|SharedAccessSignature|PrivateKey|Private\s*Key|ClientSecret|Client\s*Secret|Access\s*Token)\s*=|\bBearer\s+\S{8,}|[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@)/i

export function filterNonSensitiveHybridMutations(
  mutations: Readonly<Record<string, SsisVariableOverrideValue>> | undefined
): Readonly<Record<string, SsisVariableOverrideValue>> | undefined {
  if (!mutations) return undefined
  const out: Record<string, SsisVariableOverrideValue> = {}
  let count = 0
  for (const [key, entry] of Object.entries(mutations)) {
    const trimmed = key.trim()
    if (!trimmed) continue
    const unwrapped = trimmed.startsWith('@[') && trimmed.endsWith(']') && trimmed.length > 3
      ? trimmed.slice(2, -1).trim()
      : trimmed
    if (unwrapped.toLowerCase().startsWith('system::')) continue
    if (SENSITIVE_VAR_NAME_RE.test(unwrapped)) continue
    if (typeof entry.value === 'string' && SENSITIVE_INLINE_VALUE_RE.test(entry.value)) continue
    out[trimmed] = entry
    count++
  }
  return count > 0 ? out : undefined
}

export function formatRemoteHostOrigin(remoteShortLabel: string): string {
  const trimmed = remoteShortLabel.trim()
  if (!trimmed) return 'Remote: Windows Host'
  if (trimmed.toLowerCase().startsWith('remote:')) return trimmed
  return `Remote: ${trimmed}`
}

export interface HybridLeafCompleteParams {
  readonly runId: string
  readonly proxyCallId: string
  readonly ok: boolean
  readonly cancelled?: boolean
  readonly hostOrigin: string
  readonly durationMs?: number
  readonly errorMessage?: string
  readonly errorCode?: number
  readonly rowsProcessed?: number
  readonly variableMutations?: Readonly<Record<string, SsisVariableOverrideValue>>
}

export interface HybridLocalProviderLike extends ISsisExecutionProvider {
  completeHybridLeaf(
    params: HybridLeafCompleteParams,
    options?: { readonly generation?: number }
  ): Promise<{ readonly runId: string; readonly proxyCallId: string; readonly completed: boolean; readonly found: boolean }>
}

export interface HybridEligibilityPlan {
  readonly eligible: boolean
  readonly remoteTargetNodeIds: readonly string[]
  readonly blockedReasons: readonly string[]
}

export interface HybridExecutionCoordinatorOptions {
  readonly evaluateEligibility?: (
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    payloadBytes: Uint8Array | undefined
  ) => Promise<HybridEligibilityPlan> | HybridEligibilityPlan
  readonly inlineThresholdBytes?: number
  readonly sharedFileRoots?: readonly string[]
  readonly maxStagedPayloads?: number
  readonly stagedPayloadTtlMs?: number
  readonly leafShutdownGraceMs?: number
  readonly remoteStopTimeoutMs?: number
}

const DEFAULT_REMOTE_INLINE_THRESHOLD_BYTES = 1_500_000
const DEFAULT_MAX_STAGED_PAYLOADS = 4
const DEFAULT_STAGED_PAYLOAD_TTL_MS = 5 * 60_000
const DEFAULT_LEAF_SHUTDOWN_GRACE_MS = 5_000
const DEFAULT_REMOTE_STOP_TIMEOUT_MS = 2_000

const hybridOverrideEntrySchema = z.object({
  dataType: z.string().min(1).max(ssisHostHybridLimits.maxOverrideDataTypeChars),
  value: z.union([
    z.string().max(ssisHostHybridLimits.maxOverrideValueChars),
    z.number().finite(),
    z.boolean()
  ]).nullable().optional()
}).strict()

const hybridLeafRequestEventSchema = z.object({
  type: z.literal('execution.hybridLeafRequest'),
  runId: z.string().min(1).max(64),
  proxyCallId: z.string().min(1).max(64),
  executableId: z.string().min(1).max(1024),
  executableRefId: z.string().max(1024).optional(),
  executableName: z.string().min(1).max(260),
  creationName: z.string().max(512).optional(),
  parentNodeId: z.string().max(1024).optional(),
  iterationIndex: z.number().int().min(1).optional(),
  variableOverrides: boundedRecord(z.record(z.string().min(1).max(ssisHostHybridLimits.maxOverrideNameChars), hybridOverrideEntrySchema), ssisHostHybridLimits.maxVariableOverrides, `variableOverrides cannot exceed ${ssisHostHybridLimits.maxVariableOverrides} entries.`).optional(),
  parameterOverrides: boundedRecord(z.record(z.string().min(1).max(ssisHostHybridLimits.maxOverrideNameChars), hybridOverrideEntrySchema), ssisHostHybridLimits.maxParameterOverrides, `parameterOverrides cannot exceed ${ssisHostHybridLimits.maxParameterOverrides} entries.`).optional()
}).strict()

interface ActiveRemoteLeaf {
  readonly proxyCallId: string
  readonly remoteRunId: string
  readonly executableId: string
  generation?: number
  requestId?: number
  readonly viewerIds: Set<string>
  cancelled: boolean
}

interface ActiveHybridRun {
  readonly runId: string
  readonly trusted: true
  readonly kind: 'package' | 'project'
  readonly targetBand?: SsisHostTargetBand
  readonly packageEntryName?: string
  readonly packagePassword?: string
  readonly remoteHostOrigin: string
  readonly payloadBytes: Buffer
  readonly dataViewers: SsisHostMethods['ssisHost.exec.run']['params']['dataViewers']
  localGeneration?: number
  localRequestId?: number
  stopping: boolean
  readonly activeRemoteLeaves: Map<string, ActiveRemoteLeaf>
  readonly viewerOwner: Map<string, { readonly owner: 'local' | 'remote'; readonly remoteRunId?: string; readonly generation?: number }>
  readonly remoteLeafPromises: Set<Promise<void>>
}

function normalizeNodeMatch(raw: string | undefined): string {
  if (!raw) return ''
  return raw.trim().replace(/^\{|\}$/g, '').toLowerCase()
}

function viewerMatchesLeaf(
  viewerTaskId: string,
  leaf: { readonly executableId: string; readonly executableRefId?: string; readonly executableName: string }
): boolean {
  const target = normalizeNodeMatch(viewerTaskId)
  if (!target) return false
  return target === normalizeNodeMatch(leaf.executableId)
    || target === normalizeNodeMatch(leaf.executableRefId)
    || target === normalizeNodeMatch(leaf.executableName)
}

function tagEventWithOrigin(raw: unknown, hostOrigin: string, rewriteRunId?: string): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const ev = raw as Record<string, unknown>
  const type = ev.type
  if (type === 'execution.log' && Array.isArray(ev.entries)) {
    return {
      ...ev,
      ...(rewriteRunId ? { runId: rewriteRunId } : {}),
      entries: ev.entries.map(item => {
        if (!item || typeof item !== 'object') return item
        const entry = item as Record<string, unknown>
        return entry.hostOrigin ? entry : { ...entry, hostOrigin }
      })
    }
  }
  if (type === 'execution.nodeStatus' && Array.isArray(ev.updates)) {
    return {
      ...ev,
      ...(rewriteRunId ? { runId: rewriteRunId } : {}),
      updates: ev.updates.map(item => {
        if (!item || typeof item !== 'object') return item
        const upd = item as Record<string, unknown>
        return upd.hostOrigin ? upd : { ...upd, hostOrigin }
      })
    }
  }
  if (rewriteRunId && typeof ev.runId === 'string') {
    return { ...ev, runId: rewriteRunId }
  }
  return raw
}

/**
 * Electron Main coordinator for opt-in **Task-Level Hybrid Split Execution** (Phase 8F).
 *
 * Pairs a local cross-platform `.NET` runner (`Varia.Ssis.Runner --rpc`) with a configured remote
 * Windows host (`RemoteWindowsExecutionProvider`):
 * - Executes Control Flow DAG, containers (`Sequence`/`ForLoop`/`ForEachLoop`), and cross-platform
 *   tasks locally on `Varia.Ssis.Engine`.
 * - Intercepts `execution.hybridLeafRequest` callbacks for Windows-only **leaf** executables,
 *   dispatches `scope: 'container'` targeted leaf runs to the paired remote Windows host with
 *   non-sensitive variable/parameter snapshots, streams remote logs/row-counts/Data Viewers tagged
 *   with `hostOrigin: "Remote: <host>"`, and returns non-sensitive `ReadWrite` variable mutations.
 * - Dynamically routes `controlDataViewer` (`Pause`/`Resume`/`Step`/`Detach`) and `stopExecution`
 *   cancellation to whichever provider currently owns the active task/viewer.
 */
interface StagedHybridPayload {
  readonly bytes: Buffer
  readonly kind: 'package' | 'project'
  readonly timer: ReturnType<typeof setTimeout>
}

export class HybridExecutionCoordinator implements ISsisExecutionProvider {
  readonly targetId: string
  readonly kind = 'hybridSplit' as const

  private readonly inlineThresholdBytes: number
  private readonly maxStagedPayloads: number
  private readonly stagedPayloadTtlMs: number
  private readonly leafShutdownGraceMs: number
  private readonly remoteStopTimeoutMs: number
  private readonly stagedPayloads = new Map<string, StagedHybridPayload>()
  private readonly activeRuns = new Map<string, ActiveHybridRun>()
  private readonly activeRemoteRequests = new Set<string>()
  private stagingEpoch = 0

  constructor(
    private readonly localProvider: HybridLocalProviderLike,
    private readonly remoteProvider: ISsisExecutionProvider,
    private readonly options: HybridExecutionCoordinatorOptions = {}
  ) {
    this.targetId = hybridTargetIdForRemote(remoteProvider.targetId)
    this.inlineThresholdBytes = options.inlineThresholdBytes ?? DEFAULT_REMOTE_INLINE_THRESHOLD_BYTES
    this.maxStagedPayloads = Math.max(1, options.maxStagedPayloads ?? DEFAULT_MAX_STAGED_PAYLOADS)
    this.stagedPayloadTtlMs = Math.max(50, options.stagedPayloadTtlMs ?? DEFAULT_STAGED_PAYLOAD_TTL_MS)
    this.leafShutdownGraceMs = Math.max(50, options.leafShutdownGraceMs ?? DEFAULT_LEAF_SHUTDOWN_GRACE_MS)
    this.remoteStopTimeoutMs = Math.max(50, options.remoteStopTimeoutMs ?? Math.min(this.leafShutdownGraceMs, DEFAULT_REMOTE_STOP_TIMEOUT_MS))
  }

  get sharedFileRoots(): readonly string[] {
    return this.options.sharedFileRoots ?? []
  }

  get supported(): boolean {
    return this.localProvider.supported && this.remoteProvider.supported
  }

  get unavailableReason(): string | undefined {
    if (!this.localProvider.supported) {
      return this.localProvider.unavailableReason ?? 'Local .NET SSIS runner is unavailable.'
    }
    if (!this.remoteProvider.supported) {
      return this.remoteProvider.unavailableReason ?? 'Paired remote Windows host is unavailable.'
    }
    return undefined
  }

  get label(): string {
    return `Hybrid Split (Local .NET + ${this.remoteProvider.shortLabel})`
  }

  get shortLabel(): string {
    return `Hybrid (${this.remoteProvider.shortLabel})`
  }

  get description(): string {
    return `Opt-in Task-Level Hybrid Split — runs cross-platform tasks & containers on Local .NET and proxies Windows-only leaf tasks to ${this.remoteProvider.shortLabel} with variable sync.`
  }

  get remoteHostLabel(): string {
    return this.remoteProvider.shortLabel
  }

  async getCapabilities(options?: {
    readonly forceRefresh?: boolean
    readonly targetBand?: SsisHostTargetBand
  }): Promise<SsisExecutionTargetCapabilities> {
    const [localCaps, remoteCaps] = await Promise.all([
      this.localProvider.getCapabilities(options),
      this.remoteProvider.getCapabilities(options)
    ])
    const mergedProviders = Array.from(new Set([
      ...(localCaps.installedProviders ?? []),
      ...(remoteCaps.installedProviders ?? [])
    ]))
    return {
      targetId: this.targetId,
      kind: this.kind,
      os: localCaps.os,
      arch: localCaps.arch,
      ...(remoteCaps.ssisBand ? { ssisBand: remoteCaps.ssisBand } : {}),
      supports32BitRuntime: remoteCaps.supports32BitRuntime,
      ...(mergedProviders.length > 0 ? { installedProviders: mergedProviders } : {}),
      ...(remoteCaps.installedExtensions ? { installedExtensions: remoteCaps.installedExtensions } : {}),
      ...(remoteCaps.installedTools ? { installedTools: remoteCaps.installedTools } : {}),
      supportsWindowsAuth: Boolean(localCaps.supportsWindowsAuth || remoteCaps.supportsWindowsAuth),
      supportsMsdtc: false,
      supportsUnixOdbc: localCaps.supportsUnixOdbc,
      ...(remoteCaps.remoteWinFormsModes ? { remoteWinFormsModes: remoteCaps.remoteWinFormsModes } : {}),
      latencyMs: remoteCaps.latencyMs ?? 0
    }
  }

  async probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
    if (!this.supported) return { supported: false, reason: 'windows-only' }
    const [localProbe, remoteProbe] = await Promise.all([
      this.localProvider.probe ? this.localProvider.probe(targetBand) : Promise.resolve({ supported: false as const, reason: 'windows-only' as const }),
      this.remoteProvider.probe ? this.remoteProvider.probe(targetBand) : Promise.resolve({ supported: false as const, reason: 'windows-only' as const })
    ])
    if (!localProbe.supported) return localProbe
    return remoteProbe.supported ? remoteProbe : localProbe
  }

  async stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
    if (!this.localProvider.stageSnapshot) {
      throw new Error(`${this.localProvider.label} does not support chunked staging.`)
    }
    if (this.stagedPayloads.size >= this.maxStagedPayloads) {
      throw new Error(`Hybrid Split staging cache exceeded limit of ${this.maxStagedPayloads} pending snapshots.`)
    }
    const epoch = this.stagingEpoch
    const staged = await this.localProvider.stageSnapshot(bytes, options)
    if (epoch !== this.stagingEpoch) {
      await this.localProvider.abortStage?.(staged.stageId, { generation: staged.generation }).catch(() => {})
      throw new Error('Hybrid Split snapshot staging was cancelled during shutdown.')
    }
    // M6: Retain a bounded in-memory copy with an .unref()'d TTL timer that zeroes abandoned buffers automatically.
    const copy = Buffer.from(bytes)
    const timer = setTimeout(() => {
      const stale = this.stagedPayloads.get(staged.stageId)
      if (stale) {
        stale.bytes.fill(0)
        this.stagedPayloads.delete(staged.stageId)
      }
    }, this.stagedPayloadTtlMs)
    timer.unref?.()
    this.stagedPayloads.set(staged.stageId, {
      bytes: copy,
      kind: options.kind,
      timer
    })
    return staged
  }

  async abortStage(stageId: string, options?: SsisHostRequestOptions): Promise<unknown> {
    const cached = this.stagedPayloads.get(stageId)
    if (cached) {
      clearTimeout(cached.timer)
      cached.bytes.fill(0)
      this.stagedPayloads.delete(stageId)
    }
    return this.localProvider.abortStage ? this.localProvider.abortStage(stageId, options) : undefined
  }

  async runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    const stagedEntry = params.stageId ? this.stagedPayloads.get(params.stageId) : undefined
    if (stagedEntry && params.stageId) {
      clearTimeout(stagedEntry.timer)
      this.stagedPayloads.delete(params.stageId)
    }

    const payloadBytes = stagedEntry
      ? stagedEntry.bytes
      : params.packageXmlBase64
        ? Buffer.from(params.packageXmlBase64, 'base64')
        : Buffer.alloc(0)

    const remoteHostOrigin = formatRemoteHostOrigin(this.remoteProvider.shortLabel)

    try {
      // H4: Defense-in-depth Workspace Trust gate at coordinator entry.
      if (params.trusted !== true) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          ssisHostPid: process.pid,
          errorCount: 1,
          warningCount: 0,
          droppedEvents: 0,
          skippedExecutableIds: [],
          message: 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages in Hybrid Split mode.',
          code: 'SSIS_UNTRUSTED_WORKSPACE'
        }
      }

      let remoteTargetNodeIds: readonly string[] = params.hybridMode?.remoteTargetNodeIds ?? []
      if (this.options.evaluateEligibility) {
        const plan = await this.options.evaluateEligibility(params, payloadBytes)
        if (!plan.eligible) {
          const detail = plan.blockedReasons.length > 0
            ? plan.blockedReasons.join(' ')
            : 'Package is not eligible for Task-Level Hybrid Split Execution.'
          return {
            ok: false,
            status: 'failed',
            elapsedMs: 0,
            ssisHostPid: process.pid,
            errorCount: 1,
            warningCount: 0,
            droppedEvents: 0,
            skippedExecutableIds: [],
            message: `${detail} Run the full package on ${this.remoteProvider.label} instead.`,
            code: 'HYBRID_INELIGIBLE'
          }
        }
        if (remoteTargetNodeIds.length === 0) {
          remoteTargetNodeIds = plan.remoteTargetNodeIds
        }
      }

      // H4: Fail closed if neither evaluateEligibility nor caller provided at least one Windows-only leaf target ID.
      if (remoteTargetNodeIds.length === 0) {
        return {
          ok: false,
          status: 'failed',
          elapsedMs: 0,
          ssisHostPid: process.pid,
          errorCount: 1,
          warningCount: 0,
          droppedEvents: 0,
          skippedExecutableIds: [],
          message: `Package has no eligible Windows-only leaf tasks for Task-Level Hybrid Split Execution. Run on Local .NET or ${this.remoteProvider.label} instead.`,
          code: 'HYBRID_INELIGIBLE'
        }
      }

      const activeRun: ActiveHybridRun = {
        runId: params.runId,
        trusted: true,
        kind: params.kind ?? (stagedEntry?.kind ?? 'package'),
        targetBand: params.targetBand,
        packageEntryName: params.packageEntryName,
        packagePassword: params.packagePassword,
        remoteHostOrigin,
        payloadBytes,
        dataViewers: params.dataViewers,
        stopping: false,
        activeRemoteLeaves: new Map(),
        viewerOwner: new Map(),
        remoteLeafPromises: new Set()
      }
      this.activeRuns.set(params.runId, activeRun)

      // Pre-register viewer ownership: viewers whose taskId isn't a remote leaf belong to local .NET.
      const remoteSet = new Set(remoteTargetNodeIds.map(normalizeNodeMatch).filter(Boolean))
      if (params.dataViewers) {
        for (const v of params.dataViewers) {
          if (!remoteSet.has(normalizeNodeMatch(v.taskId))) {
            activeRun.viewerOwner.set(v.viewerId, { owner: 'local' })
          }
        }
      }

      const localRunParams: SsisHostMethods['ssisHost.exec.run']['params'] = {
        ...params,
        hybridMode: {
          remoteHostLabel: this.remoteProvider.shortLabel,
          remoteTargetNodeIds
        }
      }

      try {
        const result = await this.localProvider.runExecution(localRunParams, {
          ...options,
          onSent: (id, gen) => {
            activeRun.localRequestId = id
            activeRun.localGeneration = gen
            options.onSent?.(id, gen)
            if (activeRun.stopping) {
              this.localProvider.cancel?.(gen, id, cancelReasons.user)
              void this.localProvider.stopExecution({ runId: activeRun.runId }, { generation: gen }).catch(() => {})
            }
          },
          onEvent: (raw, bytes) => {
            if (raw && typeof raw === 'object' && (raw as { type?: unknown }).type === 'execution.hybridLeafRequest') {
              const parsedLeaf = hybridLeafRequestEventSchema.safeParse(raw)
              if (parsedLeaf.success && parsedLeaf.data.runId === activeRun.runId) {
                const leafTask = this.dispatchRemoteLeaf(activeRun, parsedLeaf.data, options.onEvent)
                activeRun.remoteLeafPromises.add(leafTask)
                void leafTask.finally(() => activeRun.remoteLeafPromises.delete(leafTask))
                return true
              }
              // Fail closed: immediately complete the rejected hybrid leaf request with ok: false
              // so Varia.Ssis.Runner never deadlocks waiting on a callback that will never arrive.
              const rec = raw as Record<string, unknown>
              const rawRunId = typeof rec.runId === 'string' ? rec.runId : activeRun.runId
              const rawProxyCallId = typeof rec.proxyCallId === 'string' && rec.proxyCallId.length > 0 && rec.proxyCallId.length <= 64
                ? rec.proxyCallId
                : undefined
              if (rawProxyCallId && rawRunId === activeRun.runId) {
                const detail = parsedLeaf.success
                  ? 'Hybrid leaf request runId mismatch.'
                  : `Rejected invalid hybridLeafRequest payload: ${parsedLeaf.error.issues[0]?.message ?? 'schema validation failed'}.`
                const failTask = this.localProvider.completeHybridLeaf({
                  runId: activeRun.runId,
                  proxyCallId: rawProxyCallId,
                  ok: false,
                  hostOrigin: activeRun.remoteHostOrigin,
                  durationMs: 0,
                  errorMessage: detail
                }, { generation: activeRun.localGeneration }).then(() => {}, () => {})
                activeRun.remoteLeafPromises.add(failTask)
                void failTask.finally(() => activeRun.remoteLeafPromises.delete(failTask))
              }
              return true
            }
            return options.onEvent?.(tagEventWithOrigin(raw, HYBRID_LOCAL_ORIGIN), bytes)
          }
        })

        // Ensure every span & nodeStat carries explicit hostOrigin ('Local .NET' vs 'Remote: <host>').
        const taggedSpans = result.spans?.map(s => (s.hostOrigin ? s : { ...s, hostOrigin: HYBRID_LOCAL_ORIGIN }))
        const taggedNodeStats = result.nodeStats?.map(n => (n.hostOrigin ? n : { ...n, hostOrigin: HYBRID_LOCAL_ORIGIN }))

        return {
          ...result,
          ...(taggedSpans ? { spans: taggedSpans } : {}),
          ...(taggedNodeStats ? { nodeStats: taggedNodeStats } : {})
        }
      } finally {
        // H3: If local runner crashed or exited early while remote leaves are still active, cancel & stop all
        // remaining remote leaves and bound settlement with a grace timeout so runExecution never hangs.
        await this.cancelAndDrainRemoteLeaves(activeRun, cancelReasons.shutdown)
        this.activeRuns.delete(params.runId)
      }
    } finally {
      payloadBytes.fill(0)
    }
  }

  async resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    return this.localProvider.resumeExecution(params, options)
  }

  async stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    const activeRun = this.activeRuns.get(params.runId)
    const remoteStops: Promise<unknown>[] = []
    if (activeRun) {
      activeRun.stopping = true
      if (activeRun.localGeneration !== undefined && activeRun.localRequestId !== undefined) {
        this.localProvider.cancel?.(activeRun.localGeneration, activeRun.localRequestId, cancelReasons.user)
      }
      for (const leaf of activeRun.activeRemoteLeaves.values()) {
        leaf.cancelled = true
        if (leaf.generation !== undefined && leaf.requestId !== undefined) {
          this.remoteProvider.cancel?.(leaf.generation, leaf.requestId, cancelReasons.user)
        }
        remoteStops.push(
          this.remoteProvider.stopExecution(
            { runId: leaf.remoteRunId },
            leaf.generation !== undefined ? { generation: leaf.generation } : {}
          ).catch(() => {})
        )
      }
    }

    // Dispatch local stop immediately in parallel with bounded-timeout remote stops so hung remote RPCs never block local cancellation.
    const localStopPromise = this.localProvider.stopExecution(params, options)
    if (remoteStops.length === 0) {
      return localStopPromise
    }

    let remoteTimer: ReturnType<typeof setTimeout> | undefined
    const boundedRemoteStops = Promise.race([
      Promise.allSettled(remoteStops).then(() => {}),
      new Promise<void>(resolve => {
        remoteTimer = setTimeout(resolve, this.remoteStopTimeoutMs)
        remoteTimer.unref?.()
      })
    ]).finally(() => {
      if (remoteTimer !== undefined) clearTimeout(remoteTimer)
    })

    const [localResult] = await Promise.all([localStopPromise, boundedRemoteStops])
    return localResult
  }

  async controlDataViewer(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']> {
    const activeRun = this.activeRuns.get(params.runId)
    const ownerEntry = activeRun?.viewerOwner.get(params.viewerId)

    if (ownerEntry?.owner === 'remote' && ownerEntry.remoteRunId) {
      if (!this.remoteProvider.controlDataViewer) {
        return { runId: params.runId, viewerId: params.viewerId, action: params.action, applied: false, found: false, state: 'unsupported' }
      }
      const res = await this.remoteProvider.controlDataViewer(
        { runId: ownerEntry.remoteRunId, viewerId: params.viewerId, action: params.action },
        ownerEntry.generation !== undefined ? { generation: ownerEntry.generation } : {}
      )
      return { ...res, runId: params.runId }
    }

    if (!this.localProvider.controlDataViewer) {
      return { runId: params.runId, viewerId: params.viewerId, action: params.action, applied: false, found: false, state: 'unsupported' }
    }
    return this.localProvider.controlDataViewer(params, options)
  }

  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    return this.withRemoteStagedPayload(
      params,
      options,
      (remoteParams, remoteOptions) => this.remoteProvider.validatePackage(remoteParams, remoteOptions)
    )
  }

  refreshMetadata(
    params: SsisHostMethods['ssisHost.metadata.refresh']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.metadata.refresh']['result']> {
    if (!this.remoteProvider.refreshMetadata) {
      throw new Error(`${this.remoteProvider.label} does not support metadata refresh.`)
    }
    return this.withRemoteStagedPayload(
      params,
      options,
      (remoteParams, remoteOptions) => this.remoteProvider.refreshMetadata!(remoteParams, remoteOptions)
    )
  }

  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']> {
    if (this.remoteProvider.testConnection) {
      return this.trackRemoteRequest(options, trackedOptions => this.remoteProvider.testConnection!(params, trackedOptions))
    }
    if (this.localProvider.testConnection) {
      return this.localProvider.testConnection(params, options)
    }
    throw new Error(`${this.label} does not support connection testing.`)
  }

  listExtensions(
    params: SsisHostMethods['ssisHost.extensions.list']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.list']['result']> {
    if (!this.remoteProvider.listExtensions) {
      throw new Error(`${this.remoteProvider.label} does not support extension discovery.`)
    }
    return this.trackRemoteRequest(options, trackedOptions => this.remoteProvider.listExtensions!(params, trackedOptions))
  }

  inspectExtension(
    params: SsisHostMethods['ssisHost.extensions.inspect']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.inspect']['result']> {
    if (!this.remoteProvider.inspectExtension) {
      throw new Error(`${this.remoteProvider.label} does not support extension reflection.`)
    }
    return this.withRemoteStagedPayload(
      params,
      options,
      (remoteParams, remoteOptions) => this.remoteProvider.inspectExtension!(remoteParams, remoteOptions)
    )
  }

  applyExtensionProperties(
    params: SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.extensions.applyAndValidate']['result']> {
    if (!this.remoteProvider.applyExtensionProperties) {
      throw new Error(`${this.remoteProvider.label} does not support extension property updates.`)
    }
    return this.withRemoteStagedPayload(
      params,
      options,
      (remoteParams, remoteOptions) => this.remoteProvider.applyExtensionProperties!(remoteParams, remoteOptions)
    )
  }

  openWinForms(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']> {
    if (!this.remoteProvider.openWinForms) {
      throw new Error(`${this.remoteProvider.label} does not support embedded WinForms streaming.`)
    }
    return this.withRemoteStagedPayload(
      params,
      options,
      (remoteParams, remoteOptions) => this.remoteProvider.openWinForms!(remoteParams, remoteOptions)
    )
  }

  sendWinFormsInput(
    params: SsisHostMethods['ssisHost.winforms.input']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.input']['result']> {
    if (!this.remoteProvider.sendWinFormsInput) {
      return Promise.resolve({ accepted: false, active: false })
    }
    return this.trackRemoteRequest(options, trackedOptions => this.remoteProvider.sendWinFormsInput!(params, trackedOptions))
  }

  winFormsClipboard(
    params: SsisHostMethods['ssisHost.winforms.clipboard']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.clipboard']['result']> {
    if (!this.remoteProvider.winFormsClipboard) {
      return Promise.resolve({ ok: false, active: false, action: params.action })
    }
    return this.trackRemoteRequest(options, trackedOptions => this.remoteProvider.winFormsClipboard!(params, trackedOptions))
  }

  resizeWinForms(
    params: SsisHostMethods['ssisHost.winforms.resize']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.resize']['result']> {
    if (!this.remoteProvider.resizeWinForms) {
      return Promise.resolve({ resized: false, active: false, width: params.width, height: params.height })
    }
    return this.trackRemoteRequest(options, trackedOptions => this.remoteProvider.resizeWinForms!(params, trackedOptions))
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    const remoteKey = `${generation}:${id}`
    if (this.activeRemoteRequests.has(remoteKey)) {
      this.remoteProvider.cancel?.(generation, id, reason)
      return
    }
    // Cancel any active remote leaves for the matching hybrid run as well as the local runner request.
    for (const run of this.activeRuns.values()) {
      if (run.localGeneration === generation && run.localRequestId === id) {
        run.stopping = true
        for (const leaf of run.activeRemoteLeaves.values()) {
          leaf.cancelled = true
          if (leaf.generation !== undefined && leaf.requestId !== undefined) {
            this.remoteProvider.cancel?.(leaf.generation, leaf.requestId, reason)
          }
          void this.remoteProvider.stopExecution(
            { runId: leaf.remoteRunId },
            leaf.generation !== undefined ? { generation: leaf.generation } : {}
          ).catch(() => {})
        }
      }
    }
    this.localProvider.cancel?.(generation, id, reason)
  }

  async restart(): Promise<void> {
    await Promise.allSettled([
      this.localProvider.restart?.(),
      this.remoteProvider.restart?.()
    ])
  }

  /**
   * H3: Safely cancels all active hybrid runs and zeroes cached staged payloads when this paired remote host
   * is removed or reconfigured — NEVER stopping the shared `localProvider` used by other targets.
   */
  async disposeRemote(): Promise<void> {
    this.stagingEpoch++
    for (const cached of this.stagedPayloads.values()) {
      clearTimeout(cached.timer)
      cached.bytes.fill(0)
    }
    this.stagedPayloads.clear()

    const stopTasks: Promise<unknown>[] = []
    for (const run of this.activeRuns.values()) {
      run.stopping = true
      if (run.localGeneration !== undefined && run.localRequestId !== undefined) {
        this.localProvider.cancel?.(run.localGeneration, run.localRequestId, cancelReasons.shutdown)
      }
      stopTasks.push(
        this.localProvider.stopExecution(
          { runId: run.runId },
          run.localGeneration !== undefined ? { generation: run.localGeneration } : {}
        ).catch(() => {})
      )
      stopTasks.push(this.cancelAndDrainRemoteLeaves(run, cancelReasons.shutdown))
    }
    if (stopTasks.length > 0) {
      await Promise.allSettled(stopTasks)
    }
  }

  async stop(): Promise<void> {
    await this.disposeRemote()
    await Promise.allSettled([
      this.remoteProvider.stop?.()
    ])
  }

  private async trackRemoteRequest<R>(
    options: SsisHostRequestOptions | undefined,
    invoke: (trackedOptions: SsisHostRequestOptions) => Promise<R>
  ): Promise<R> {
    const trackedKeys = new Set<string>()
    try {
      return await invoke({
        ...options,
        onSent: (id, gen) => {
          const key = `${gen}:${id}`
          trackedKeys.add(key)
          this.activeRemoteRequests.add(key)
          options?.onSent?.(id, gen)
        }
      })
    } finally {
      for (const key of trackedKeys) {
        this.activeRemoteRequests.delete(key)
      }
    }
  }

  private async withRemoteStagedPayload<
    P extends { readonly stageId?: string; readonly targetBand?: SsisHostTargetBand },
    R
  >(
    params: P,
    options: SsisHostRequestOptions | undefined,
    invoke: (remoteParams: P, remoteOptions: SsisHostRequestOptions | undefined) => Promise<R>
  ): Promise<R> {
    const localStageId = params.stageId
    if (!localStageId) {
      return this.trackRemoteRequest(options, trackedOptions => invoke(params, trackedOptions))
    }

    const stagedEntry = this.stagedPayloads.get(localStageId)
    if (stagedEntry) {
      clearTimeout(stagedEntry.timer)
      this.stagedPayloads.delete(localStageId)
    }

    let remoteStageId: string | undefined
    let remoteStageGeneration: number | undefined
    const targetBand = params.targetBand ?? options?.targetBand
    const localAbortOptions = options?.generation !== undefined ? { generation: options.generation } : undefined

    try {
      if (!stagedEntry) {
        throw new Error('Staged snapshot is no longer cached for Hybrid Split remote delegation.')
      }
      if (!this.remoteProvider.stageSnapshot) {
        throw new Error(`${this.remoteProvider.label} does not support chunked staging.`)
      }
      const remoteStaged = await this.remoteProvider.stageSnapshot(stagedEntry.bytes, {
        kind: stagedEntry.kind,
        ...(targetBand ? { targetBand } : {})
      })
      remoteStageId = remoteStaged.stageId
      remoteStageGeneration = remoteStaged.generation

      const remoteParams: P = {
        ...params,
        stageId: remoteStaged.stageId
      }
      const remoteOptions: SsisHostRequestOptions = {
        ...options,
        generation: remoteStaged.generation,
        ...(targetBand ? { targetBand } : {})
      }
      return await this.trackRemoteRequest(remoteOptions, trackedOptions => invoke(remoteParams, trackedOptions))
    } finally {
      if (remoteStageId) {
        await this.remoteProvider.abortStage?.(
          remoteStageId,
          remoteStageGeneration !== undefined ? { generation: remoteStageGeneration } : undefined
        ).catch(() => {})
      }
      await this.localProvider.abortStage?.(localStageId, localAbortOptions).catch(() => {})
      stagedEntry?.bytes.fill(0)
    }
  }

  private async cancelAndDrainRemoteLeaves(activeRun: ActiveHybridRun, reason: CancelReason): Promise<void> {
    const remoteStops: Promise<unknown>[] = []
    if (activeRun.activeRemoteLeaves.size > 0) {
      activeRun.stopping = true
      for (const leaf of activeRun.activeRemoteLeaves.values()) {
        leaf.cancelled = true
        if (leaf.generation !== undefined && leaf.requestId !== undefined) {
          this.remoteProvider.cancel?.(leaf.generation, leaf.requestId, reason)
        }
        remoteStops.push(
          this.remoteProvider.stopExecution(
            { runId: leaf.remoteRunId },
            leaf.generation !== undefined ? { generation: leaf.generation } : {}
          ).catch(() => {})
        )
      }
    }
    if (remoteStops.length > 0) {
      let stopTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(remoteStops),
          new Promise<void>(resolve => {
            stopTimer = setTimeout(resolve, this.remoteStopTimeoutMs)
            stopTimer.unref?.()
          })
        ])
      } finally {
        if (stopTimer) clearTimeout(stopTimer)
      }
    }
    if (activeRun.remoteLeafPromises.size > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled([...activeRun.remoteLeafPromises]),
          new Promise<void>(resolve => {
            graceTimer = setTimeout(resolve, this.leafShutdownGraceMs)
            graceTimer.unref?.()
          })
        ])
      } finally {
        if (graceTimer) clearTimeout(graceTimer)
      }
    }
  }

  private async dispatchRemoteLeaf(
    activeRun: ActiveHybridRun,
    req: z.infer<typeof hybridLeafRequestEventSchema>,
    forwardEvent?: (event: unknown, bytes: number) => boolean | void
  ): Promise<void> {
    const remoteRunId = `hyb_${randomUUID().replace(/-/g, '').slice(0, 28)}`
    const leafViewers = activeRun.dataViewers?.filter(v => viewerMatchesLeaf(v.taskId, req))
    const leafState: ActiveRemoteLeaf = {
      proxyCallId: req.proxyCallId,
      remoteRunId,
      executableId: req.executableId,
      viewerIds: new Set((leafViewers ?? []).map(v => v.viewerId)),
      cancelled: activeRun.stopping
    }
    activeRun.activeRemoteLeaves.set(req.proxyCallId, leafState)
    for (const viewerId of leafState.viewerIds) {
      activeRun.viewerOwner.set(viewerId, { owner: 'remote', remoteRunId })
    }

    const startedMs = Date.now()
    let remoteStageId: string | undefined
    let remoteStageGeneration: number | undefined

    try {
      if (activeRun.trusted !== true) {
        throw new Error('Workspace trust verification failed prior to remote leaf dispatch.')
      }
      if (activeRun.stopping) {
        await this.localProvider.completeHybridLeaf({
          runId: activeRun.runId,
          proxyCallId: req.proxyCallId,
          ok: false,
          cancelled: true,
          hostOrigin: activeRun.remoteHostOrigin,
          durationMs: 0,
          errorMessage: `Remote leaf task '${req.executableName}' cancelled before dispatch.`
        }, { generation: activeRun.localGeneration })
        return
      }

      const safeVarOverrides = filterNonSensitiveHybridMutations(req.variableOverrides)
      const safeParamOverrides = filterNonSensitiveHybridMutations(req.parameterOverrides)
      const useStage = activeRun.kind === 'project' || activeRun.payloadBytes.byteLength > this.inlineThresholdBytes
      let remoteParams: SsisHostMethods['ssisHost.exec.run']['params']
      if (useStage && this.remoteProvider.stageSnapshot) {
        const staged = await this.remoteProvider.stageSnapshot(activeRun.payloadBytes, {
          kind: activeRun.kind,
          ...(activeRun.targetBand ? { targetBand: activeRun.targetBand } : {})
        })
        remoteStageId = staged.stageId
        remoteStageGeneration = staged.generation
        leafState.generation = staged.generation
        for (const viewerId of leafState.viewerIds) {
          activeRun.viewerOwner.set(viewerId, { owner: 'remote', remoteRunId, generation: staged.generation })
        }
        remoteParams = {
          trusted: activeRun.trusted,
          runId: remoteRunId,
          kind: activeRun.kind,
          scope: 'container',
          stageId: staged.stageId,
          ...(activeRun.packageEntryName ? { packageEntryName: activeRun.packageEntryName } : {}),
          ...(activeRun.packagePassword ? { packagePassword: activeRun.packagePassword } : {}),
          ...(activeRun.targetBand ? { targetBand: activeRun.targetBand } : {}),
          targetExecutableId: req.executableId,
          ...(safeVarOverrides ? { variableOverrides: safeVarOverrides } : {}),
          ...(safeParamOverrides ? { parameterOverrides: safeParamOverrides } : {}),
          ...(leafViewers && leafViewers.length > 0 ? { dataViewers: leafViewers } : {})
        }
      } else {
        remoteParams = {
          trusted: activeRun.trusted,
          runId: remoteRunId,
          kind: 'package',
          scope: 'container',
          packageXmlBase64: activeRun.payloadBytes.toString('base64'),
          ...(activeRun.packagePassword ? { packagePassword: activeRun.packagePassword } : {}),
          ...(activeRun.targetBand ? { targetBand: activeRun.targetBand } : {}),
          targetExecutableId: req.executableId,
          ...(safeVarOverrides ? { variableOverrides: safeVarOverrides } : {}),
          ...(safeParamOverrides ? { parameterOverrides: safeParamOverrides } : {}),
          ...(leafViewers && leafViewers.length > 0 ? { dataViewers: leafViewers } : {})
        }
      }

      if (activeRun.stopping || leafState.cancelled) {
        if (remoteStageId) {
          await this.remoteProvider.abortStage?.(remoteStageId, remoteStageGeneration !== undefined ? { generation: remoteStageGeneration } : {}).catch(() => {})
        }
        await this.localProvider.completeHybridLeaf({
          runId: activeRun.runId,
          proxyCallId: req.proxyCallId,
          ok: false,
          cancelled: true,
          hostOrigin: activeRun.remoteHostOrigin,
          durationMs: Date.now() - startedMs,
          errorMessage: `Remote leaf task '${req.executableName}' cancelled before execution.`
        }, { generation: activeRun.localGeneration })
        return
      }

      let remoteRowsProcessed: number | undefined
      const remoteResult = await this.remoteProvider.runExecution(remoteParams, {
        ...(remoteStageGeneration !== undefined ? { generation: remoteStageGeneration } : {}),
        ...(activeRun.targetBand ? { targetBand: activeRun.targetBand } : {}),
        onSent: (id, gen) => {
          leafState.requestId = id
          leafState.generation = gen
          for (const viewerId of leafState.viewerIds) {
            activeRun.viewerOwner.set(viewerId, { owner: 'remote', remoteRunId, generation: gen })
          }
          if (activeRun.stopping || leafState.cancelled) {
            this.remoteProvider.cancel?.(gen, id, cancelReasons.user)
            void this.remoteProvider.stopExecution({ runId: remoteRunId }, { generation: gen }).catch(() => {})
          }
        },
        onEvent: (rawEv, bytes) => {
          if (!rawEv || typeof rawEv !== 'object') return true
          const type = (rawEv as { type?: unknown }).type
          // H6: Suppress remote sub-run lifecycle AND nodeStatus events (whose startedAtMs uses the remote sub-run's
          // t=0 clock) because the parent local SsisEngineExecutor already emits canonical parent-clock nodeStatus
          // events tagged with hostOrigin="Remote: <host>". Keep logs, rowCounts, and Data Viewer events!
          if (type === 'execution.started' || type === 'execution.paused' || type === 'execution.resumed' || type === 'execution.nodeStatus') {
            return true
          }
          if (type === 'execution.rowCounts' && Array.isArray((rawEv as { updates?: unknown }).updates)) {
            for (const u of (rawEv as { updates: { rows?: number }[] }).updates) {
              if (typeof u.rows === 'number' && Number.isFinite(u.rows)) {
                remoteRowsProcessed = Math.max(remoteRowsProcessed ?? 0, u.rows)
              }
            }
          }
          if (type === 'execution.viewerMeta' && typeof (rawEv as { viewerId?: unknown }).viewerId === 'string') {
            const vid = (rawEv as { viewerId: string }).viewerId
            leafState.viewerIds.add(vid)
            activeRun.viewerOwner.set(vid, { owner: 'remote', remoteRunId, generation: leafState.generation })
          }
          return forwardEvent?.(tagEventWithOrigin(rawEv, activeRun.remoteHostOrigin, activeRun.runId), bytes)
        }
      })

      if (remoteRowsProcessed === undefined && remoteResult.nodeStats) {
        const sumRows = remoteResult.nodeStats.reduce((acc, s) => acc + (s.rowsProcessed ?? 0), 0)
        if (sumRows > 0) remoteRowsProcessed = sumRows
      }

      const safeMutations = filterNonSensitiveHybridMutations(remoteResult.variableMutations)
      await this.localProvider.completeHybridLeaf({
        runId: activeRun.runId,
        proxyCallId: req.proxyCallId,
        ok: remoteResult.ok,
        cancelled: remoteResult.status === 'cancelled' || activeRun.stopping || leafState.cancelled,
        hostOrigin: activeRun.remoteHostOrigin,
        durationMs: remoteResult.elapsedMs,
        ...(!remoteResult.ok ? { errorMessage: remoteResult.message } : {}),
        ...(remoteRowsProcessed !== undefined ? { rowsProcessed: remoteRowsProcessed } : {}),
        ...(safeMutations ? { variableMutations: safeMutations } : {})
      }, { generation: activeRun.localGeneration })
    } catch (error) {
      const cancelled = activeRun.stopping || leafState.cancelled
      const message = error instanceof Error && error.message
        ? error.message
        : `Remote leaf task '${req.executableName}' failed on ${activeRun.remoteHostOrigin}.`
      await this.localProvider.completeHybridLeaf({
        runId: activeRun.runId,
        proxyCallId: req.proxyCallId,
        ok: false,
        cancelled,
        hostOrigin: activeRun.remoteHostOrigin,
        durationMs: Math.max(0, Date.now() - startedMs),
        errorMessage: message
      }, { generation: activeRun.localGeneration }).catch(() => {})
    } finally {
      if (remoteStageId) {
        await this.remoteProvider.abortStage?.(
          remoteStageId,
          remoteStageGeneration !== undefined ? { generation: remoteStageGeneration } : {}
        ).catch(() => {})
      }
      activeRun.activeRemoteLeaves.delete(req.proxyCallId)
      for (const viewerId of leafState.viewerIds) {
        const cur = activeRun.viewerOwner.get(viewerId)
        if (cur?.remoteRunId === remoteRunId) {
          activeRun.viewerOwner.delete(viewerId)
        }
      }
    }
  }
}
