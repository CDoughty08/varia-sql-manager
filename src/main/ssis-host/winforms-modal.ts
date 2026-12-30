import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cancelReasons, type CancelReason } from '../../shared/ipc/wire/protocol'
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
  readonly pid?: number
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
  cancel?(generation: number, id: number, reason: CancelReason): void
  /** Terminates the active Varia.SsisHost process cleanly and returns to standby so later opens still work. */
  restart?(): Promise<void>
  /** Terminates Varia.SsisHost cleanly (used when a minimal host mock implements stop() only). */
  stop(): Promise<void>
}

export interface LoadedWinFormsPackageXml {
  readonly packageName?: string
  readonly packageXml: string
  readonly applyUpdatedXml: (updatedXml: string) => Promise<PackageXmlSaveResult>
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
  /** Inline package XML (used directly when `loadPackageXml` is not supplied). */
  readonly packageXml?: string
  /** Called ONLY when the user clicks OK in WinForms; routes updated XML to Varia.Ssis.Core canonical save. */
  readonly applyUpdatedXml?: (updatedXml: string) => Promise<PackageXmlSaveResult>
  /**
   * Optional lazy package XML loader invoked AFTER emitting the `'opening'` session state and probing the host,
   * so the UI receives immediate opening feedback before backend XML decryption/read completes.
   */
  readonly loadPackageXml?: () => Promise<LoadedWinFormsPackageXml>
}

export interface WinFormsOwnerBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WinFormsModalCoordinatorDeps {
  readonly host?: SsisHostWinFormsClient
  /** Single-session compatibility callback (receives the most recent active session or null). */
  readonly onSessionChanged?: (session: SsisWinFormsActiveSession | null) => void
  /** Multi-session callback receiving all active sessions in insertion order. */
  readonly onSessionsChanged?: (sessions: readonly SsisWinFormsActiveSession[]) => void
  /** Returns the invoking Electron BrowserWindow bounds so native WinForms dialogs center on the right monitor. */
  readonly getOwnerBounds?: () => WinFormsOwnerBounds | undefined
  /**
   * Grants Win32 foreground activation permission (`AllowSetForegroundWindow(pid)`) to `Varia.SsisHost` while Varia
   * holds foreground focus, WITHOUT calling `BrowserWindow.blur()` or perturbing OS Z-order.
   */
  readonly allowSetForegroundWindow?: (pid: number) => Promise<void> | void
  /**
   * Captures the invoking BrowserWindow at dialog open time and returns a focus-restore callback invoked ONLY when
   * the native WinForms dialog was in the foreground at close time.
   */
  readonly captureFocusOwner?: () => (() => void) | undefined
  /** Package XML payloads larger than this UTF-8 byte threshold transfer via PR 1C chunked stage RPC (`ssisHost.stage.*`). */
  readonly inlineThresholdBytes?: number
  /** Grace period (ms) to wait for per-session CANCEL before escalating to full host restart when multiple sessions are open. */
  readonly perSessionCloseGraceMs?: number
}

interface PendingModalHandle {
  session: SsisWinFormsActiveSession
  generation?: number
  requestId?: number
  forced: boolean
  cancellingSingle: boolean
  resolveForced: (result: SsisWinFormsOpenResult) => void
  resolveSettled: () => void
  settledPromise: Promise<void>
}

const DEFAULT_INLINE_THRESHOLD_BYTES = 1_500_000
const DEFAULT_PER_SESSION_CLOSE_GRACE_MS = 1_500
const MAX_CONCURRENT_SESSIONS = 8

/**
 * Grants Windows foreground-set permission to a running `Varia.SsisHost.exe` process by invoking its
 * `--allow-foreground <pid>` fast-path from the foreground Electron process (inheriting Win32 foreground rights
 * cleanly without calling `BrowserWindow.blur()` or perturbing OS Z-order).
 */
export function grantWin32ForegroundPermission(
  command: string,
  pid: number,
  spawnFn: typeof nodeSpawn = nodeSpawn,
  timeoutMs = 1500
): Promise<boolean> {
  if (!command || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    let child: ReturnType<typeof nodeSpawn>
    try {
      child = spawnFn(command, ['--allow-foreground', String(pid)], {
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(false)
    }, Math.max(50, timeoutMs))
    child.once('error', () => finish(false))
    child.once('exit', code => finish(code === 0))
  })
}

/**
 * Coordinates Windows native WinForms `IDtsTaskUI` / `IDtsComponentUI` dialogs inside `Varia.SsisHost`.
 *
 * CRITICAL SAFETY & CONCURRENCY INVARIANTS (Option C):
 * - NEVER calls `BrowserWindow.setEnabled(false)` or `BrowserWindow.blur()`.
 * - Allows one writable native Windows SSIS editor per package; distinct packages can open side by side while
 *   blocking a second concurrent native editor for the same package cleanly.
 * - Emits `'opening'` synchronously before `host.probe()` and `readPackageXml()` so the UI shows immediate feedback.
 * - Transfers package XML strictly in memory (inline sensitive frame for small packages, PR 1C chunked `stageSnapshot`
 *   for > 1.5 MiB / > 2 MiB packages; zero plaintext temp files).
 * - Grants foreground permission via `AllowSetForegroundWindow(pid)` before activating dialogs and restores focus to
 *   the invoking Varia window on close ONLY when the WinForms dialog was foreground at close time.
 */
export class WinFormsModalCoordinator {
  private readonly inlineThresholdBytes: number
  private readonly perSessionCloseGraceMs: number
  private readonly sessions = new Map<string, PendingModalHandle>()
  private readonly sessionsByPackage = new Map<string, PendingModalHandle>()

  constructor(private readonly deps: WinFormsModalCoordinatorDeps = {}) {
    this.inlineThresholdBytes = deps.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES
    this.perSessionCloseGraceMs = deps.perSessionCloseGraceMs ?? DEFAULT_PER_SESSION_CLOSE_GRACE_MS
  }

  get activeSession(): SsisWinFormsActiveSession | null {
    const list = this.activeSessions
    return list.length > 0 ? list[list.length - 1]! : null
  }

  get activeSessions(): readonly SsisWinFormsActiveSession[] {
    return [...this.sessions.values()].map(h => h.session)
  }

  hasActiveSessionForPackage(packageId: string): boolean {
    return this.sessionsByPackage.has(packageId)
  }

  async open(params: WinFormsModalOpenParams): Promise<SsisWinFormsOpenResult> {
    const host = this.deps.host
    if (!host || !host.supported) {
      return {
        supported: false,
        reason: 'windows-only',
        message: 'Windows SSIS editors (IDtsTaskUI / IDtsComponentUI) require Windows with a local SQL Server Integration Services runtime.'
      }
    }

    const existingForPackage = this.sessionsByPackage.get(params.packageId)
    if (existingForPackage) {
      const pkgLabel = existingForPackage.session.packageName || params.packageName || 'this package'
      throw new Error(`A Windows SSIS editor is already open for "${pkgLabel}". Close it before opening another editor for this package.`)
    }

    if (this.sessions.size >= MAX_CONCURRENT_SESSIONS) {
      throw new Error('Too many Windows SSIS editors are open at once. Close one before opening another.')
    }

    const sessionId = randomUUID()
    let resolveForced!: (result: SsisWinFormsOpenResult) => void
    const forcedPromise = new Promise<SsisWinFormsOpenResult>(resolve => { resolveForced = resolve })
    let resolveSettled!: () => void
    const settledPromise = new Promise<void>(resolve => { resolveSettled = resolve })

    const initialSession: SsisWinFormsActiveSession = {
      sessionId,
      packageId: params.packageId,
      packageName: params.packageName,
      targetKind: params.targetKind,
      targetName: params.targetName,
      targetTypeLabel: params.targetTypeLabel,
      targetBand: params.targetBand,
      startedAt: new Date().toISOString(),
      state: 'opening'
    }

    const handle: PendingModalHandle = {
      session: initialSession,
      forced: false,
      cancellingSingle: false,
      resolveForced,
      resolveSettled,
      settledPromise
    }

    // Reserve the per-package slot and emit 'opening' synchronously BEFORE probe() or readPackageXml().
    this.sessions.set(sessionId, handle)
    this.sessionsByPackage.set(params.packageId, handle)
    const restoreFocus = this.safeCaptureFocusOwner()
    this.emitSessions()

    let xmlBytes: Buffer | undefined
    try {
      // Probe installed ManagedDTS bands cleanly (cached per live host generation in SsisHostSupervisor).
      let probeResult: SsisHostProbeResult
      try {
        probeResult = await host.probe(params.targetBand)
      } catch (error) {
        if (handle.forced) return await forcedPromise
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

      if (handle.forced) return await forcedPromise

      if (!probeResult.supported) {
        return {
          supported: false,
          reason: 'windows-only',
          message: 'Windows SSIS editors require Windows.'
        }
      }

      const installedBands = probeResult.bands.filter(b => b.installed)
      if (installedBands.length === 0) {
        return {
          supported: false,
          reason: 'runtime-missing',
          message: 'No local SQL Server Integration Services runtime (15.0 / 16.0 / 17.0) was detected on this machine. Install SSIS to open Windows SSIS editors.'
        }
      }

      let effectiveBand: SsisHostTargetBand = params.targetBand
      if (!installedBands.some(b => b.band === effectiveBand)) {
        effectiveBand = installedBands[installedBands.length - 1]!.band
        this.patchSession(handle, { targetBand: effectiveBand })
      }

      let packageXml: string
      let applyUpdatedXml: (updatedXml: string) => Promise<PackageXmlSaveResult>
      if (params.loadPackageXml) {
        const loaded = await params.loadPackageXml()
        if (handle.forced) return await forcedPromise
        packageXml = loaded.packageXml
        applyUpdatedXml = loaded.applyUpdatedXml
        if (loaded.packageName && loaded.packageName !== handle.session.packageName) {
          this.patchSession(handle, { packageName: loaded.packageName })
        }
      } else {
        if (params.packageXml === undefined || !params.applyUpdatedXml) {
          throw new Error('WinFormsModalCoordinator.open requires either packageXml/applyUpdatedXml or loadPackageXml.')
        }
        packageXml = params.packageXml
        applyUpdatedXml = params.applyUpdatedXml
      }

      xmlBytes = Buffer.from(packageXml, 'utf8')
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
          packageId: params.packageId,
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
          packageId: params.packageId,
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

      // Grant Win32 foreground permission cleanly to Varia.SsisHost while Varia is foreground (no BrowserWindow.blur()).
      await this.safeAllowSetForegroundWindow(host.pid)
      if (handle.forced) return await forcedPromise

      // Keep session in 'opening' until Varia.SsisHost emits winforms.windowReady proving a real visible HWND exists.
      const hostOutcomePromise = host.openWinForms(openParams, {
        ...(pinnedGeneration !== undefined ? { generation: pinnedGeneration } : {}),
        targetBand: effectiveBand,
        onSent: (id, gen) => {
          handle.requestId = id
          handle.generation = gen
        },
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

      if (raced.kind === 'forced' || handle.forced || handle.cancellingSingle) {
        return raced.kind === 'forced'
          ? raced.value
          : { supported: true, changed: false, cancelled: true, forced: true, dialogResult: 'ForceClosed' }
      }

      const outcome = raced.value
      // Restore focus to the invoking Varia window ONLY when the WinForms dialog itself was foreground at close time.
      if (outcome.wasForegroundAtClose === true) {
        this.safeRestoreFocus(restoreFocus)
      }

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
      const applied = await applyUpdatedXml(outcome.updatedXml)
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
      if (handle.forced || handle.cancellingSingle) {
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
      xmlBytes?.fill(0)
      let removed = false
      if (this.sessions.get(sessionId) === handle) {
        this.sessions.delete(sessionId)
        removed = true
      }
      if (this.sessionsByPackage.get(params.packageId) === handle) {
        this.sessionsByPackage.delete(params.packageId)
      }
      handle.resolveSettled()
      if (removed) {
        this.emitSessions()
      }
    }
  }

  /** Brings an active WinForms dialog (by sessionId, or the most recent active session) to the foreground (non-STA). */
  async bringToFront(sessionId?: string): Promise<SsisWinFormsBringToFrontResult> {
    const target = sessionId ? this.sessions.get(sessionId) : this.latestHandle()
    const host = this.deps.host
    if (!target || !host || !host.supported) {
      return { focused: false, active: false, hasWindow: false }
    }
    await this.safeAllowSetForegroundWindow(host.pid)
    try {
      const res = await host.bringWinFormsToFront(
        { sessionId: target.session.sessionId },
        target.generation !== undefined ? { generation: target.generation } : {}
      )
      if (res.hasWindow && target.session.state === 'opening') {
        this.updateSessionState(target, 'open')
      }
      return res
    } catch {
      return { focused: false, active: this.sessions.get(target.session.sessionId) === target, hasWindow: false }
    }
  }

  /**
   * Closes a specific active WinForms session (cancelling only that session when other packages have open editors,
   * falling back to host restart if hung) or force-closes all active sessions and terminates `Varia.SsisHost` cleanly
   * when `sessionId` is omitted.
   */
  async forceClose(sessionId?: string): Promise<SsisWinFormsForceCloseResult> {
    if (sessionId) {
      const target = this.sessions.get(sessionId)
      if (!target) return { closed: false, hadActiveSession: false }
      const host = this.deps.host

      // When multiple packages have open editors, try targeted per-session CANCEL first so other packages stay open.
      if (
        this.sessions.size > 1
        && target.generation !== undefined
        && target.requestId !== undefined
        && typeof host?.cancel === 'function'
      ) {
        target.cancellingSingle = true
        this.updateSessionState(target, 'closing')
        try {
          host.cancel(target.generation, target.requestId, cancelReasons.user)
        } catch {
          // Fall through to grace wait / host recovery.
        }
        const closedGracefully = await Promise.race([
          target.settledPromise.then(() => true),
          new Promise<boolean>(resolve => { setTimeout(() => resolve(false), this.perSessionCloseGraceMs) })
        ])
        if (closedGracefully || !this.sessions.has(sessionId)) {
          return { closed: true, hadActiveSession: true }
        }
        // Dialog did not respond to graceful close: escalate to full host termination so user is never stuck.
        return this.forceCloseAll()
      }

      // If this session has not dispatched a host request yet (e.g. during probe/read) while others are open, cancel just it.
      if (this.sessions.size > 1 && target.requestId === undefined) {
        this.forceResolveHandle(target)
        this.emitSessions()
        return { closed: true, hadActiveSession: true }
      }
    }

    return this.forceCloseAll()
  }

  async forceClosePackage(packageId: string): Promise<boolean> {
    const handle = this.sessionsByPackage.get(packageId)
    if (!handle) return false
    const res = await this.forceClose(handle.session.sessionId)
    return res.hadActiveSession
  }

  async reset(): Promise<void> {
    if (this.sessions.size > 0) {
      await this.forceCloseAll()
    }
  }

  private async forceCloseAll(): Promise<SsisWinFormsForceCloseResult> {
    if (this.sessions.size === 0) {
      return { closed: false, hadActiveSession: false }
    }
    const handles = [...this.sessions.values()]
    for (const handle of handles) {
      this.forceResolveHandle(handle)
    }
    this.emitSessions()

    const host = this.deps.host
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

  private forceResolveHandle(handle: PendingModalHandle): void {
    handle.forced = true
    handle.session = { ...handle.session, state: 'closing' }
    if (this.sessions.get(handle.session.sessionId) === handle) {
      this.sessions.delete(handle.session.sessionId)
    }
    if (this.sessionsByPackage.get(handle.session.packageId) === handle) {
      this.sessionsByPackage.delete(handle.session.packageId)
    }
    handle.resolveForced({
      supported: true,
      changed: false,
      cancelled: true,
      forced: true,
      dialogResult: 'ForceClosed'
    })
  }

  private latestHandle(): PendingModalHandle | undefined {
    let latest: PendingModalHandle | undefined
    for (const handle of this.sessions.values()) latest = handle
    return latest
  }

  private updateSessionState(handle: PendingModalHandle, state: SsisWinFormsActiveSession['state']): void {
    if (this.sessions.get(handle.session.sessionId) !== handle) return
    if (handle.session.state === state) return
    handle.session = { ...handle.session, state }
    this.emitSessions()
  }

  private patchSession(handle: PendingModalHandle, patch: Partial<Pick<SsisWinFormsActiveSession, 'packageName' | 'targetBand'>>): void {
    if (this.sessions.get(handle.session.sessionId) !== handle) return
    handle.session = { ...handle.session, ...patch }
    this.emitSessions()
  }

  private safeGetOwnerBounds(): WinFormsOwnerBounds | undefined {
    try {
      return this.deps.getOwnerBounds?.()
    } catch {
      return undefined
    }
  }

  private async safeAllowSetForegroundWindow(pid: number | undefined): Promise<void> {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return
    try {
      await this.deps.allowSetForegroundWindow?.(pid)
    } catch {
      // Never block WinForms activation if foreground grant fails.
    }
  }

  private safeCaptureFocusOwner(): (() => void) | undefined {
    try {
      return this.deps.captureFocusOwner?.()
    } catch {
      return undefined
    }
  }

  private safeRestoreFocus(restore: (() => void) | undefined): void {
    if (!restore) return
    try {
      restore()
    } catch {
      // Never fail close flow if restoring focus throws.
    }
  }

  private emitSessions(): void {
    const list = this.activeSessions
    const latest = list.length > 0 ? list[list.length - 1]! : null
    try {
      this.deps.onSessionChanged?.(latest)
    } catch {
      // Isolate listener errors so session cleanup never breaks.
    }
    try {
      this.deps.onSessionsChanged?.(list)
    } catch {
      // Isolate listener errors so session cleanup never breaks.
    }
  }
}
