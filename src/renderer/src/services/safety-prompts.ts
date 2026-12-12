import type { ProviderId } from '../../../shared/providers'
import type { ClassifiedStatement } from '../../../shared/safety/guardrails'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export interface SafetyTargetFlaggedGroup {
  readonly targetKey?: string
  readonly label: string
  readonly environment?: string
  readonly database?: string
  readonly provider: ProviderId
  readonly statements: readonly ClassifiedStatement[]
}

export interface SafetyPromptRequest {
  readonly tabId: string
  readonly groups: readonly SafetyTargetFlaggedGroup[]
  readonly requireTypedName?: string
}

export interface PendingSafetyPrompt {
  readonly id: number
  readonly request: SafetyPromptRequest
}

interface QueuedSafetyPrompt extends PendingSafetyPrompt {
  readonly resolve: (run: boolean) => void
  readonly stillValid?: () => boolean
}

const safeCheck = (check: () => boolean) => { try { return check() } catch { return true } }

/**
 * FIFO modal queue for the Environment-Aware Safety Guardrail confirmation dialog (`SafetyGuardDialog`).
 */
export class SafetyPromptService extends SnapshotStore<{ readonly pending?: PendingSafetyPrompt }> implements Disposable {
  private readonly queue: QueuedSafetyPrompt[] = []
  private next = 0
  private disposed = false

  constructor() { super({}) }

  ask(request: SafetyPromptRequest, signal?: AbortSignal, stillValid?: () => boolean): Promise<boolean> {
    if (this.disposed || signal?.aborted) return Promise.resolve(false)
    return new Promise(resolve => {
      const item: QueuedSafetyPrompt = { id: ++this.next, request, resolve, ...stillValid ? { stillValid } : {} }
      signal?.addEventListener('abort', () => this.settle(item, false), { once: true })
      this.queue.push(item)
      this.show()
    })
  }

  answer(id: number, run: boolean): boolean {
    const head = this.queue[0]
    if (!head || head.id !== id) return false
    this.settle(head, run)
    return true
  }

  cancel(id: number): boolean {
    return this.answer(id, false)
  }

  headStillValid(): boolean {
    const head = this.queue[0]
    return !!head && (!head.stillValid || safeCheck(head.stillValid))
  }

  revalidate(): void {
    const head = this.queue[0]
    if (!head || !head.stillValid || safeCheck(head.stillValid)) return
    this.queue.shift()
    head.resolve(false)
    this.show()
  }

  private settle(item: QueuedSafetyPrompt, run: boolean): void {
    const index = this.queue.indexOf(item)
    if (index < 0) return
    this.queue.splice(index, 1)
    item.resolve(run)
    this.show()
  }

  private show(): void {
    const shownId = this.getSnapshot().pending?.id
    if (shownId !== undefined && this.queue[0]?.id === shownId) return
    let head = this.queue[0]
    while (head && head.id !== shownId && head.stillValid && !safeCheck(head.stillValid)) {
      this.queue.shift()
      head.resolve(false)
      head = this.queue[0]
    }
    if (!head) {
      if (shownId !== undefined) this.publish({})
      return
    }
    if (head.id === shownId) return
    this.publish({ pending: { id: head.id, request: head.request } })
  }

  dispose(): void {
    this.disposed = true
    while (this.queue.length) this.queue.shift()?.resolve(false)
    if (this.getSnapshot().pending !== undefined) this.publish({})
  }
}
