import type { BackendState, IndexChangedEvent } from '../shared/contracts'
import { indexChangedEventSchema } from './validation'

export interface IndexChangedForward {
  /** The backend as main sees it now. */
  state(): BackendState
  /** Sends a validated event to the main window (`varia:index-changed`), whose renderer popouts and dialog windows share. */
  send(event: IndexChangedEvent): void
}

/**
 * Main's branch of `onGlobalEvent` for explorer.index.changed (docs/ipc.md, Global index events): a strict schema, then the
 * main window on a channel of its own, never the results port (its worker can restart and lose an edge) and never the memory
 * events' keep-latest replay (an edge is not a sample). As memory events are, an event is dropped unless it comes from the
 * backend generation main runs now; a later generation re-runs diagnostics and clears hydrate's records anyway. Only the
 * known fields cross, stamped with that generation. Returns whether the event was an explorer.index.changed, sent or
 * dropped, so the caller looks no further.
 */
export function forwardIndexChanged(event: unknown, generation: number, forward: IndexChangedForward): boolean {
  if (typeof event !== 'object' || event === null || (event as { type?: unknown }).type !== 'explorer.index.changed') return false
  const parsed = indexChangedEventSchema.safeParse(event)
  if (!parsed.success) return true
  const state = forward.state()
  if (!('generation' in state) || state.generation !== generation || state.status === 'restarting') return true
  const value = parsed.data
  const head = { connectionId: value.connectionId, generation, sequence: value.sequence }
  const truncated = 'truncated' in value && value.truncated ? { truncated: true as const } : {}
  switch (value.reason) {
    case 'attached':
      forward.send({ ...head, reason: 'attached', ...value.databases ? { databases: [...value.databases] } : {}, ...value.datasets ? { datasets: value.datasets.map(({ project, dataset }) => ({ project, dataset })) } : {}, ...truncated })
      break
    case 'evicted':
      forward.send({ ...head, reason: 'evicted', targets: value.targets.map(({ project, dataset, name }) => ({ project, dataset, name })), ...truncated })
      break
    case 'invalidated':
      forward.send({ ...head, reason: 'invalidated' })
      break
  }
  return true
}
