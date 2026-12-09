import type { BackendState } from '../shared/contracts'
import { DiagnosticsRing, diagnosticsLimits, sanitizeErrorCode, sanitizeErrorForDiagnostics, sanitizeExceptionSummary, sanitizeMethodToken, sanitizeReasonToken, type MainDiagnosticEvent, type MainDiagnosticsSnapshot } from '../shared/diagnostics'

const recordedBackendErrorCodes = new Set([
  'BACKEND_ERROR',
  'BACKEND_CRASH',
  'PROTOCOL_ERROR',
  'STREAM_PROTOCOL',
  'RESPONSE_TOO_LARGE',
  'TOO_LARGE',
  'HOST_UNAVAILABLE',
  'HOST_LOST'
])

export interface MainDiagnosticsMeta {
  readonly appVersion: string
  readonly backend: string
  readonly electronVersion?: string
  readonly nodeVersion?: string
  readonly platform?: string
  readonly arch?: string
}

/**
 * Main-process in-memory diagnostics ring (zero disk writes). Records only fixed-format events: unhandled promise
 * rejections (sanitized error name/code/stack, never messages), renderer process losses, and unexpected backend losses.
 */
export class MainDiagnostics {
  private readonly ring: DiagnosticsRing<MainDiagnosticEvent>
  private lastBackendLossKey = ''

  constructor(capacity: number = diagnosticsLimits.maxEvents, private readonly now: () => string = () => new Date().toISOString()) {
    this.ring = new DiagnosticsRing<MainDiagnosticEvent>(capacity)
  }

  recordUnhandledRejection(reason: unknown): void {
    const sanitized = sanitizeErrorForDiagnostics(reason)
    this.ring.push({
      at: this.now(),
      kind: 'main.unhandledRejection',
      errorName: sanitized.name,
      ...(sanitized.code ? { errorCode: sanitized.code } : {}),
      stack: sanitized.stack
    })
  }

  recordRendererGone(source: 'event' | 'watchdog', details?: { readonly reason?: unknown; readonly exitCode?: unknown }): void {
    const reason = sanitizeReasonToken(details?.reason)
    const exitCode = typeof details?.exitCode === 'number' && Number.isSafeInteger(details.exitCode) ? details.exitCode : undefined
    this.ring.push({
      at: this.now(),
      kind: 'renderer.gone',
      source,
      ...(reason ? { reason } : {}),
      ...(exitCode !== undefined ? { exitCode } : {})
    })
  }

  /** Records unexpected backend losses (restarting from a crash/exit/protocol/timeout or failed), deduplicating late-stderr updates. */
  recordBackendState(state: BackendState): void {
    if (state.status === 'restarting') {
      const lost = state.lost
      if (!lost || lost.reason === 'manual' || lost.reason === 'reload') return
      const key = `restarting:${lost.generation}:${lost.reason}`
      if (key === this.lastBackendLossKey) return
      this.lastBackendLossKey = key
      this.ring.push({
        at: this.now(),
        kind: 'backend.loss',
        generation: lost.generation,
        status: 'restarting',
        reason: lost.reason,
        connections: lost.connections,
        queries: lost.queries
      })
      return
    }
    if (state.status === 'failed') {
      const generation = state.lost?.generation ?? 0
      const key = `failed:${generation}:${state.reason}`
      if (key === this.lastBackendLossKey) return
      this.lastBackendLossKey = key
      this.ring.push({
        at: this.now(),
        kind: 'backend.loss',
        generation,
        status: 'failed',
        reason: state.reason,
        connections: state.lost?.connections ?? 0,
        queries: state.lost?.queries ?? 0
      })
    }
  }

  /** Records unexpected backend or SSIS host RPC failures (fixed method name, code, and exception type chain only; never messages or paths). */
  recordBackendError(source: 'backend' | 'ssisHost', details: { readonly method: unknown; readonly code: unknown; readonly exception?: unknown }): void {
    const code = sanitizeErrorCode({ code: details.code })
    if (!code || !recordedBackendErrorCodes.has(code)) return
    const method = sanitizeMethodToken(details.method) ?? 'unknown'
    const exception = sanitizeExceptionSummary(details.exception)
    this.ring.push({
      at: this.now(),
      kind: 'backend.error',
      source,
      method,
      code,
      ...(exception ? { exception } : {})
    })
  }

  snapshot(meta: MainDiagnosticsMeta): MainDiagnosticsSnapshot {
    return {
      appVersion: meta.appVersion,
      electronVersion: meta.electronVersion ?? process.versions.electron ?? 'unknown',
      nodeVersion: meta.nodeVersion ?? process.versions.node ?? 'unknown',
      platform: meta.platform ?? process.platform,
      arch: meta.arch ?? process.arch,
      backend: meta.backend,
      events: this.ring.entries(),
      dropped: this.ring.dropped
    }
  }
}
