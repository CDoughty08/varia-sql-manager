import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { z } from 'zod'
import { PROTOCOL_VERSION, limits as wire, type CancelReason } from '../../shared/ipc/wire/protocol'
import {
  scriptLangDeadlineFor,
  scriptLangLimits,
  type ScriptLangMethod,
  type ScriptLangMethods,
  type ScriptLangState
} from '../../shared/ssis-lang-host/methods'
import { systemClock, type Clock } from '../backend/connection'
import type { PowerMonitorLike, RestartPolicy } from '../backend/supervisor'
import { ScriptLangConnection, type ScriptLangConnectionDeps, type ScriptLangHello, type ScriptLangLoss } from './connection'
import { ScriptLangError, scriptLangFailureMessage, scriptLangSentences } from './errors'
import type { ScriptLangSpawnSpec } from './spawn-spec'

export interface ScriptLangSupervisorDeps extends ScriptLangConnectionDeps {
  policy?: Partial<RestartPolicy>
  unresponsiveMs?: number
  power?: PowerMonitorLike
  exists?: (path: string) => boolean
}

export interface ScriptLangRequestOptions {
  /** Restrict the request strictly to this generation (generation fence). */
  generation?: number
  onSent?: (id: number, generation: number) => void
}

const healthResultSchema = z.object({
  runtime: z.string().max(256),
  roslynVersion: z.string().max(128),
  activeSessions: z.number().int().min(0),
  maxSessions: z.number().int().min(1),
  analyzersEnabled: z.boolean()
}).strict()

const openSessionResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  fileCount: z.number().int().min(0),
  sharedLibraryCount: z.number().int().min(0),
  referenceCount: z.number().int().min(0),
  referenceNames: z.array(z.string().max(256)).max(256)
}).strict()

const updateDocumentResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  fileCount: z.number().int().min(0)
}).strict()

const diagnosticItemSchema = z.object({
  projectId: z.string().max(128),
  relativePath: z.string().max(scriptLangLimits.maxRelativePathChars),
  id: z.string().max(64),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string().max(4096),
  startLine: z.number().int().min(1),
  startColumn: z.number().int().min(1),
  endLine: z.number().int().min(1),
  endColumn: z.number().int().min(1)
}).strict()

const diagnosticsResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  items: z.array(diagnosticItemSchema).max(scriptLangLimits.maxDiagnostics),
  truncated: z.boolean()
}).strict()

const completionItemSchema = z.object({
  label: z.string().max(512),
  kind: z.string().max(64),
  detail: z.string().max(1024).optional(),
  documentation: z.string().max(2048).optional(),
  insertText: z.string().max(512).optional(),
  sortOrder: z.number().int()
}).strict()

const completeResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  items: z.array(completionItemSchema).max(scriptLangLimits.maxCompletions),
  isIncomplete: z.boolean()
}).strict()

const hoverResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  found: z.boolean(),
  signature: z.string().max(4096).optional(),
  symbolKind: z.string().max(64).optional(),
  containingSymbol: z.string().max(512).optional(),
  documentation: z.string().max(2048).optional(),
  startLine: z.number().int().min(0),
  startColumn: z.number().int().min(0),
  endLine: z.number().int().min(0),
  endColumn: z.number().int().min(0)
}).strict()

const definitionResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  version: z.number().int().min(1),
  found: z.boolean(),
  projectId: z.string().max(128).optional(),
  relativePath: z.string().max(scriptLangLimits.maxRelativePathChars).optional(),
  symbolName: z.string().max(256).optional(),
  startLine: z.number().int().min(0),
  startColumn: z.number().int().min(0),
  endLine: z.number().int().min(0),
  endColumn: z.number().int().min(0)
}).strict()

const closeSessionResultSchema = z.object({
  sessionId: z.string().min(1).max(128),
  closed: z.boolean()
}).strict()

const migrationIssueSchema = z.object({
  relativePath: z.string().max(scriptLangLimits.maxRelativePathChars),
  line: z.number().int().min(1),
  symbol: z.string().max(512),
  message: z.string().max(4096)
}).strict()

const migratedFileSchema = z.object({
  relativePath: z.string().max(scriptLangLimits.maxRelativePathChars),
  originalContent: z.string().max(scriptLangLimits.maxFileChars),
  migratedContent: z.string().max(scriptLangLimits.maxFileChars),
  changed: z.boolean()
}).strict()

const migrateTierBResultSchema = z.object({
  canMigrate: z.boolean(),
  blockers: z.array(migrationIssueSchema).max(scriptLangLimits.maxDiagnostics),
  warnings: z.array(migrationIssueSchema).max(scriptLangLimits.maxDiagnostics),
  changes: z.array(z.string().max(2048)).max(512),
  files: z.array(migratedFileSchema).max(scriptLangLimits.maxFilesPerSession)
}).strict()

interface Retired {
  readonly generation: number
  readonly reason: string
  readonly loss?: ScriptLangLoss
  readonly uptimeMs: number
  readonly hello?: ScriptLangHello
  readonly connection?: ScriptLangConnection
}

/**
 * Supervises the isolated, lazy-spawned Varia.Ssis.ScriptLangHost (.NET 11 Roslyn) sidecar.
 * Starts in Standby (0 MB idle memory before a C# script is opened), provides crash-isolated recovery
 * with a crash-loop circuit breaker, strict generation fencing, and unconditional teardown on quit/reset.
 */
export class ScriptLangSupervisor {
  private readonly spec: ScriptLangSpawnSpec
  private readonly deps: ScriptLangSupervisorDeps
  private readonly clock: Clock
  private readonly policy: RestartPolicy
  private readonly unresponsiveMs: number
  private readonly tickMs: number
  private readonly yieldTurn: (callback: () => void) => void
  private readonly fileExists: (path: string) => boolean
  private readonly listeners = new Set<(state: ScriptLangState) => void>()
  private readonly retiring = new Set<Promise<void>>()

  private connection: ScriptLangConnection | undefined
  private generation = 0
  private snapshot: ScriptLangState = { status: 'standby' }
  private closing = false
  private stopping: Promise<void> | undefined
  private losses: number[] = []
  private readySince: number | undefined
  private retired: Retired | undefined
  private watchdogTimer: unknown
  private expectedTick = 0
  private windowStart = 0
  private suspended = false

  constructor(spec: ScriptLangSpawnSpec, deps: ScriptLangSupervisorDeps = {}) {
    this.spec = spec
    this.deps = deps
    this.clock = deps.clock ?? systemClock
    this.policy = { ...wire.restart, ...deps.policy }
    this.unresponsiveMs = deps.unresponsiveMs ?? wire.timers.unresponsiveMs
    this.tickMs = Math.max(25, Math.min(1000, Math.floor(this.unresponsiveMs / 4)))
    this.yieldTurn = deps.yieldTurn ?? (callback => { setImmediate(callback) })
    this.fileExists = deps.exists ?? existsSync
    deps.power?.on('suspend', () => { this.suspended = true })
    deps.power?.on('resume', () => { this.suspended = false; this.windowStart = this.clock.now() })
  }

  get state(): ScriptLangState { return this.snapshot }
  get current(): ScriptLangConnection | undefined { return this.connection }
  get currentGeneration(): number { return this.generation }
  get readyGeneration(): number | undefined { return this.connection?.isReady ? this.connection.generation : undefined }
  get stderr(): readonly string[] { return this.connection?.stderr ?? this.retired?.connection?.stderr ?? [] }

  onState(listener: (state: ScriptLangState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async request<M extends ScriptLangMethod>(
    method: M,
    params: ScriptLangMethods[M]['params'],
    options: ScriptLangRequestOptions = {}
  ): Promise<ScriptLangMethods[M]['result']> {
    if (this.closing) throw new ScriptLangError('HOST_UNAVAILABLE', scriptLangSentences.closing)

    if (options.generation !== undefined) {
      if (!this.connection || this.connection.lost || this.connection.generation !== options.generation) {
        throw new ScriptLangError('HOST_LOST', scriptLangSentences.staleGeneration)
      }
    }

    if (this.snapshot.status === 'failed') {
      throw this.unavailable()
    }

    const connection = this.ensureLaunched()
    const sent = connection.send(method, params, scriptLangDeadlineFor(method))
    if (sent.id) options.onSent?.(sent.id, connection.generation)
    const raw = await sent.done
    return this.validateResult(method, raw) as ScriptLangMethods[M]['result']
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    if (this.connection?.generation === generation) this.connection.cancel(id, reason)
  }

  /** Clears crash-loop breaker state and returns to Standby (0 MB) so the next request spawns cleanly. */
  async restart(): Promise<void> {
    if (this.closing) return
    this.losses = []
    const genBefore = this.generation
    await this.retireActive('manual')
    if (!this.closing && !this.connection && this.generation === genBefore) this.setState({ status: 'standby' })
  }

  /** Tears down any running language host on renderer reload/crash and returns to Standby (0 MB). */
  async reset(): Promise<void> {
    if (this.closing) return
    const genBefore = this.generation
    await this.retireActive('reload')
    if (!this.closing && !this.connection && this.generation === genBefore && this.snapshot.status !== 'failed') {
      this.setState({ status: 'standby' })
    }
  }

  /** Permanently stops Varia.Ssis.ScriptLangHost (idempotent; safe when Standby/never spawned). */
  stop(): Promise<void> {
    return this.stopping ??= this.stopNow()
  }

  private async stopNow(): Promise<void> {
    this.closing = true
    const previous = this.connection
    this.connection = undefined
    this.stopWatchdog()
    if (this.snapshot.status !== 'stopped') this.setState({ status: 'stopped' })
    const error = new ScriptLangError('HOST_UNAVAILABLE', scriptLangSentences.closing)
    await Promise.all([previous?.close(undefined, error), ...this.retiring])
  }

  private async retireActive(reason: string): Promise<void> {
    const previous = this.connection
    if (!previous) return
    this.connection = undefined
    this.stopWatchdog()
    this.remember(previous, reason, undefined)
    const closed = previous.close()
    this.retiring.add(closed)
    try { await closed } finally { this.retiring.delete(closed) }
  }

  private ensureLaunched(): ScriptLangConnection {
    if (this.connection && !this.connection.lost) return this.connection
    const generation = ++this.generation
    const requires = this.spec.requires
    if (requires !== undefined && !this.fileExists(requires)) {
      const loss: ScriptLangLoss = { reason: 'spawn', detail: `ENOENT (${basename(requires)})` }
      this.retired = { generation, reason: loss.reason, loss, uptimeMs: 0 }
      this.fail('spawn', scriptLangFailureMessage(loss, this.spec.packaged)!)
      throw this.unavailable()
    }
    const connection = new ScriptLangConnection(this.spec, generation, this.deps)
    this.connection = connection
    this.readySince = undefined
    this.setState({ status: 'starting', generation })
    connection.ready.then(() => {
      if (this.connection !== connection || connection.lost) return
      this.readySince = this.clock.now()
      this.setState(this.readyState(connection))
      this.startWatchdog()
    }, () => {})
    connection.onLoss(loss => this.onLoss(connection, loss))
    return connection
  }

  private onLoss(connection: ScriptLangConnection, loss: ScriptLangLoss): void {
    if (this.connection !== connection) return
    this.connection = undefined
    this.stopWatchdog()
    const failure = scriptLangFailureMessage(loss, this.spec.packaged)
    if (failure) {
      this.remember(connection, loss.reason, loss)
      return this.fail(loss.reason === 'spawn' ? 'spawn' : 'incompatible', failure)
    }
    const now = this.clock.now()
    if (this.readySince !== undefined && now - this.readySince >= this.policy.resetAfterMs) this.losses = []
    this.remember(connection, loss.reason, loss)
    this.losses = [...this.losses.filter(at => now - at < this.policy.breakerWindowMs), now]
    if (this.losses.length >= this.policy.breakerLosses) {
      return this.fail('crashLoop', scriptLangSentences.crashLoop)
    }
    this.setState({ status: 'standby' })
  }

  private remember(connection: ScriptLangConnection, reason: string, loss: ScriptLangLoss | undefined): void {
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

  private unavailable(): ScriptLangError {
    if (this.closing) return new ScriptLangError('HOST_UNAVAILABLE', scriptLangSentences.closing)
    const state = this.snapshot
    return new ScriptLangError('HOST_UNAVAILABLE', state.status === 'failed' ? state.message : scriptLangSentences.unavailable)
  }

  private readyState(connection: ScriptLangConnection): ScriptLangState {
    const hello = connection.info!
    return {
      status: 'ready',
      generation: connection.generation,
      pid: hello.pid,
      runtime: hello.runtime,
      platform: hello.platform
    }
  }

  private validateResult(method: ScriptLangMethod, value: unknown): unknown {
    const schema = method === 'scriptLang.health' ? healthResultSchema
      : method === 'scriptLang.openSession' ? openSessionResultSchema
        : method === 'scriptLang.updateDocument' ? updateDocumentResultSchema
          : method === 'scriptLang.diagnostics' ? diagnosticsResultSchema
            : method === 'scriptLang.complete' ? completeResultSchema
              : method === 'scriptLang.hover' ? hoverResultSchema
                : method === 'scriptLang.definition' ? definitionResultSchema
                  : method === 'scriptLang.migrateTierB' ? migrateTierBResultSchema
                    : closeSessionResultSchema
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new ScriptLangError('BACKEND_ERROR', scriptLangSentences.invalid)
    return parsed.data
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
      `OS: ${retired?.hello?.platform ?? `${process.platform} ${process.arch}`}`,
      'Script language host diagnostics (stderr):',
      ...(retired?.connection?.stderr.length ? retired.connection.stderr.map(line => '  ' + line) : ['  none'])
    ].join('\n')
  }

  private setState(state: ScriptLangState): void {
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
