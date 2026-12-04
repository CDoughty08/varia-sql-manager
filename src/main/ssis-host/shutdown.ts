/**
 * Coordinates unconditional sidecar shutdown during Electron's `will-quit` before `installArmedUpdate()` (`Varia.Updater.exe swap`).
 * Stops `ssisHost` unconditionally EVEN WHEN `backendStopped || !backend`, so no locked `Varia.SsisHost.exe` blocks updates or outlives the app.
 */
export interface WillQuitShutdownDeps {
  readonly stopBackend?: () => Promise<unknown>
  readonly stopSsisHost?: () => Promise<unknown>
  readonly preventDefault: () => void
  readonly releaseSingleInstanceLock: () => void
  readonly flushWindowTracker: () => Promise<unknown>
  readonly markStopped: () => void
  readonly installArmedUpdate: () => Promise<void>
  readonly exit: (code: number) => void
}

export function runWillQuitShutdown(deps: WillQuitShutdownDeps): Promise<void> | undefined {
  if (!deps.stopBackend && !deps.stopSsisHost) return undefined

  deps.preventDefault()
  deps.releaseSingleInstanceLock()

  const tasks: Promise<unknown>[] = []
  if (deps.stopBackend) tasks.push(deps.stopBackend())
  if (deps.stopSsisHost) tasks.push(deps.stopSsisHost())
  tasks.push(deps.flushWindowTracker())

  return Promise.all(tasks).finally(async () => {
    deps.markStopped()
    await deps.installArmedUpdate()
    deps.exit(0)
  }).then(() => undefined)
}
