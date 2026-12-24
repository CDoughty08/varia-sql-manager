import { randomUUID } from 'node:crypto'
import type {
  SsisHostMethods,
  SsisHostProbeResult,
  SsisHostTargetBand
} from '../../shared/ssis-host/methods'
import type {
  SsisWinFormsActiveSession,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult,
  SsisWinFormsOpenResult,
  SsisWinFormsTargetKind
} from '../../shared/ssis-studio/winforms'
import { keptOutsideVersion } from '../../shared/ssis-studio/package-files.ts'
import type { PackageXmlSaveResult } from '../ssis-studio/package-xml-save'
import type { SsisHostRequestOptions } from './supervisor'

/**
 * Minimal Varia.SsisHost client contract needed by WinFormsModalCoordinator.
 * Satisfied by `SsisHostSupervisor` and by lightweight Node mock sidecars in Vitest.
 */
export interface SsisHostWinFormsClient {
  readonly supported: boolean
  probe(targetBand?: SsisHostTargetBand): Promise<SsisHostProbeResult>
  stageSnapshot(
    bytes: Uint8Array,
    options: { kind: 'package' | 'project'; targetBand?: SsisHostTargetBand; chunkBytes?: number }
  ): Promise<{ stageId: string; generation: number; bytes: number; sha256: string }>
  openWinForms(
    params: SsisHostMethods['ssisHost.winforms.open']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.open']['result']>
  bringWinFormsToFront(
    params?: SsisHostMethods['ssisHost.winforms.bringToFront']['params'],
    options?: SsisHostRequestOptions
  ): Promise<SsisHostMethods['ssisHost.winforms.bringToFront']['result']>
  /** Terminates the active Varia.SsisHost process cleanly and returns to standby so later opens still work. */
  restart?(): Promise<void>
  /** Terminates Varia.SsisHost cleanly (used when a minimal host mock implements stop() only). */
  stop(): Promise<void>
}

export interface WinFormsModalOpenParams {
  readonly packageId: string
  readonly packageName: string
  readonly targetKind: SsisWinFormsTargetKind
  readonly targetName: string
  readonly targetTypeLabel: string
  readonly targetBand: SsisHostTargetBand
  readonly taskId?: string
  readonly taskRefId?: string
  readonly taskName?: string
  readonly componentId?: string
  readonly componentName?: string
  readonly packagePassword?: string
  readonly allowUserKey?: boolean
  readonly packageXml: string
  /** Called ONLY when the user clicks OK in WinForms; routes updated XML to Varia.Ssis.Core canonical save. */
  readonly applyUpdatedXml: (updatedXml: string) => Promise<PackageXmlSaveResult>
}

export interface WinFormsOwnerBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WinFormsModalCoordinatorDeps {
  readonly host?: SsisHostWinFormsClient
  readonly onSessionChanged?: (session: SsisWinFormsActiveSession | null) => void
  /** Returns the invoking Electron BrowserWindow bounds so native WinForms dialogs center on the right monitor. */
  readonly getOwnerBounds?: () => WinFormsOwnerBounds | undefined
  /** Yields Electron foreground focus (e.g. `BrowserWindow.blur()`, NEVER `setEnabled(false)`) so Windows 11 activates WinForms cleanly. */
  readonly yieldFocus?: () => void
  /** Package XML payloads larger than this UTF-8 byte threshold transfer via PR 1C chunked stage RPC (`ssisHost.stage.*`). */
  readonly inlineThresholdBytes?: number
}

interface PendingModalHandle {
  session: SsisWinFormsActiveSession
  generation?: number
  forced: boolean
  resolveForced: (result: SsisWinFormsOpenResult) => void
}

const DEFAULT_INLINE_THRESHOLD_BYTES = 1_500_000

/**
 * Coordinates Windows native WinForms `IDtsTaskUI` / `IDtsComponentUI` modal dialogs inside `Varia.SsisHost`.
 *
 * CRITICAL SAFETY INVARIANTS:
 * - NEVER calls `BrowserWindow.setEnabled(false)` (Win32 `EnableWindow(FALSE)` blocks all input to `mainWindow`,
 *   deadlocking the Calm Pro in-page recovery buttons).
 * - Transfers package XML strictly in memory (inline sensitive frame for small packages, PR 1C chunked `stageSnapshot`
 *   for > 1.5 MiB / > 2 MiB packages; zero plaintext temp files).
 * - Exposes `bringToFront()` (`ssisHost.winforms.bringToFront`) and `forceClose()` (terminating `Varia.SsisHost`
 *   cleanly, resolving any pending promise with `{ supported: true, changed: false, cancelled: true, forced: true }`,
 *   and guaranteeing the renderer overlay clears).
 */
export class WinFormsModalCoordinator {
  private readonly inlineThresholdBytes: number
  private pending: PendingModalHandle | null = null
  private opening = false

  constructor(private readonly deps: WinFormsModalCoordinatorDeps = {}) {
    this.inlineThresholdBytes = deps.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES
  }

  get activeSession(): SsisWinFormsActiveSession | null {
    return this.pending ? this.pending.session : null
  }

  async open(params: WinFormsModalOpenParams): Promise<SsisWinFormsOpenResult> {
    const host = this.deps.host
    if (!host || !host.supported) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Native Windows SSIS editors (IDtsTaskUI / IDtsComponentUI) require Windows with a local SQL Server Integration Services runtime.'
      }
    }

    if (this.pending || this.opening) {
      throw new Error('Another native Windows SSIS editor dialog is already open. Close or force-close it first.')
    }

    // Reserve the slot synchronously before the async probe() so concurrent open() calls cannot race past the guard.
    this.opening = true
    let effectiveBand: SsisHostTargetBand = params.targetBand
    let sessionId: string
    let forcedPromise: Promise<SsisWinFormsOpenResult>
    let initialSession: SsisWinFormsActiveSession
    let handle: PendingModalHandle
    try {
      // Probe installed ManagedDTS bands cleanly before launching the modal overlay.
      let probeResult: SsisHostProbeResult
      try {
        probeResult = await host.probe(params.targetBand)
      } catch (error) {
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

      if (!probeResult.supported) {
        return {
          supported: false,
          reason: 'windows-only',
          message: 'Native Windows SSIS editors require Windows.'
        }
      }

      const installedBands = probeResult.bands.filter(b => b.installed)
      if (installedBands.length === 0) {
        return {
          supported: false,
          reason: 'runtime-missing',
          message: 'No local SQL Server Integration Services runtime (15.0 / 16.0 / 17.0) was detected on this machine. Install SSIS to open native WinForms task/component editors.'
        }
      }
      if (!installedBands.some(b => b.band === effectiveBand)) {
        effectiveBand = installedBands[installedBands.length - 1]!.band
      }

      sessionId = randomUUID()
      let resolveForced!: (result: SsisWinFormsOpenResult) => void
      forcedPromise = new Promise<SsisWinFormsOpenResult>(resolve => { resolveForced = resolve })

      initialSession = {
        sessionId,
        packageId: params.packageId,
        packageName: params.packageName,
        targetKind: params.targetKind,
        targetName: params.targetName,
        targetTypeLabel: params.targetTypeLabel,
        targetBand: effectiveBand,
        startedAt: new Date().toISOString(),
        state: 'opening'
      }

      handle = {
        session: initialSession,
        forced: false,
        resolveForced
      }
      this.pending = handle
    } finally {
      this.opening = false
    }
    this.emitSession(initialSession)

    const xmlBytes = Buffer.from(params.packageXml, 'utf8')
    try {
      let openParams: SsisHostMethods['ssisHost.winforms.open']['params']
      let pinnedGeneration: number | undefined

      const rawBounds = this.safeGetOwnerBounds()
      const ownerBounds = rawBounds && Number.isFinite(rawBounds.x) && Number.isFinite(rawBounds.y)
        && Number.isFinite(rawBounds.width) && Number.isFinite(rawBounds.height)
        && rawBounds.width >= 1 && rawBounds.height >= 1
        ? {
            x: Math.max(-32768, Math.min(32768, Math.round(rawBounds.x))),
            y: Math.max(-32768, Math.min(32768, Math.round(rawBounds.y))),
            width: Math.max(1, Math.min(16384, Math.round(rawBounds.width))),
            height: Math.max(1, Math.min(16384, Math.round(rawBounds.height)))
          }
        : undefined

      if (xmlBytes.byteLength > this.inlineThresholdBytes) {
        const staged = await host.stageSnapshot(xmlBytes, { kind: 'package', targetBand: effectiveBand })
        if (handle.forced) return await forcedPromise
        pinnedGeneration = staged.generation
        handle.generation = staged.generation
        openParams = {
          sessionId,
          targetKind: params.targetKind,
          targetBand: effectiveBand,
          stageId: staged.stageId,
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.taskRefId ? { taskRefId: params.taskRefId } : {}),
          ...(params.taskName ? { taskName: params.taskName } : {}),
          ...(params.componentId ? { componentId: params.componentId } : {}),
          ...(params.componentName ? { componentName: params.componentName } : {}),
          ...(ownerBounds ? { ownerBounds } : {})
        }
      } else {
        openParams = {
          sessionId,
          targetKind: params.targetKind,
          targetBand: effectiveBand,
          packageXmlBase64: xmlBytes.toString('base64'),
          ...(params.packagePassword ? { packagePassword: params.packagePassword } : {}),
          ...(params.allowUserKey ? { allowUserKey: true } : {}),
          ...(params.taskId ? { taskId: params.taskId } : {}),
          ...(params.taskRefId ? { taskRefId: params.taskRefId } : {}),
          ...(params.taskName ? { taskName: params.taskName } : {}),
          ...(params.componentId ? { componentId: params.componentId } : {}),
          ...(params.componentName ? { componentName: params.componentName } : {}),
          ...(ownerBounds ? { ownerBounds } : {})
        }
      }

      // H1: Yield Electron foreground focus BEFORE launching WinForms so Windows 11 lets Varia.SsisHost take focus
      // cleanly on dialog show, and never blur again after winforms.windowReady (which would race with BringToFront).
      this.safeYieldFocus()

      // Keep session in 'opening' until Varia.SsisHost emits winforms.windowReady proving a real visible HWND exists.
      const hostOutcomePromise = host.openWinForms(openParams, {
        ...(pinnedGeneration !== undefined ? { generation: pinnedGeneration } : {}),
        targetBand: effectiveBand,
        onSent: (_id, gen) => { handle.generation = gen },
        onEvent: event => {
          if (!event || typeof event !== 'object') return
          const ev = event as { readonly type?: unknown; readonly sessionId?: unknown }
          if (ev.type === 'winforms.windowReady'
            && (ev.sessionId === undefined || ev.sessionId === sessionId)
            && handle.session.state === 'opening') {
            this.updateSessionState(handle, 'open')
          }
        }
      })
      // Prevent unhandled rejection when forceClose() wins the race before host teardown rejects hostOutcomePromise.
      hostOutcomePromise.catch(() => {})

      const raced = await Promise.race([
        hostOutcomePromise.then(value => ({ kind: 'host' as const, value })),
        forcedPromise.then(value => ({ kind: 'forced' as const, value }))
      ])

      if (raced.kind === 'forced' || handle.forced) {
        return raced.kind === 'forced'
          ? raced.value
          : { supported: true, changed: false, cancelled: true, forced: true, dialogResult: 'ForceClosed' }
      }

      const outcome = raced.value
      if (!outcome.changed || !outcome.updatedXml) {
        return {
          supported: true,
          changed: false,
          cancelled: true,
          dialogResult: outcome.dialogResult,
          ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
          ...(outcome.errors ? { errors: outcome.errors } : {})
        }
      }

      this.updateSessionState(handle, 'saving')
      const applied = await params.applyUpdatedXml(outcome.updatedXml)
      return {
        supported: true,
        changed: !keptOutsideVersion(applied.outsideChange),
        cancelled: false,
        dialogResult: outcome.dialogResult,
        ...(applied.executableCount !== undefined ? { executableCount: applied.executableCount } : {}),
        ...(applied.outsideChange ? { outsideChange: applied.outsideChange } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
        ...(outcome.errors ? { errors: outcome.errors } : {})
      }
    } catch (error) {
      if (handle.forced) {
        return {
          supported: true,
          changed: false,
          cancelled: true,
          forced: true,
          dialogResult: 'ForceClosed'
        }
      }
      throw error
    } finally {
      xmlBytes.fill(0)
      if (this.pending === handle) {
        this.pending = null
        this.emitSession(null)
      }
    }
  }

  /** Brings the active WinForms modal dialog to the foreground via Win32 SetForegroundWindow (non-STA). */
  async bringToFront(): Promise<SsisWinFormsBringToFrontResult> {
    const current = this.pending
    const host = this.deps.host
    if (!current || !host || !host.supported) {
      return { focused: false, active: false, hasWindow: false }
    }
    this.safeYieldFocus()
    try {
      const res = await host.bringWinFormsToFront(
        { sessionId: current.session.sessionId },
        current.generation !== undefined ? { generation: current.generation } : {}
      )
      if (res.hasWindow && current.session.state === 'opening') {
        this.updateSessionState(current, 'open')
      }
      return res
    } catch {
      return { focused: false, active: this.pending === current, hasWindow: false }
    }
  }

  /**
   * Force-closes Varia.SsisHost cleanly, resolves any pending WinForms promise with `{ cancelled: true, forced: true }`,
   * and guarantees the renderer overlay clears immediately.
   */
  async forceClose(): Promise<SsisWinFormsForceCloseResult> {
    const current = this.pending
    const host = this.deps.host
    if (!current) {
      return { closed: false, hadActiveSession: false }
    }

    current.forced = true
    this.updateSessionState(current, 'closing')

    // Clear active overlay state and resolve pending promise cleanly even if host termination throws.
    this.pending = null
    this.emitSession(null)
    current.resolveForced({
      supported: true,
      changed: false,
      cancelled: true,
      forced: true,
      dialogResult: 'ForceClosed'
    })

    if (host && host.supported) {
      // Terminate the active Varia.SsisHost process cleanly. Prefer restart() on SsisHostSupervisor so the
      // supervisor returns cleanly to Standby (0 MB) instead of permanently closing for the app lifetime;
      // fall back to stop() if a minimal client only implements stop().
      try {
        if (typeof host.restart === 'function') {
          await host.restart()
        } else {
          await host.stop()
        }
      } catch {
        // Host already exited or closed; recovery is complete.
      }
    }

    return { closed: true, hadActiveSession: true }
  }

  async reset(): Promise<void> {
    if (this.pending) {
      await this.forceClose()
    }
  }

  private updateSessionState(handle: PendingModalHandle, state: SsisWinFormsActiveSession['state']): void {
    if (this.pending !== handle) return
    const next: SsisWinFormsActiveSession = { ...handle.session, state }
    handle.session = next
    this.emitSession(next)
  }

  private safeGetOwnerBounds(): WinFormsOwnerBounds | undefined {
    try {
      return this.deps.getOwnerBounds?.()
    } catch {
      return undefined
    }
  }

  private safeYieldFocus(): void {
    try {
      this.deps.yieldFocus?.()
    } catch {
      // Never block WinForms activation if window blur throws.
    }
  }

  private emitSession(session: SsisWinFormsActiveSession | null): void {
    try {
      this.deps.onSessionChanged?.(session)
    } catch {
      // Isolate listener errors so overlay cleanup never breaks.
    }
  }
}
