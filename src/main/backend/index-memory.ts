import type { BackendMethods, BackendState } from '../../shared/contracts'
import { objectSearchLimits } from '../../shared/explorer/search'
import { indexMemoryLimitSchema } from '../validation'

type LimitParams = BackendMethods['explorer.index.setMemoryLimit']['params']

/** The params for Tools › Options' index memory limit as the setting holds it: whole MiB clamped to
 *  `[objectSearchLimits.memoryMiB.min, objectSearchLimits.memoryMiB.max]`, defaulting to `default` (512 MiB) for any
 *  non-integer or value below the minimum. */
export function indexMemoryLimitParams(limitMiB: unknown): LimitParams {
  const { min, max, default: fallback } = objectSearchLimits.memoryMiB
  const value = typeof limitMiB === 'number' && Number.isInteger(limitMiB) && limitMiB >= min ? Math.min(limitMiB, max) : fallback
  return indexMemoryLimitSchema.parse({ limitMiB: value })
}

/** Stamps main's authoritative index memory limit onto an `explorer.index` request so a stale value from the renderer
 *  (e.g. captured before an async bulk cost prompt or racing a settings change) never reverts `explorer.index.setMemoryLimit`. */
export function stampIndexMemoryLimit<T extends Record<string, unknown>>(params: T, limitMiB: unknown): T & { memoryLimitMiB: number } {
  return { ...params, memoryLimitMiB: indexMemoryLimitParams(limitMiB).limitMiB }
}

export interface IndexMemoryLimitDeps {
  /** The supervisor's request, bound to one generation so a later one is never sent another's figure. */
  request(params: LimitParams, generation: number): Promise<unknown>
  onState(listener: (state: BackendState) => void): () => void
  /** The setting's current value (`objectExplorer.search.memoryLimitMiB`). */
  read(): unknown
}

/** Applies Tools › Options' index memory limit to the running backend (explorer.index.setMemoryLimit) when the setting
 *  changes and as each backend generation becomes ready. One request is in flight at a time, so a later value never
 *  arrives before an earlier one; a value is sent again only when it differs from the last one the generation applied.
 *  A failure is a value: a value set while it was in flight is still sent, and otherwise the next change, the
 *  generation's recovery from unresponsive, or the next launch sends again (a new request each time; none is re-sent). */
export class IndexMemoryLimit {
  private generation: number | undefined
  private applied: number | undefined
  private sending = false
  private disposed = false
  private readonly unsubscribe: () => void

  constructor(private readonly deps: IndexMemoryLimitDeps) {
    this.unsubscribe = deps.onState(state => {
      if (state.status === 'ready') {
        // Ready again after unresponsive: a value whose request failed meanwhile is sent now.
        if (state.generation === this.generation) return void this.flush()
        this.generation = state.generation
        this.applied = undefined
        void this.flush()
      } else if (state.status !== 'unresponsive') this.generation = undefined
    })
  }

  /** The settings changed: sends the limit if it differs from what the ready generation applied. */
  settingsChanged(): void { void this.flush() }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
  }

  private async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      for (;;) {
        const generation = this.generation
        const params = indexMemoryLimitParams(this.deps.read())
        if (this.disposed || generation === undefined || params.limitMiB === this.applied) return
        const sent = await this.deps.request(params, generation).then(() => true, () => false)
        // A generation that went meanwhile is the next one's to apply.
        if (this.generation !== generation) continue
        if (sent) this.applied = params.limitMiB
        // A failure waits for the next change or recovery, unless a newer value was set while it was in flight.
        else if (indexMemoryLimitParams(this.deps.read()).limitMiB === params.limitMiB) return
      }
    } finally {
      this.sending = false
    }
  }
}
