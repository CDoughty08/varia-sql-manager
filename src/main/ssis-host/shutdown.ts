/**
 * Coordinates unconditional sidecar shutdown during Electron's `will-quit` before `installArmedUpdate()` (`Varia.Updater.exe swap`).
 * Stops `ssisHost` unconditionally EVEN WHEN `backendStopped || !backend`, and uses `Promise.allSettled` so a failure in
 * another cleanup task never lets `installArmedUpdate()` race ahead of `stopSsisHost()` or leak an unhandled rejection.
 */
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
