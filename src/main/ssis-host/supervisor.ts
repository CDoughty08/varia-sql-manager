import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { z } from 'zod'
import { PROTOCOL_VERSION, limits as wire, type CancelReason } from '../../shared/ipc/wire/protocol'
import {
  ssisExtensionCodeLanguages,
  ssisExtensionPropertyEditorKinds,
  ssisHostDeadlineFor,
  ssisHostDpapiLimits,
  ssisHostHybridLimits,
  ssisHostStageLimits,
  ssisHostTargetBands,
  type SsisHostMethod,
  type SsisHostMethods,
  type SsisHostProbeResult,
  type SsisHostState,
  type SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import { boundedRecord } from '../../shared/zod-bounds'
import { ssisExtensionIconDataUrlSchema } from '../../shared/ssis-studio/extensions'
import { ssisDiagnosticSurfaces } from '../../shared/ssis-studio/diagnostics'
import { ssisExecutionLimits, ssisExecutionSpanSchema, ssisNodePerfStatSchema } from '../../shared/ssis-studio/execution'
import { systemClock, type Clock } from '../backend/connection'
import type { PowerMonitorLike, RestartPolicy } from '../backend/supervisor'
import { SsisHostConnection, type SsisHostConnectionDeps, type SsisHostHello, type SsisHostLoss } from './connection'
import { SsisHostError, ssisHostFailureMessage, ssisHostSentences } from './errors'
import type { SsisHostSpawnSpec } from './spawn-spec'

export interface SsisHostSupervisorDeps extends SsisHostConnectionDeps {
  platform?: NodeJS.Platform
  /** True for cross-platform sidecars (`Varia.Ssis.Runner --rpc`) that run on Windows, macOS, and Linux. */
  crossPlatform?: boolean
  policy?: Partial<RestartPolicy>
  unresponsiveMs?: number
  power?: PowerMonitorLike
  /** Optional hook to check existence of `spec.requires` (injectable for tests). */
  exists?: (path: string) => boolean
  /** Called on host RPC errors so main diagnostics can record sanitized method and error code. */
  onHostError?: (event: { readonly method: SsisHostMethod; readonly code: string }) => void
}

export interface SsisHostRequestOptions {
  /** Restrict the request strictly to this generation (generation fence). */
  generation?: number
  /** Target SQL Server ManagedDTS band (15.0/16.0/17.0); switching bands retires the prior generation cleanly. */
  targetBand?: SsisHostTargetBand
  onEvent?: (event: unknown, bytes: number) => boolean | void
  onSent?: (id: number, generation: number) => void
}

export interface SsisHostProbeOptions {
  /** Run and Validate accept another installed runtime when the project version is missing. */
  readonly allowInstalledFallback?: boolean
}

const bandProbeSchema = z.object({
  band: z.enum(ssisHostTargetBands),
  sqlVersion: z.enum(['2019', '2022', '2025']),
  installed: z.boolean(),
  assemblyVersion: z.string().max(64).optional(),
  location: z.string().max(1024).optional()
}).strict()

const probeResultSchema = z.object({
  supported: z.literal(true),
  arch: z.enum(['x64', 'x86', 'arm64']),
  runtime: z.string().max(256),
  dpapiAvailable: z.boolean(),
  staReady: z.boolean(),
  bands: z.array(bandProbeSchema).max(16)
}).strict()

const stageBeginResultSchema = z.object({
  stageId: z.string().min(1).max(64),
  maxChunkBytes: z.number().int().min(1),
  maxTotalBytes: z.number().int().min(1)
}).strict()

const stageChunkResultSchema = z.object({
  stageId: z.string().min(1).max(64),
  index: z.number().int().min(0),
  receivedChunks: z.number().int().min(1),
  receivedBytes: z.number().int().min(1)
}).strict()

const stageCommitResultSchema = z.object({
  stageId: z.string().min(1).max(64),
  committed: z.literal(true),
  bytes: z.number().int().min(1),
  sha256: z.string().length(64)
}).strict()

const stageAbortResultSchema = z.object({
  stageId: z.string().min(1).max(64),
  aborted: z.boolean()
}).strict()

const maxBase64Chars = (maxBytes: number): number => Math.ceil(maxBytes / 3) * 4 + 4

const dpapiProtectResultSchema = z.object({
  protectedBase64: z.string().min(1).max(maxBase64Chars(ssisHostDpapiLimits.maxCiphertextBytes))
}).strict()

const dpapiUnprotectResultSchema = z.object({
  dataBase64: z.string().min(1).max(maxBase64Chars(ssisHostDpapiLimits.maxPlaintextBytes))
}).strict()

const connectionTestResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'unsupported']),
  elapsedMs: z.number().int().min(0),
  message: z.string().max(2048),
  details: z.string().max(2048).optional(),
  code: z.string().max(64).optional()
}).strict()

const winFormsOpenResultSchema = z.object({
  changed: z.boolean(),
  cancelled: z.boolean(),
  dialogResult: z.string().min(1).max(64),
  wasForegroundAtClose: z.boolean().optional(),
  updatedXml: z.string().max(16 * 1024 * 1024).optional(),
  warnings: z.array(z.string().max(2048)).max(128).optional(),
  errors: z.array(z.string().max(2048)).max(128).optional()
}).strict()

const winFormsBringToFrontResultSchema = z.object({
  focused: z.boolean(),
  active: z.boolean(),
  hasWindow: z.boolean()
}).strict()

export const winFormsInputResultSchema = z.object({
  accepted: z.boolean(),
  active: z.boolean(),
  screenX: z.number().int().optional(),
  screenY: z.number().int().optional()
}).strict()

export const winFormsClipboardResultSchema = z.object({
  ok: z.boolean(),
  active: z.boolean(),
  action: z.enum(['get', 'set']),
  text: z.string().max(256 * 1024).optional(),
  truncated: z.boolean().optional()
}).strict()

export const winFormsResizeResultSchema = z.object({
  resized: z.boolean(),
  active: z.boolean(),
  width: z.number().int().min(1).max(3840),
  height: z.number().int().min(1).max(2160)
}).strict()

const refreshedHostColumnSchema = z.object({
  name: z.string().min(1).max(260),
  lineageId: z.string().max(4096).optional(),
  dataType: z.string().max(64).optional(),
  length: z.number().int().min(0).max(1_000_000).optional(),
  precision: z.number().int().min(0).max(128).optional(),
  scale: z.number().int().min(0).max(128).optional(),
  codePage: z.number().int().min(0).max(1_000_000).optional()
}).strict()

const metadataRefreshResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'unsupported']),
  elapsedMs: z.number().int().min(0),
  message: z.string().max(2048),
  componentId: z.string().max(4096).optional(),
  componentName: z.string().max(260).optional(),
  columns: z.array(refreshedHostColumnSchema).max(4096),
  code: z.string().max(64).optional()
}).strict()

const variableMutationValueSchema = z.object({
  dataType: z.string().min(1).max(ssisHostHybridLimits.maxOverrideDataTypeChars),
  value: z.union([
    z.string().max(ssisHostHybridLimits.maxOverrideValueChars),
    z.number().finite(),
    z.boolean()
  ]).nullable().optional()
}).strict()

export const execRunResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'cancelled', 'unsupported']),
  elapsedMs: z.number().int().min(0),
  ssisHostPid: z.number().int().min(1),
  scriptProxyPid: z.number().int().min(1).optional(),
  errorCount: z.number().int().min(0),
  warningCount: z.number().int().min(0),
  droppedEvents: z.number().int().min(0),
  skippedExecutableIds: z.array(z.string().max(4096)).max(4096),
  message: z.string().max(4096),
  code: z.string().max(64).optional(),
  spans: z.array(ssisExecutionSpanSchema).max(ssisExecutionLimits.maxSpans).optional(),
  nodeStats: z.array(ssisNodePerfStatSchema).max(ssisExecutionLimits.maxNodeStats).optional(),
  spansTruncated: z.boolean().optional(),
  totalSpanCount: z.number().int().min(0).optional(),
  variableMutations: boundedRecord(z.record(z.string().min(1).max(ssisHostHybridLimits.maxOverrideNameChars), variableMutationValueSchema), ssisHostHybridLimits.maxReturnedVariableMutations, `variableMutations cannot exceed ${ssisHostHybridLimits.maxReturnedVariableMutations} entries.`).optional()
}).strict()

const execResumeResultSchema = z.object({
  runId: z.string().min(1).max(64),
  resumed: z.boolean(),
  found: z.boolean()
}).strict()

const execStopResultSchema = z.object({
  runId: z.string().min(1).max(64),
  stopped: z.boolean(),
  found: z.boolean()
}).strict()

const execViewerControlResultSchema = z.object({
  runId: z.string().min(1).max(64),
  viewerId: z.string().min(1).max(64),
  action: z.enum(['pause', 'resume', 'stepBuffer', 'detach']),
  applied: z.boolean(),
  found: z.boolean(),
  state: z.string().min(1).max(32)
}).strict()

const validationDiagnosticSchema = z.object({
  code: z.string().min(1).max(64),
  severity: z.enum(['error', 'warning', 'info']),
  source: z.literal('validate'),
  message: z.string().max(4096),
  nodeId: z.string().max(4096).optional(),
  refId: z.string().max(4096).optional(),
  objectName: z.string().max(260).optional(),
  surface: z.enum(ssisDiagnosticSurfaces).optional(),
  parentTaskId: z.string().max(4096).optional(),
  subComponent: z.string().max(260).optional(),
  errorCode: z.number().int().optional()
}).strict()

const execValidateResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'cancelled', 'unsupported']),
  mode: z.enum(['package', 'project']),
  elapsedMs: z.number().int().min(0),
  errorCount: z.number().int().min(0),
  warningCount: z.number().int().min(0),
  infoCount: z.number().int().min(0),
  truncated: z.boolean(),
  diagnostics: z.array(validationDiagnosticSchema).max(2000),
  message: z.string().max(4096),
  code: z.string().max(64).optional()
}).strict()

const extensionTaskInfoSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(260),
  creationName: z.string().min(1).max(512),
  description: z.string().max(1024).optional(),
  uiTypeName: z.string().max(512).optional(),
  taskContact: z.string().max(1024).optional(),
  isThirdParty: z.boolean(),
  vendor: z.string().max(128).optional(),
  iconDataUrl: ssisExtensionIconDataUrlSchema.optional()
}).strict()

const extensionComponentInfoSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(260),
  creationName: z.string().min(1).max(512),
  role: z.enum(['source', 'transform', 'destination']),
  description: z.string().max(1024).optional(),
  uiTypeName: z.string().max(512).optional(),
  isThirdParty: z.boolean(),
  vendor: z.string().max(128).optional(),
  iconDataUrl: ssisExtensionIconDataUrlSchema.optional()
}).strict()

const extensionConnectionInfoSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(260),
  creationName: z.string().min(1).max(512),
  connectionType: z.string().max(260).optional(),
  description: z.string().max(1024).optional(),
  uiTypeName: z.string().max(512).optional(),
  isThirdParty: z.boolean(),
  vendor: z.string().max(128).optional(),
  iconDataUrl: ssisExtensionIconDataUrlSchema.optional()
}).strict()

const extensionsListResultSchema = z.object({
  supported: z.literal(true),
  installed: z.boolean(),
  band: z.enum(ssisHostTargetBands).optional(),
  sqlVersion: z.enum(['2019', '2022', '2025']).optional(),
  tasks: z.array(extensionTaskInfoSchema).max(500),
  components: z.array(extensionComponentInfoSchema).max(500),
  connections: z.array(extensionConnectionInfoSchema).max(500),
  truncated: z.boolean(),
  message: z.string().max(1024).optional()
}).strict()

const extensionPropertyLayoutHintSchema = z.object({
  tab: z.string().max(128).optional(),
  section: z.string().max(128).optional(),
  order: z.number().int().min(0).max(10_000).optional(),
  rowSpan: z.number().int().min(1).max(32).optional(),
  controlHint: z.string().max(128).optional()
}).strict()

const extensionPropertyDescriptorSchema = z.object({
  name: z.string().min(1).max(260),
  displayName: z.string().min(1).max(260),
  category: z.string().min(1).max(128),
  description: z.string().max(2048).optional(),
  clrType: z.string().min(1).max(256),
  editorKind: z.enum(ssisExtensionPropertyEditorKinds),
  codeLanguage: z.enum(ssisExtensionCodeLanguages).optional(),
  value: z.union([z.string().max(1_000_000), z.number(), z.boolean()]).optional(),
  readOnly: z.boolean(),
  isSensitive: z.boolean(),
  hasSecretValue: z.boolean().optional(),
  isCustomProperty: z.boolean().optional(),
  expressionSupported: z.boolean().optional(),
  standardValues: z.array(z.string().max(512)).max(256).optional(),
  standardValuesExclusive: z.boolean().optional(),
  multiline: z.boolean().optional(),
  layoutHint: extensionPropertyLayoutHintSchema.optional()
}).strict()

export const extensionsInspectResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'unsupported']),
  targetKind: z.enum(['task', 'component']),
  targetName: z.string().max(260),
  creationName: z.string().max(512).optional(),
  typeName: z.string().max(512).optional(),
  uiTypeName: z.string().max(512).optional(),
  usesAceCodeEditor: z.boolean().optional(),
  reflectionMode: z.enum(['managedDts', 'xmlFallback']),
  categories: z.array(z.string().min(1).max(128)).max(128),
  properties: z.array(extensionPropertyDescriptorSchema).max(512),
  warnings: z.array(z.string().max(2048)).max(128).optional(),
  message: z.string().max(4096).optional(),
  code: z.string().max(64).optional()
}).strict()

const extensionApplyDiagnosticSchema = z.object({
  code: z.string().min(1).max(64),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string().max(4096),
  propertyName: z.string().max(260).optional()
}).strict()

export const extensionsApplyResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'failed', 'unsupported']),
  changed: z.boolean(),
  changedCount: z.number().int().min(0).max(512),
  updatedXml: z.string().max(16 * 1024 * 1024).optional(),
  validationOk: z.boolean(),
  diagnostics: z.array(extensionApplyDiagnosticSchema).max(512),
  message: z.string().max(4096),
  code: z.string().max(64).optional()
}).strict()

export function validateSsisHostResult<M extends SsisHostMethod>(method: M, value: unknown): SsisHostMethods[M]['result'] {
  const schema = method === 'ssisHost.probe' ? probeResultSchema
    : method === 'ssisHost.stage.begin' ? stageBeginResultSchema
      : method === 'ssisHost.stage.chunk' ? stageChunkResultSchema
        : method === 'ssisHost.stage.commit' ? stageCommitResultSchema
          : method === 'ssisHost.stage.abort' ? stageAbortResultSchema
            : method === 'ssisHost.dpapi.protect' ? dpapiProtectResultSchema
              : method === 'ssisHost.dpapi.unprotect' ? dpapiUnprotectResultSchema
                : method === 'ssisHost.connection.test' ? connectionTestResultSchema
                  : method === 'ssisHost.winforms.open' ? winFormsOpenResultSchema
                    : method === 'ssisHost.winforms.bringToFront' ? winFormsBringToFrontResultSchema
                      : method === 'ssisHost.winforms.input' ? winFormsInputResultSchema
                        : method === 'ssisHost.winforms.clipboard' ? winFormsClipboardResultSchema
                          : method === 'ssisHost.winforms.resize' ? winFormsResizeResultSchema
                            : method === 'ssisHost.metadata.refresh' ? metadataRefreshResultSchema
                        : method === 'ssisHost.exec.run' ? execRunResultSchema
                          : method === 'ssisHost.exec.resume' ? execResumeResultSchema
                            : method === 'ssisHost.exec.validate' ? execValidateResultSchema
                              : method === 'ssisHost.extensions.list' ? extensionsListResultSchema
                                : method === 'ssisHost.extensions.inspect' ? extensionsInspectResultSchema
                                  : method === 'ssisHost.extensions.applyAndValidate' ? extensionsApplyResultSchema
                                    : method === 'ssisHost.exec.viewerControl' ? execViewerControlResultSchema
                                      : execStopResultSchema
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new SsisHostError('BACKEND_ERROR', ssisHostSentences.invalid)
  return parsed.data as SsisHostMethods[M]['result']
}

interface Retired {
  readonly generation: number
  readonly reason: string
  readonly loss?: SsisHostLoss
  readonly uptimeMs: number
  readonly hello?: SsisHostHello
  readonly connection?: SsisHostConnection
}

/**
 * Supervises the isolated Windows-only Varia.SsisHost.exe (.NET Framework 4.8 x64) sidecar.
 * Starts in Standby (0 MB) and spawns lazily on demand; degrades cleanly on non-Windows to
 * `{ supported: false, reason: 'windows-only' }`; enforces strict generation fencing and crash-isolated recovery.
 */
export class SsisHostSupervisor {
  private readonly spec: SsisHostSpawnSpec | undefined
  private readonly deps: SsisHostSupervisorDeps
  private readonly platform: NodeJS.Platform
  private readonly crossPlatform: boolean
  private readonly clock: Clock
  private readonly policy: RestartPolicy
  private readonly unresponsiveMs: number
  private readonly tickMs: number
  private readonly yieldTurn: (callback: () => void) => void
  private readonly fileExists: (path: string) => boolean
  private readonly listeners = new Set<(state: SsisHostState) => void>()
  private readonly retiring = new Set<Promise<void>>()
  private readonly isolatedRuns = new Set<SsisHostSupervisor>()
  private runOwner?: SsisHostSupervisor

  private connection: SsisHostConnection | undefined
  private activeBand: SsisHostTargetBand | undefined
  private generation = 0
  private snapshot: SsisHostState
  private closing = false
  private stopping: Promise<void> | undefined
  private losses: number[] = []
  private readySince: number | undefined
  private retired: Retired | undefined
  private watchdogTimer: unknown
  private expectedTick = 0
  private windowStart = 0
  private suspended = false
  private probeCache: { readonly generation: number; readonly promise: Promise<SsisHostProbeResult> } | undefined

  constructor(spec: SsisHostSpawnSpec | undefined, deps: SsisHostSupervisorDeps = {}) {
    this.spec = spec
    this.deps = deps
    this.platform = deps.platform ?? process.platform
    this.crossPlatform = deps.crossPlatform === true
    this.clock = deps.clock ?? systemClock
    this.policy = { ...wire.restart, ...deps.policy }
    this.unresponsiveMs = deps.unresponsiveMs ?? wire.timers.unresponsiveMs
    this.tickMs = Math.max(25, Math.min(1000, Math.floor(this.unresponsiveMs / 4)))
    this.yieldTurn = deps.yieldTurn ?? (callback => { setImmediate(callback) })
    this.fileExists = deps.exists ?? existsSync
    this.snapshot = this.supported ? { status: 'standby' } : { status: 'unsupported', reason: 'windows-only' }
    deps.power?.on('suspend', () => this.setSuspended(true))
    deps.power?.on('resume', () => this.setSuspended(false))
  }

  private setSuspended(suspended: boolean): void {
    this.suspended = suspended
    if (!suspended) this.windowStart = this.clock.now()
    for (const run of this.isolatedRuns) run.setSuspended(suspended)
  }

  /**
   * ManagedDTS caches VSTA assemblies by project name for the lifetime of its process.
   * A script can also mutate process-wide settings. Pin one disposable host to the run
   * without restarting an editor or another run on the shared Windows host.
   */
  createIsolatedExecutionHost(): SsisHostSupervisor | undefined {
    if (this.closing || this.crossPlatform || !this.supported || this.runOwner) return undefined
    // Forward power events instead of registering permanent Electron listeners per run.
    const run = new SsisHostSupervisor(this.spec, { ...this.deps, power: undefined })
    run.runOwner = this
    run.suspended = this.suspended
    this.isolatedRuns.add(run)
    return run
  }

  get supported(): boolean { return (this.crossPlatform || this.platform === 'win32') && this.spec !== undefined }
  get state(): SsisHostState { return this.snapshot }
  get current(): SsisHostConnection | undefined { return this.connection }
  get currentGeneration(): number { return this.generation }
  get readyGeneration(): number | undefined { return this.connection?.isReady ? this.connection.generation : undefined }
  get pid(): number | undefined { return this.connection && !this.connection.lost ? this.connection.info?.pid : undefined }
  get spawnCommand(): string | undefined { return this.spec?.command }
  get targetBand(): SsisHostTargetBand | undefined { return this.activeBand }
  get hasActiveExecution(): boolean { return this.connection ? !this.connection.lost && this.connection.hasActiveExecution() : false }
  get hasActiveBandOperation(): boolean { return this.connection ? !this.connection.lost && this.connection.hasActiveBandOperation() : false }
  get stderr(): readonly string[] { return this.connection?.stderr ?? this.retired?.connection?.stderr ?? [] }

  onState(listener: (state: SsisHostState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Probes toolchain readiness, caching per live host generation. On non-Windows returns `{ supported: false, reason: 'windows-only' }` without spawning. */
  async probe(targetBand?: SsisHostTargetBand, options?: SsisHostProbeOptions): Promise<SsisHostProbeResult> {
    if (!this.supported) return { supported: false, reason: 'windows-only' }
    const activeConn = this.connection
    if (options?.allowInstalledFallback && !this.crossPlatform && activeConn && !activeConn.lost
      && targetBand !== undefined && this.activeBand !== targetBand) {
      // A probe reports all installed bands. Ask the live host before retiring it for a project
      // that may run on this very generation. A real switch still goes through the busy guard.
      const current = await this.probe()
      if (activeConn !== this.connection || activeConn.lost) throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
      if (!current.supported) return current
      const installed = current.bands.filter(b => b.installed)
      if (!installed.some(b => b.band === targetBand)) targetBand = installed.at(-1)?.band
      if (targetBand === undefined || targetBand === this.activeBand) return current
    }
    if (
      activeConn
      && !activeConn.lost
      && this.probeCache
      && this.probeCache.generation === activeConn.generation
      && (targetBand === undefined || this.crossPlatform || this.activeBand === targetBand)
    ) {
      return this.probeCache.promise
    }
    let sentGeneration: number | undefined
    let cachedEntry: { readonly generation: number; readonly promise: Promise<SsisHostProbeResult> } | undefined
    let settled = false
    let finalPromise: Promise<SsisHostProbeResult> | undefined
    const cacheForGeneration = (gen: number, targetPromise: Promise<SsisHostProbeResult>): void => {
      if (settled || this.connection?.generation !== gen || this.connection.lost) return
      cachedEntry = { generation: gen, promise: targetPromise }
      this.probeCache = cachedEntry
    }
    const rawPromise = this.request('ssisHost.probe', {}, {
      targetBand,
      onSent: (_id, gen) => {
        sentGeneration = gen
        if (finalPromise) cacheForGeneration(gen, finalPromise)
      }
    })
    finalPromise = rawPromise.catch(error => {
      settled = true
      if (cachedEntry && this.probeCache === cachedEntry) this.probeCache = undefined
      throw error
    })
    if (sentGeneration !== undefined) cacheForGeneration(sentGeneration, finalPromise)
    return finalPromise
  }

  /** Transfers a sensitive in-memory package/project snapshot over bounded ≤ 2 MiB sensitive chunks (256 MiB total cap). */
  async stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    if (bytes.byteLength < 1 || bytes.byteLength > ssisHostStageLimits.maxTotalBytes) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }
    const chunkSize = Math.min(ssisHostStageLimits.maxChunkBytes, Math.max(1, Math.floor(options.chunkBytes ?? ssisHostStageLimits.maxChunkBytes)))
    const expectedChunks = Math.ceil(bytes.byteLength / chunkSize)
    if (expectedChunks > ssisHostStageLimits.maxChunks) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }

    let boundGeneration = 0
    const begun = await this.request('ssisHost.stage.begin', {
      kind: options.kind,
      totalBytes: bytes.byteLength,
      expectedChunks,
      ...(options.targetBand ? { targetBand: options.targetBand } : {})
    }, {
      targetBand: options.targetBand,
      onSent: (_id, gen) => { boundGeneration = gen }
    })

    const sha256 = createHash('sha256').update(bytes).digest('hex')
    try {
      for (let index = 0; index < expectedChunks; index++) {
        const start = index * chunkSize
        const end = Math.min(bytes.byteLength, start + chunkSize)
        const slice = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start)
        const dataBase64 = slice.toString('base64')
        await this.request('ssisHost.stage.chunk', {
          stageId: begun.stageId,
          index,
          dataBase64
        }, { generation: boundGeneration })
      }
      const committed = await this.request('ssisHost.stage.commit', {
        stageId: begun.stageId,
        sha256
      }, { generation: boundGeneration })
      if (committed.bytes !== bytes.byteLength || committed.sha256.toLowerCase() !== sha256) {
        throw new SsisHostError('BACKEND_ERROR', ssisHostSentences.invalid)
      }
      return { stageId: committed.stageId, generation: boundGeneration, bytes: committed.bytes, sha256: committed.sha256 }
    } catch (error) {
      // Best-effort abort so partial sensitive buffers are zeroed immediately if the generation is still alive.
      if (this.connection?.generation === boundGeneration && !this.connection.lost) {
        await this.request('ssisHost.stage.abort', { stageId: begun.stageId }, { generation: boundGeneration }).catch(() => {})
      }
      throw error
    }
  }

  /** Aborts a staged payload by ID on the given host generation so sensitive buffers are zeroed immediately. */
  async abortStage(stageId: string, options: SsisHostRequestOptions = {}): Promise<void> {
    if (!this.supported) return
    await this.request('ssisHost.stage.abort', { stageId }, options).catch(() => {})
  }

  /** Protects sensitive bytes with Windows DPAPI CurrentUser (UserKey) scope. */
  async dpapiProtect(data: Uint8Array, entropy?: Uint8Array): Promise<string> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    if (data.byteLength < 1 || data.byteLength > ssisHostDpapiLimits.maxPlaintextBytes) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }
    if (entropy && entropy.byteLength > ssisHostDpapiLimits.maxEntropyBytes) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }
    const result = await this.request('ssisHost.dpapi.protect', {
      dataBase64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
      ...(entropy && entropy.byteLength > 0 ? { entropyBase64: Buffer.from(entropy.buffer, entropy.byteOffset, entropy.byteLength).toString('base64') } : {})
    })
    return result.protectedBase64
  }

  /** Unprotects Windows DPAPI CurrentUser ciphertext and returns raw bytes (caller should zero when done). */
  async dpapiUnprotect(protectedBase64: string, entropy?: Uint8Array): Promise<Uint8Array> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    if (!protectedBase64) throw new SsisHostError('INVALID_PARAMS', 'Protected data is required.')
    if (protectedBase64.length > maxBase64Chars(ssisHostDpapiLimits.maxCiphertextBytes)) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }
    if (entropy && entropy.byteLength > ssisHostDpapiLimits.maxEntropyBytes) {
      throw new SsisHostError('TOO_LARGE', ssisHostSentences.tooLarge)
    }
    const result = await this.request('ssisHost.dpapi.unprotect', {
      protectedBase64,
      ...(entropy && entropy.byteLength > 0 ? { entropyBase64: Buffer.from(entropy.buffer, entropy.byteOffset, entropy.byteLength).toString('base64') } : {})
    })
    return new Uint8Array(Buffer.from(result.dataBase64, 'base64'))
  }

  /** Tests a non-SQL SSIS connection manager on Windows via Varia.SsisHost (sensitive request frame zeroed on both sides). */
  async testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params']
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.connection.test', params, { targetBand: params.targetBand })
  }

  /** Opens a native Windows WinForms IDtsTaskUI or IDtsComponentUI editor strictly in memory on Varia.SsisHost's STA pump. */
  async openWinForms(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.winforms.open', params, { targetBand: params.targetBand, ...options })
  }

  /** Brings the active native WinForms modal dialog to the foreground on Windows (non-STA, always responsive). */
  async bringWinFormsToFront(
    params: SsisHostMethods['ssisHost.winforms.bringToFront']['params'] = {},
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.bringToFront']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.winforms.bringToFront', params, options)
  }

  /** Forwards remote mouse/keyboard input to an active Tier 2A streamed WinForms session (off-STA, sensitive request). */
  async sendWinFormsInput(
    params: SsisHostMethods['ssisHost.winforms.input']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.input']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.winforms.input', params, options)
  }

  /** Explicit clipboard get/set bridge for an active Tier 2A streamed WinForms session (off-STA, sensitive req & resp). */
  async winFormsClipboard(
    params: SsisHostMethods['ssisHost.winforms.clipboard']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.clipboard']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.winforms.clipboard', params, options)
  }

  /** Synchronizes viewport resize into an active Tier 2A streamed WinForms session (off-STA). */
  async resizeWinForms(
    params: SsisHostMethods['ssisHost.winforms.resize']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.resize']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.winforms.resize', params, options)
  }

  /** Runs an SSIS package, single container, or Ctrl+Click partial subset strictly in memory inside Varia.SsisHost. */
  async runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.exec.run', params, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  /** Releases a Pause-at-Start gate inside Varia.SsisHost for the specified runId. */
  async resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.exec.resume', params, options)
  }

  /** Stops an active or paused local execution inside Varia.SsisHost. */
  async stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.exec.stop', params, options)
  }

  /** Controls an attached live Data Viewer session (pause | resume | stepBuffer | detach). */
  async controlDataViewer(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.exec.viewerControl', params, options)
  }

  /** Runs explicit on-demand Executable.Validate(...) strictly in memory inside Varia.SsisHost without executing tasks. */
  async validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.exec.validate', params, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  /** Reflects custom task or component properties headlessly for the Tier 1 Extension Editor (sensitive wire-zeroed). */
  async inspectExtension(
    params: SsisHostMethods['ssisHost.extensions.inspect']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.extensions.inspect']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.extensions.inspect', params, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  /** Applies Tier 1 Extension Editor property updates and validates headlessly in Varia.SsisHost (sensitive wire-zeroed). */
  async applyExtensionProperties(
    params: SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.extensions.applyAndValidate']['result']> {
    if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
    return this.request('ssisHost.extensions.applyAndValidate', params, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  async request<M extends SsisHostMethod>(
    method: M,
    params: SsisHostMethods[M]['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods[M]['result']> {
    try {
      if (!this.supported) throw new SsisHostError('UNSUPPORTED_PLATFORM', ssisHostSentences.unsupportedPlatform)
      if (this.closing) throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)

      if (options.generation !== undefined) {
        if (!this.connection || this.connection.lost || this.connection.generation !== options.generation) {
          throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
        }
        if (!this.crossPlatform && options.targetBand !== undefined && this.activeBand !== options.targetBand) {
          throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
        }
      }

      if (this.snapshot.status === 'failed') {
        throw this.unavailable()
      }

      // Switching ManagedDTS target band (including undefined -> explicit band) retires the active Windows host cleanly,
      // re-checking lifecycle invariants after each await so concurrent stop()/crash/band switches never orphan a process.
      // Cross-platform Varia.Ssis.Runner handles all target bands in-process without restarting.
      while (!this.crossPlatform && options.targetBand !== undefined && this.connection && !this.connection.lost && this.activeBand !== options.targetBand) {
        if (this.connection.hasActiveBandOperation()) {
          throw new SsisHostError('SSIS_HOST_BAND_BUSY', ssisHostSentences.bandBusy(this.activeBand, options.targetBand))
        }
        await this.retireActive('bandSwitch')
        if (this.closing) throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
        if (this.state.status === 'failed') throw this.unavailable()
        if (options.generation !== undefined) throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
      }

      const connection = this.ensureLaunched(options.targetBand)
      const sent = connection.send(method, params, {
        ...ssisHostDeadlineFor(method),
        onEvent: options.onEvent
      })
      if (sent.id) options.onSent?.(sent.id, connection.generation)
      const raw = await sent.done
      return this.validateResult(method, raw) as SsisHostMethods[M]['result']
    } catch (error) {
      if (error instanceof SsisHostError) {
        this.deps.onHostError?.({ method, code: error.code })
      }
      throw error
    }
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    if (this.connection?.generation === generation) this.connection.cancel(id, reason)
  }

  /** Clears a failed breaker state and returns to Standby (0 MB) so the next request launches a fresh generation. */
  async restart(): Promise<void> {
    if (!this.supported || this.closing) return
    this.losses = []
    const genBefore = this.generation
    await this.retireActive('manual')
    if (!this.closing && !this.connection && this.generation === genBefore) this.setState({ status: 'standby' })
  }

  /** Tears down any running Varia.SsisHost on renderer reload/crash and returns cleanly to Standby (0 MB). */
  async reset(): Promise<void> {
    if (!this.supported || this.closing) return
    const genBefore = this.generation
    await Promise.all([this.retireActive('reload'), ...Array.from(this.isolatedRuns, run => run.stop())])
    if (!this.closing && !this.connection && this.generation === genBefore && this.snapshot.status !== 'failed') {
      this.setState({ status: 'standby' })
    }
  }

  /** Permanently stops Varia.SsisHost (idempotent; safe to call when Standby/never spawned or on non-Windows). */
  stop(): Promise<void> {
    return this.stopping ??= this.stopNow().finally(() => this.runOwner?.isolatedRuns.delete(this))
  }

  private async stopNow(): Promise<void> {
    this.closing = true
    const previous = this.connection
    this.connection = undefined
    this.activeBand = undefined
    this.probeCache = undefined
    this.stopWatchdog()
    if (this.supported && this.snapshot.status !== 'stopped') this.setState({ status: 'stopped' })
    const error = new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
    await Promise.all([previous?.close(undefined, error), ...this.retiring, ...Array.from(this.isolatedRuns, run => run.stop())])
  }

  private async retireActive(reason: string): Promise<void> {
    const previous = this.connection
    if (!previous) return
    this.connection = undefined
    this.activeBand = undefined
    this.probeCache = undefined
    this.stopWatchdog()
    this.remember(previous, reason, undefined)
    const closed = previous.close()
    this.retiring.add(closed)
    try { await closed } finally { this.retiring.delete(closed) }
  }

  private ensureLaunched(targetBand?: SsisHostTargetBand): SsisHostConnection {
    if (this.connection && !this.connection.lost) return this.connection
    const spec = this.spec!
    const generation = ++this.generation
    const requires = spec.requires
    if (requires !== undefined && !this.fileExists(requires)) {
      const loss: SsisHostLoss = { reason: 'spawn', detail: `ENOENT (${basename(requires)})` }
      this.retired = { generation, reason: loss.reason, loss, uptimeMs: 0 }
      this.fail('spawn', ssisHostFailureMessage(loss, spec.packaged)!)
      throw this.unavailable()
    }
    const env = targetBand
      ? { ...(spec.env ?? process.env), VARIA_SSIS_TARGET_BAND: targetBand }
      : spec.env
    const launchSpec: SsisHostSpawnSpec = env ? { ...spec, env } : spec
    const connection = new SsisHostConnection(launchSpec, generation, this.deps)
    this.connection = connection
    this.activeBand = targetBand
    this.readySince = undefined
    this.setState({ status: 'starting', generation, ...(targetBand ? { targetBand } : {}) })
    connection.ready.then(() => {
      if (this.connection !== connection || connection.lost) return
      this.readySince = this.clock.now()
      this.setState(this.readyState(connection))
      this.startWatchdog()
    }, () => {})
    connection.onLoss(loss => this.onLoss(connection, loss))
    return connection
  }

  private onLoss(connection: SsisHostConnection, loss: SsisHostLoss): void {
    if (this.connection !== connection) return
    this.connection = undefined
    this.activeBand = undefined
    this.probeCache = undefined
    this.stopWatchdog()
    const failure = ssisHostFailureMessage(loss, this.spec?.packaged ?? false)
    if (failure) {
      this.remember(connection, loss.reason, loss)
      return this.fail(loss.reason === 'spawn' ? 'spawn' : 'incompatible', failure)
    }
    const now = this.clock.now()
    if (this.readySince !== undefined && now - this.readySince >= this.policy.resetAfterMs) this.losses = []
    this.remember(connection, loss.reason, loss)
    this.losses = [...this.losses.filter(at => now - at < this.policy.breakerWindowMs), now]
    if (this.losses.length >= this.policy.breakerLosses) {
      return this.fail('crashLoop', ssisHostSentences.crashLoop)
    }
    // Crash-isolated recovery: return to Standby (0 MB) so the next explicit SSIS operation spawns a clean generation.
    this.setState({ status: 'standby' })
  }

  private remember(connection: SsisHostConnection, reason: string, loss: SsisHostLoss | undefined): void {
    const retired: Retired = {
      generation: connection.generation,
      reason,
      loss,
      uptimeMs: this.clock.now() - connection.startedAt,
      hello: connection.info,
      connection
    }
    this.retired = retired
    void connection.closed.then(() => {
      const state = this.snapshot
      if (this.retired !== retired || state.status !== 'failed') return
      const details = this.details(`failed (${state.reason})`)
      if (details !== state.details) this.setState({ ...state, details })
    })
  }

  private fail(reason: 'crashLoop' | 'spawn' | 'incompatible', message: string): void {
    this.setState({ status: 'failed', reason, message, details: this.details(`failed (${reason})`) })
  }

  private unavailable(): SsisHostError {
    if (this.closing) return new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
    const state = this.snapshot
    return new SsisHostError('HOST_UNAVAILABLE', state.status === 'failed' ? state.message : ssisHostSentences.unavailable)
  }

  private readyState(connection: SsisHostConnection): SsisHostState {
    const hello = connection.info!
    return {
      status: 'ready',
      generation: connection.generation,
      pid: hello.pid,
      runtime: hello.runtime,
      platform: hello.platform,
      arch: hello.arch,
      ...(this.activeBand ? { targetBand: this.activeBand } : {})
    }
  }

  private validateResult(method: SsisHostMethod, value: unknown): unknown {
    return validateSsisHostResult(method, value)
  }

  private details(status: string): string {
    const retired = this.retired, now = this.clock.now()
    const loss = retired?.loss
    return [
      `Status: ${status}`,
      `Generation: ${this.generation}`,
      retired ? `Last loss: generation ${retired.generation}, ${retired.reason}${loss ? ` (${loss.detail})` : ''}` : 'Last loss: none',
      `Exit code: ${loss?.exitCode ?? 'none'}; signal: ${loss?.signal ?? 'none'}`,
      `Uptime: ${retired ? (retired.uptimeMs / 1000).toFixed(1) + ' s' : 'unknown'}`,
      `Losses in the last ${Math.round(this.policy.breakerWindowMs / 1000)} s: ${this.losses.filter(at => now - at < this.policy.breakerWindowMs).length}`,
      `Protocol: ${PROTOCOL_VERSION}`,
      `Runtime: ${retired?.hello?.runtime ?? 'unknown'}`,
      `OS: ${retired?.hello?.platform ?? `${this.platform} ${process.arch}`}`,
      'SSIS host diagnostics (stderr):',
      ...(retired?.connection?.stderr.length ? retired.connection.stderr.map(line => '  ' + line) : ['  none'])
    ].join('\n')
  }

  private setState(state: SsisHostState): void {
    this.snapshot = state
    for (const listener of [...this.listeners]) {
      try { listener(state) } catch { /* Isolate listener errors. */ }
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    this.windowStart = this.clock.now()
    this.scheduleTick()
  }

  private stopWatchdog(): void { this.clock.clearTimeout(this.watchdogTimer) }

  private scheduleTick(): void {
    this.expectedTick = this.clock.now() + this.tickMs
    this.watchdogTimer = this.clock.setTimeout(() => this.tick(), this.tickMs)
  }

  private tick(): void {
    const connection = this.connection
    if (!connection?.isReady) return
    const now = this.clock.now()
    if (this.suspended || now - this.expectedTick > 2 * this.tickMs) this.windowStart = now
    this.scheduleTick()
    if (this.suspended) return
    const silentMs = () => Math.min(connection.silentMs, this.clock.now() - this.windowStart)
    if (this.snapshot.status === 'unresponsive') {
      if (connection.silentMs < this.unresponsiveMs) this.setState(this.readyState(connection))
      return
    }
    if (this.snapshot.status !== 'ready' || silentMs() < this.unresponsiveMs) return
    this.yieldTurn(() => {
      if (this.connection !== connection || this.snapshot.status !== 'ready' || this.suspended) return
      const silent = silentMs()
      if (silent >= this.unresponsiveMs) this.setState({ status: 'unresponsive', generation: connection.generation, silentMs: Math.round(silent) })
    })
  }
}
