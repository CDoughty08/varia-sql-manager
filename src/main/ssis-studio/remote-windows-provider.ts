import { createHash } from 'node:crypto'
import type { CancelReason } from '../../shared/ipc/wire/protocol'
import {
  ssisHostDeadlineFor,
  ssisHostStageLimits,
  type SsisHostMethod,
  type SsisHostMethods,
  type SsisHostProbeResult,
  type SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import type { SsisExecutionTargetCapabilities } from '../../shared/ssis-studio/portability.ts'
import {
  remoteTargetIdForHost,
  toExecutionTargetCapabilities,
  type SsisRemoteHostProfileView
} from '../../shared/ssis-studio/remote-hosts.ts'
import { SsisHostConnection } from '../ssis-host/connection'
import { SsisHostError, ssisHostSentences } from '../ssis-host/errors'
import { validateSsisHostResult, type SsisHostRequestOptions } from '../ssis-host/supervisor'
import { Http2ProtocolTransport } from '../ssis-host/transport'
import type { ISsisExecutionProvider } from './execution-router'
import type { RemoteHostRegistry } from './remote-hosts'

/** Minimum Protocol v2 methods required over a remote `Varia.SsisRemoteHost` stream (DPAPI stays local-only). */
export const REMOTE_REQUIRED_METHODS: readonly SsisHostMethod[] = [
  'ssisHost.probe',
  'ssisHost.stage.begin',
  'ssisHost.stage.chunk',
  'ssisHost.stage.commit',
  'ssisHost.stage.abort',
  'ssisHost.exec.run',
  'ssisHost.exec.resume',
  'ssisHost.exec.stop',
  'ssisHost.exec.validate'
]

/**
 * `ISsisExecutionProvider` backed by a paired `Varia.SsisRemoteHost` over TLS 1.3 + mTLS HTTP/2
 * (or hardened OS-`ssh` loopback tunnel + end-to-end mTLS).
 *
 * Stays in 0 MB Standby when idle: opens a session-scoped `/v2/session` HTTP/2 stream on demand
 * wrapped in `Http2ProtocolTransport` + `SsisHostConnection` (zero protocol duplication!).
 */
export class RemoteWindowsExecutionProvider implements ISsisExecutionProvider {
  readonly targetId: string
  readonly kind = 'remoteWindows' as const

  private connection: SsisHostConnection | undefined
  private activeBand: SsisHostTargetBand | undefined
  private activeCleanup: (() => Promise<void>) | undefined
  private generation = 0
  private stopEpoch = 0
  private connecting: Promise<SsisHostConnection> | undefined
  private connectingBand: SsisHostTargetBand | undefined

  constructor(
    private readonly hostId: string,
    private readonly registry: RemoteHostRegistry
  ) {
    this.targetId = remoteTargetIdForHost(hostId)
  }

  get hasActiveExecution(): boolean {
    return this.connection ? !this.connection.lost && this.connection.hasActiveExecution() : false
  }

  get hasActiveBandOperation(): boolean {
    return this.connection ? !this.connection.lost && this.connection.hasActiveBandOperation() : false
  }

  private get profile(): SsisRemoteHostProfileView | undefined {
    return this.registry.getProfileView(this.hostId)
  }

  get supported(): boolean {
    const p = this.profile
    return Boolean(p && p.status !== 'revoked')
  }

  get unavailableReason(): string | undefined {
    const p = this.profile
    if (!p) return 'Paired remote execution host is no longer registered.'
    if (p.status === 'revoked') return 'Client certificate was revoked on the remote host. Re-pair this host in SSIS Studio › Remote Execution Hosts.'
    return undefined
  }

  get label(): string {
    const p = this.profile
    if (!p) return 'Remote Windows'
    const band = p.capabilities?.highestSsisBand
    const sqlLabel = band === '17.0' ? 'SQL 2025' : band === '16.0' ? 'SQL 2022' : band === '15.0' ? 'SQL 2019' : undefined
    return sqlLabel ? `Remote: ${p.label} (${sqlLabel})` : `Remote: ${p.label}`
  }

  get shortLabel(): string {
    const p = this.profile
    return p ? p.label : 'Remote'
  }

  get description(): string {
    const p = this.profile
    if (!p) return 'Remote Windows ManagedDTS execution host.'
    const modeLabel = p.capabilities?.mode === 'windowsService' ? 'Windows Service' : 'User-Session'
    const transportLabel = p.transport === 'ssh-tunnel' ? 'SSH Tunnel + mTLS' : 'Direct mTLS'
    return `${modeLabel} · ${transportLabel} (${p.host}:${p.port}) — zero provider translation.`
  }

  async getCapabilities(options?: {
    readonly forceRefresh?: boolean
    readonly targetBand?: SsisHostTargetBand
  }): Promise<SsisExecutionTargetCapabilities> {
    if (options?.forceRefresh && this.profile && this.profile.status !== 'revoked') {
      try {
        await this.registry.probeCapabilities(this.hostId)
      } catch {
        // Return last known cached capabilities if transient network error occurs.
      }
    }
    const p = this.profile
    return toExecutionTargetCapabilities(this.targetId, p?.capabilities, p?.lastLatencyMs)
  }

  async probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult> {
    if (!this.supported) return { supported: false, reason: 'windows-only' }
    return this.request('ssisHost.probe', {}, { targetBand })
  }

  async stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }> {
    if (!this.supported) throw new SsisHostError('HOST_UNAVAILABLE', this.unavailableReason ?? ssisHostSentences.unavailable)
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
        await this.request('ssisHost.stage.chunk', {
          stageId: begun.stageId,
          index,
          dataBase64: slice.toString('base64')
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
      if (this.connection?.generation === boundGeneration && !this.connection.lost) {
        await this.request('ssisHost.stage.abort', { stageId: begun.stageId }, { generation: boundGeneration }).catch(() => {})
      }
      throw error
    }
  }

  async abortStage(stageId: string, options: SsisHostRequestOptions = {}): Promise<void> {
    if (!this.supported) return
    await this.request('ssisHost.stage.abort', { stageId }, options).catch(() => {})
  }

  runExecution(
    params: SsisHostMethods['ssisHost.exec.run']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.run']['result']> {
    const { workspaceRoot: _workspaceRoot, requireWorkspacePluginPin: _requirePin, hybridMode: _hybridMode, allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.exec.run', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  resumeExecution(
    params: SsisHostMethods['ssisHost.exec.resume']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.resume']['result']> {
    return this.request('ssisHost.exec.resume', params, options)
  }

  stopExecution(
    params: SsisHostMethods['ssisHost.exec.stop']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.stop']['result']> {
    return this.request('ssisHost.exec.stop', params, options)
  }

  controlDataViewer(
    params: SsisHostMethods['ssisHost.exec.viewerControl']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.viewerControl']['result']> {
    return this.request('ssisHost.exec.viewerControl', params, options)
  }

  validatePackage(
    params: SsisHostMethods['ssisHost.exec.validate']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.exec.validate']['result']> {
    const { allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.exec.validate', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  refreshMetadata(
    params: SsisHostMethods['ssisHost.metadata.refresh']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.metadata.refresh']['result']> {
    const { allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.metadata.refresh', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  testConnection(
    params: SsisHostMethods['ssisHost.connection.test']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.connection.test']['result']> {
    const { workspaceRoot: _workspaceRoot, ...remoteParams } = params
    return this.request('ssisHost.connection.test', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  listExtensions(
    params: SsisHostMethods['ssisHost.extensions.list']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.extensions.list']['result']> {
    return this.request('ssisHost.extensions.list', params, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  inspectExtension(
    params: SsisHostMethods['ssisHost.extensions.inspect']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.extensions.inspect']['result']> {
    const { allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.extensions.inspect', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  applyExtensionProperties(
    params: SsisHostMethods['ssisHost.extensions.applyAndValidate']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.extensions.applyAndValidate']['result']> {
    const { allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.extensions.applyAndValidate', remoteParams, { ...(params.targetBand ? { targetBand: params.targetBand } : {}), ...options })
  }

  openWinForms(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']> {
    const { allowUserKey: _allowUserKey, ...remoteParams } = params
    return this.request('ssisHost.winforms.open', remoteParams, { targetBand: params.targetBand, ...options })
  }

  sendWinFormsInput(
    params: SsisHostMethods['ssisHost.winforms.input']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.input']['result']> {
    return this.request('ssisHost.winforms.input', params, options)
  }

  winFormsClipboard(
    params: SsisHostMethods['ssisHost.winforms.clipboard']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.clipboard']['result']> {
    return this.request('ssisHost.winforms.clipboard', params, options)
  }

  resizeWinForms(
    params: SsisHostMethods['ssisHost.winforms.resize']['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods['ssisHost.winforms.resize']['result']> {
    return this.request('ssisHost.winforms.resize', params, options)
  }

  cancel(generation: number, id: number, reason: CancelReason): void {
    if (this.connection?.generation === generation) {
      this.connection.cancel(id, reason)
    }
  }

  async restart(): Promise<void> {
    this.stopEpoch++
    this.connecting = undefined
    this.connectingBand = undefined
    await this.closeActiveConnection()
  }

  async stop(): Promise<void> {
    this.stopEpoch++
    this.connecting = undefined
    this.connectingBand = undefined
    await this.closeActiveConnection()
  }

  private async request<M extends SsisHostMethod>(
    method: M,
    params: SsisHostMethods[M]['params'],
    options: SsisHostRequestOptions = {}
  ): Promise<SsisHostMethods[M]['result']> {
    if (!this.supported) {
      throw new SsisHostError('HOST_UNAVAILABLE', this.unavailableReason ?? ssisHostSentences.unavailable)
    }
    if (options.generation !== undefined) {
      if (!this.connection || this.connection.lost || this.connection.generation !== options.generation) {
        throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
      }
      if (options.targetBand !== undefined && this.activeBand !== options.targetBand) {
        throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
      }
    }
    const conn = await this.ensureConnected(options.targetBand)
    if (options.generation !== undefined && (conn.lost || conn.generation !== options.generation)) {
      throw new SsisHostError('HOST_LOST', ssisHostSentences.staleGeneration)
    }
    if (!conn.isReady) await conn.ready
    if (!conn.isMethodSupported(method)) {
      throw new SsisHostError('METHOD_NOT_FOUND', `Remote execution host does not support '${method}'. Update Varia.SsisRemoteHost on the Windows host.`)
    }

    const sent = conn.send(method, params, {
      ...ssisHostDeadlineFor(method),
      onEvent: options.onEvent
    })
    if (sent.id) options.onSent?.(sent.id, conn.generation)
    const raw = await sent.done
    return validateSsisHostResult(method, raw)
  }

  private async ensureConnected(targetBand?: SsisHostTargetBand): Promise<SsisHostConnection> {
    const callEpoch = this.stopEpoch
    for (;;) {
      if (this.stopEpoch !== callEpoch) {
        throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
      }
      if (!this.supported) {
        throw new SsisHostError('HOST_UNAVAILABLE', this.unavailableReason ?? ssisHostSentences.unavailable)
      }

      if (this.connecting) {
        if (targetBand === undefined || this.connectingBand === targetBand) {
          const conn = await this.connecting
          if (this.stopEpoch !== callEpoch || conn.lost) {
            throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
          }
          return conn
        }
        try { await this.connecting } catch { /* retry with requested band */ }
        continue
      }

      if (this.connection && !this.connection.lost) {
        if (targetBand === undefined || this.activeBand === targetBand) {
          return this.connection
        }
        if (this.connection.hasActiveBandOperation()) {
          throw new SsisHostError(
            'SSIS_HOST_BAND_BUSY',
            `Cannot switch the remote Windows SSIS host from SQL band ${this.activeBand ?? 'default'} to ${targetBand} while a remote SSIS execution or Windows SSIS editor is active. Wait for it to finish or close it first.`
          )
        }
        await this.closeActiveConnection()
        continue
      }

      const openEpoch = callEpoch
      this.connectingBand = targetBand
      const openPromise = (async () => {
        const generation = ++this.generation
        const { session, stream, cleanup } = await this.registry.openRpcStream(this.hostId, targetBand)
        if (this.stopEpoch !== openEpoch) {
          try { stream.destroy() } catch { /* ignore */ }
          try { if (!session.closed && !session.destroyed) session.close() } catch { /* ignore */ }
          await cleanup().catch(() => {})
          throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
        }
        const transport = new Http2ProtocolTransport({
          stream,
          session,
          closeSessionOnEnd: true,
          onDispose: () => { void cleanup().catch(() => {}) }
        })
        const conn = new SsisHostConnection(transport, generation, {
          requiredMethods: REMOTE_REQUIRED_METHODS
        })
        this.connection = conn
        this.activeBand = targetBand
        this.activeCleanup = cleanup
        conn.onLoss(() => {
          if (this.connection === conn) {
            this.connection = undefined
            this.activeBand = undefined
            const fn = this.activeCleanup
            this.activeCleanup = undefined
            if (fn) void fn().catch(() => {})
          }
        })
        try {
          await conn.ready
        } catch (err) {
          if (this.connection === conn) {
            this.connection = undefined
            this.activeBand = undefined
            this.activeCleanup = undefined
          }
          await conn.close().catch(() => {})
          await cleanup().catch(() => {})
          if (this.stopEpoch !== openEpoch) {
            throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
          }
          const detail = err && typeof err === 'object' && 'detail' in err ? String((err as { detail: unknown }).detail) : 'Remote HELLO handshake failed.'
          throw new SsisHostError('HOST_UNAVAILABLE', detail)
        }
        if (this.stopEpoch !== openEpoch || conn.lost) {
          if (this.connection === conn) {
            this.connection = undefined
            this.activeBand = undefined
            this.activeCleanup = undefined
          }
          await conn.close().catch(() => {})
          await cleanup().catch(() => {})
          throw new SsisHostError('HOST_UNAVAILABLE', ssisHostSentences.closing)
        }
        return conn
      })()

      this.connecting = openPromise
      try {
        return await openPromise
      } finally {
        if (this.connecting === openPromise) {
          this.connecting = undefined
          this.connectingBand = undefined
        }
      }
    }
  }

  private async closeActiveConnection(): Promise<void> {
    const conn = this.connection
    const cleanup = this.activeCleanup
    this.connection = undefined
    this.activeBand = undefined
    this.activeCleanup = undefined
    if (conn) await conn.close().catch(() => {})
    if (cleanup) await cleanup().catch(() => {})
  }
}
