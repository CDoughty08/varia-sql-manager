import { agentLimits } from '../../../shared/agent/catalog'

/** Retain at most one full batch of displaced identities per workload. No result data or stale status. */
export const watchOverflowLimit = agentLimits.startJobs

export interface WatchIdentity {
  readonly key: string
  readonly connectionId: string
  readonly server: string
  readonly generation?: number
  readonly targetId?: string
}

export function watchIdentity({ key, connectionId, server, generation, targetId }: WatchIdentity): WatchIdentity {
  return { key, connectionId, server, generation, targetId }
}
