// How Object Explorer's own live views keep up (docs/object-explorer.md, Live status): its footer says when they are
// slowed because their server's live views read in turn, or waiting for a free live slot, so chips never go quiet without
// a word. Read from LiveService's views, never by a timer of its own.
import { useSyncExternalStore } from 'react'
import { formatInterval } from '../live/status'
import type { LiveHandle, LiveService, LiveSnapshot } from '../live/LiveService'

/** What the footer says: nothing while every view keeps up. */
export type ExplorerLiveHealth =
  | { readonly state: 'waiting'; readonly since?: number }
  | { readonly state: 'slowed'; readonly intervalMs: number; readonly effectiveMs: number; readonly shared?: number }

/** Object Explorer's views own keys starting with this (ExplorerStatusService, AgentTreeLive, SsisTreeProbe, BigQuery). */
const explorerOwner = 'explorer:'

/**
 * The worst of a connection's Object Explorer views: waiting when one waits for a live slot (since its newest sample),
 * else slowed when one runs a probe slower than asked (the slowest, by how many times its interval), else nothing.
 */
export function explorerLiveHealth(views: readonly { readonly ownerKey: string; readonly connectionId: string; readonly snapshot: LiveSnapshot | undefined }[], connectionId?: string): ExplorerLiveHealth | undefined {
  let slowed: Extract<ExplorerLiveHealth, { state: 'slowed' }> | undefined
  let waiting: Extract<ExplorerLiveHealth, { state: 'waiting' }> | undefined
  for (const view of views) {
    if (!view.ownerKey.startsWith(explorerOwner) || (connectionId !== undefined && view.connectionId !== connectionId) || !view.snapshot) continue
    const snapshot = view.snapshot
    const probes = Object.values(snapshot.probes)
    if (snapshot.status === 'dormant' && snapshot.waiting) {
      const times = probes.flatMap(probe => probe.lastSampleAt === undefined ? [] : [probe.lastSampleAt])
      const since = times.length ? Math.max(...times) : undefined
      if (!waiting || (since !== undefined && (waiting.since === undefined || since < waiting.since))) waiting = since === undefined ? { state: 'waiting' } : { state: 'waiting', since }
      continue
    }
    if (snapshot.status !== 'live') continue
    for (const probe of probes) {
      // The last accepted interval can still be the one we requested while SQL Workbench was hidden.
      const intervalMs = probe.requestedIntervalMs ?? probe.intervalMs
      if (probe.state === 'paused' || probe.state === 'unavailable' || probe.effectiveIntervalMs <= intervalMs) continue
      if (!slowed || probe.effectiveIntervalMs / intervalMs > slowed.effectiveMs / slowed.intervalMs) {
        slowed = { state: 'slowed', intervalMs, effectiveMs: probe.effectiveIntervalMs, ...snapshot.shared ? { shared: snapshot.shared } : {} }
      }
    }
  }
  return waiting ?? slowed
}

/** The footer's words: short below 300 px, and a tooltip that says why and what helps. */
export function explorerLiveWords(health: ExplorerLiveHealth, server: string | undefined, narrow: boolean): { readonly label: string; readonly title: string } {
  const where = server ? ` ${server}` : ' this server'
  if (health.state === 'waiting') {
    const time = health.since === undefined ? undefined : new Date(health.since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    return {
      label: 'Live status waiting',
      title: `Live status in Object Explorer is waiting for a free slot: this window or this server already runs as many live views as it allows. It resumes by itself when a live view closes or stops.${time ? `\nFaded chips show what was true at ${time}.` : ''}`
    }
  }
  const every = formatInterval(health.effectiveMs)
  const share = health.shared ? `${health.shared.toLocaleString('en-US')} live views share${where}, so they read in turn.` : 'The server is busy, so it reads less often.'
  return {
    label: narrow ? `Slowed to ${every}` : `Live status slowed to ${every}`,
    title: `Live status in Object Explorer is updating about every ${every} instead of every ${formatInterval(health.intervalMs)}: ${share}\nPause or close live views you are not using to speed them up.`
  }
}

const noSubscription = () => () => {}

/** The health of a connection's Object Explorer views (all connections without one), re-read as LiveService changes. */
export function useExplorerLiveHealth(live: Pick<LiveService, 'getSnapshot' | 'subscribe' | 'get'> | undefined, connectionId: string | undefined): ExplorerLiveHealth | undefined {
  const read = (): string => {
    if (!live) return 'null'
    const views = live.getSnapshot().handles.map(handle => ({ ownerKey: handle.ownerKey, connectionId: handle.connectionId, snapshot: (live.get(handle.id) as LiveHandle | undefined)?.getSnapshot() }))
    return JSON.stringify(explorerLiveHealth(views, connectionId) ?? null)
  }
  // A string snapshot, so a tick that changes nothing the footer says renders nothing.
  const key = useSyncExternalStore(live ? live.subscribe.bind(live) : noSubscription, read)
  return JSON.parse(key) as ExplorerLiveHealth | null ?? undefined
}
