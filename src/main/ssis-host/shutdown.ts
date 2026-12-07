/**
 * Coordinates unconditional sidecar shutdown during Electron's `will-quit` before `installArmedUpdate()` (`Varia.Updater.exe swap`).
 * Stops `ssisHost` unconditionally EVEN WHEN `backendStopped || !backend`, and uses `Promise.allSettled` so a failure in
 * another cleanup task never lets `installArmedUpdate()` race ahead of `stopSsisHost()` or leak an unhandled rejection.
 */
export interface RemoteSsisShutdownDeps {
  readonly hybridProviders?: readonly { disposeRemote(): Promise<void> }[]
  readonly remoteWinForms?: { cleanupAll(): Promise<void> }
  readonly remoteProviders?: readonly { stop?(): Promise<void> }[]
  readonly tunnels?: { closeAll(): Promise<void> }
  readonly phaseTimeoutsMs?: {
    readonly phase1?: number
    readonly phase2?: number
    readonly phase3?: number
  }
}

const DEFAULT_PHASE1_TIMEOUT_MS = 2_000
const DEFAULT_PHASE2_TIMEOUT_MS = 1_500
const DEFAULT_PHASE3_TIMEOUT_MS = 1_500

async function runBoundedPhase(tasks: readonly (Promise<unknown> | undefined)[], timeoutMs: number): Promise<void> {
  const active = tasks.filter((task): task is Promise<unknown> => task !== undefined)
  if (active.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(active).then(() => {}),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(10, timeoutMs))
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Sequences remote SSIS shutdown in 3 ordered, budget-bounded phases so active remote leaves
 * and WinForms dialogs receive clean stop/cancel signals BEFORE HTTP/2 sessions and SSH tunnels close:
 * 1. `HybridExecutionCoordinator.disposeRemote()` + `RemoteWinFormsClient.cleanupAll()`
 * 2. `RemoteWindowsExecutionProvider.stop()`
 * 3. `SshTunnelRunner.closeAll()`
 */
export async function shutdownRemoteSsisResources(deps: RemoteSsisShutdownDeps): Promise<void> {
  const phase1Ms = deps.phaseTimeoutsMs?.phase1 ?? DEFAULT_PHASE1_TIMEOUT_MS
  const phase2Ms = deps.phaseTimeoutsMs?.phase2 ?? DEFAULT_PHASE2_TIMEOUT_MS
  const phase3Ms = deps.phaseTimeoutsMs?.phase3 ?? DEFAULT_PHASE3_TIMEOUT_MS

  await runBoundedPhase([
    ...(deps.hybridProviders ?? []).map(provider => Promise.resolve().then(() => provider.disposeRemote())),
    deps.remoteWinForms ? Promise.resolve().then(() => deps.remoteWinForms!.cleanupAll()) : undefined
  ], phase1Ms)

  await runBoundedPhase(
    (deps.remoteProviders ?? []).map(provider => (provider.stop ? Promise.resolve().then(() => provider.stop!()) : undefined)),
    phase2Ms
  )

  await runBoundedPhase([
    deps.tunnels ? Promise.resolve().then(() => deps.tunnels!.closeAll()) : undefined
  ], phase3Ms)
}

export interface WillQuitShutdownDeps {
  readonly stopBackend?: () => Promise<unknown>
  readonly stopSsisHost?: () => Promise<unknown>
  readonly stopSsisRunner?: () => Promise<unknown>
  readonly stopScriptLang?: () => Promise<unknown>
  readonly stopScriptBuilds?: () => Promise<unknown>
  readonly stopRemoteHosts?: () => Promise<unknown>
  readonly stopRemoteWinForms?: () => Promise<unknown>
  readonly preventDefault: () => void
  readonly releaseSingleInstanceLock: () => void
  readonly flushWindowTracker: () => Promise<unknown>
  readonly markStopped: () => void
  readonly installArmedUpdate: () => Promise<void>
  readonly exit: (code: number) => void
}

export function runWillQuitShutdown(deps: WillQuitShutdownDeps): Promise<void> | undefined {
  if (!deps.stopBackend && !deps.stopSsisHost && !deps.stopSsisRunner && !deps.stopScriptLang && !deps.stopScriptBuilds && !deps.stopRemoteHosts && !deps.stopRemoteWinForms) return undefined

  deps.preventDefault()
  deps.releaseSingleInstanceLock()

  const tasks: Promise<unknown>[] = []
  if (deps.stopBackend) tasks.push(Promise.resolve().then(() => deps.stopBackend!()))
  if (deps.stopSsisHost) tasks.push(Promise.resolve().then(() => deps.stopSsisHost!()))
  if (deps.stopSsisRunner) tasks.push(Promise.resolve().then(() => deps.stopSsisRunner!()))
  if (deps.stopScriptLang) tasks.push(Promise.resolve().then(() => deps.stopScriptLang!()))
  if (deps.stopScriptBuilds) tasks.push(Promise.resolve().then(() => deps.stopScriptBuilds!()))
  if (deps.stopRemoteHosts) tasks.push(Promise.resolve().then(() => deps.stopRemoteHosts!()))
  if (deps.stopRemoteWinForms) tasks.push(Promise.resolve().then(() => deps.stopRemoteWinForms!()))
  tasks.push(Promise.resolve().then(() => deps.flushWindowTracker()))

  return Promise.allSettled(tasks).then(async () => {
    deps.markStopped()
    try {
      await deps.installArmedUpdate()
    } finally {
      deps.exit(0)
    }
  })
}
