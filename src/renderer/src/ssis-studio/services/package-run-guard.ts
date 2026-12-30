import { promptLimits } from '../../../../shared/actions/prompts'
import type { SsisStopExecutionResult } from '../../../../shared/ssis-studio/execution'
import type { SsisExecutionEventReducer } from './execution-reducer'
import { isExecutionActive, unwrap, type SsisServiceHost } from './types'

export interface PendingLaunch {
  readonly previousRunId?: string
  cancelled: boolean
  handledRunId?: string
}

/** Keeps one package addressable while its tab, its Explorer row and the host may change independently. */
export class SsisPackageRunGuard {
  private readonly launches = new Map<string, { state: PendingLaunch; reply: Promise<unknown> }>()
  private readonly closing = new Set<ReadonlySet<string>>()
  private readonly changingPackages = new Set<string>()
  private readonly stops = new Map<string, Promise<SsisStopExecutionResult>>()
  private stopError?: { readonly runId: string; readonly message: string }

  constructor(
    private readonly host: SsisServiceHost,
    private readonly reducer: SsisExecutionEventReducer,
    private readonly packageDisplayName: (packageId: string) => string
  ) {}

  async whileClosing(packages: ReadonlySet<string>, close: () => Promise<void>): Promise<void> {
    this.closing.add(packages)
    try { await close() } finally { this.closing.delete(packages) }
  }

  *pendingStarts(): Iterable<string> {
    const entries = this.host.getSnapshot().executionsByPackage
    for (const [id, { state }] of this.launches) {
      // A new run already represented by events is counted by its actual status.
      if (!state.cancelled && (!entries[id] || entries[id].runId === state.previousRunId)) yield id
    }
  }

  cancelStarts(packages: ReadonlySet<string> | null, stoppingActive = false): void {
    const entries = this.host.getSnapshot().executionsByPackage
    for (const [id, { state }] of this.launches) {
      if (packages && !packages.has(id)) continue
      state.cancelled = true
      const run = entries[id]
      if (run && run.runId !== state.previousRunId && (stoppingActive || !isExecutionActive(run))) {
        state.handledRunId = run.runId
      }
    }
  }

  async start<T>(packageId: string, begin: (state: PendingLaunch) => Promise<T>): Promise<T> {
    for (const packages of this.closing) {
      if (packages.has(packageId)) throw new Error('Wait for the solution to finish closing before starting a run.')
    }
    if (this.changingPackages.has(packageId)) throw new Error('Wait for the package change to finish before starting a run.')
    if (this.launches.has(packageId)) throw new Error('A run is already starting for this package.')
    const state = { cancelled: false, previousRunId: this.host.getSnapshot().executionsByPackage[packageId]?.runId }
    const reply = begin(state)
    this.launches.set(packageId, { state, reply })
    try { return await reply } finally { this.launches.delete(packageId) }
  }

  /** A rename or delete would remove the only Explorer row that can stop a background run. */
  canChangePackageIdentity(packageId: string): boolean {
    return !this.changingPackages.has(packageId) && !this.launches.has(packageId)
      && !isExecutionActive(this.host.getSnapshot().executionsByPackage[packageId])
  }

  async changePackageIdentity<T>(packageId: string, blocked: T, change: () => Promise<T>): Promise<T> {
    if (!this.canChangePackageIdentity(packageId)) {
      this.host.patch({ error: this.changingPackages.has(packageId)
        ? 'Wait for the current package change to finish.'
        : 'Stop the package in Solution Explorer before renaming or deleting it.' })
      return blocked
    }
    this.changingPackages.add(packageId)
    try { return await change() } finally { this.changingPackages.delete(packageId) }
  }

  /** A closing tab must wait for a launch whose run id has not reached the renderer yet. */
  confirmPackageRunClose(packageId: string): Promise<boolean> | undefined {
    const launch = this.launches.get(packageId)
    if (launch) return launch.reply.then(() => this.askAboutRun(packageId))
    if (isExecutionActive(this.host.getSnapshot().executionsByPackage[packageId])) return this.askAboutRun(packageId)
    return undefined
  }

  private async askAboutRun(packageId: string): Promise<boolean> {
    if (this.host.isDisposed() || this.launches.has(packageId)) return false
    const run = this.host.getSnapshot().executionsByPackage[packageId]
    if (!run || !isExecutionActive(run)) return true
    if (!this.host.api.confirmAction) return false
    const name = (run.packageName || this.packageDisplayName(packageId)).slice(0, promptLimits.tabName).replace(/[\uD800-\uDBFF]$/, '') || 'Package'
    const answer = unwrap(await this.host.api.confirmAction({ prompt: 'ssisCloseRunningTab', facts: { name } }))
    if (this.host.isDisposed() || (answer !== 'stop' && answer !== 'keepRunning')) return false
    const current = this.host.getSnapshot().executionsByPackage[packageId]
    if (this.launches.has(packageId) || current?.runId !== run.runId) return false
    return answer === 'keepRunning' || !isExecutionActive(current) || this.stopPackageRun(packageId, run.runId)
  }

  /** The menu or question can outlive the run it described. Never stop its replacement. */
  async stopPackageRun(packageId: string, runId: string): Promise<boolean> {
    const run = this.host.getSnapshot().executionsByPackage[packageId]
    if (this.host.isDisposed() || run?.runId !== runId || !isExecutionActive(run)) return false
    try {
      if (!this.host.api.ssisStudio?.stopExecution) throw new Error('Stop is unavailable in this session.')
      const result = await this.stopLocalExecution(runId)
      if (this.host.isDisposed()) return false
      if (result.runId !== runId || (!result.stopped && result.found !== false)) throw new Error('Could not stop the package run.')
      // Read the last queued output before suppressing late events from the stopped run.
      this.settleStoppedRun(packageId, runId)
      this.reducer.rememberRunPackageTombstone(runId, packageId)
      if (this.stopError?.runId === runId) {
        if (this.host.getSnapshot().error === this.stopError.message) this.host.patch({ error: '' })
        this.stopError = undefined
      }
      return !this.launches.has(packageId) && this.host.getSnapshot().executionsByPackage[packageId]?.runId === runId
    } catch (error) {
      if (this.host.isDisposed()) return false
      const current = this.host.getSnapshot().executionsByPackage[packageId]
      if (current?.runId === runId && isExecutionActive(current)) {
        const message = error instanceof Error ? error.message : 'Could not stop the package run.'
        this.stopError = { runId, message }
        this.host.patch({ error: message })
      }
      return false
    }
  }

  /**
   * Ends a stopped run whose own completion has not come, as its package can stay open: Varia only turned SSIS Studio off, or
   * closing the solution failed. A stop that failed is no proof that the run ended, so that run goes on until it completes.
   */
  settleStoppedRun(packageId: string, runId: string): void {
    if (this.host.isDisposed()) return
    const settled = this.reducer.cancelStoppedRun(this.host.getSnapshot(), packageId, runId)
    if (settled) this.host.patch({ executionsByPackage: settled.executionsByPackage, perfByPackage: settled.perfByPackage })
  }

  async stopLocalExecution(runId: string): Promise<SsisStopExecutionResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.stopExecution) return { runId, stopped: false, found: false }
    // Explorer, the tab close question and the run bar can all ask to stop the same host.
    const pending = this.stops.get(runId)
    if (pending) return pending
    const stop = ssis.stopExecution({ runId }).then(result => unwrap(result))
    this.stops.set(runId, stop)
    try { return await stop } finally { this.stops.delete(runId) }
  }
}
