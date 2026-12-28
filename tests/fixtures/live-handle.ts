// A LiveService stand-in for the services that own live views: `open` returns handles that record what their owner asks
// (args, probe settings, pause, refresh) and let a test set the view's snapshot and deliver ticks.
import { vi } from 'vitest'
import type { LiveArgs } from '../../src/shared/live/schema'
import type { LiveProbeId, LiveSourceId } from '../../src/shared/live/catalog'
import type { AppliedTick, LiveHandle, LiveOwner, LiveProbeOptions, LiveSnapshot, LiveSpec, LiveTable } from '../../src/renderer/src/live/LiveService'

export interface FakeLiveHandle extends LiveHandle {
  readonly spec: LiveSpec
  readonly owner: LiveOwner
  readonly args: LiveArgs[]
  readonly probes: { readonly probe: LiveProbeId; readonly patch: LiveProbeOptions }[]
  readonly paused: boolean[]
  refreshes: number
  disposed: boolean
  /** When true, `deliver()` does not auto-advance `appliedSeq` or `sampledSeq` (lets tests simulate stale in-flight samples). */
  holdArgsApplied: boolean
  /** Explicitly sets `appliedSeq` for a probe (simulating backend ack of cleared filters/args). */
  applyArgs(probe: LiveProbeId, seq?: number): void
  /** The backend's word on the args in force: only the probe's next read answers them, or rows it holds do. */
  argsWait(probe: LiveProbeId, waits: boolean): void
  /** Replaces the view's snapshot and tells its subscribers. */
  set(snapshot: Partial<LiveSnapshot>): void
  /** Delivers a tick to `onTick` listeners, as the service does before it acknowledges one. */
  deliver(tick: AppliedTick['tick']): void
  tables: Map<string, LiveTable>
}

export function fakeLiveHandle(spec: LiveSpec, owner: LiveOwner): FakeLiveHandle {
  const listeners = new Set<() => void>(), ticks = new Set<(tick: AppliedTick) => void>()
  let snapshot: LiveSnapshot = { status: 'connecting', probes: {}, connectionId: spec.connectionId }
  let argsSeq = 0
  const applied = new Map<LiveProbeId, number>(), sampled = new Map<LiveProbeId, number>()
  const handle: FakeLiveHandle = {
    id: crypto.randomUUID(), source: spec.source as LiveSourceId, ownerKey: owner.key, spec, owner, args: [], probes: [], paused: [], refreshes: 0, disposed: false, holdArgsApplied: false, tables: new Map(),
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: next => { snapshot = { ...snapshot, ...next }; for (const listener of [...listeners]) listener() },
    applyArgs: (probe, seq = argsSeq) => { applied.set(probe, seq) },
    argsWait: (probe, waits) => {
      const { argsWait: _before, ...rest } = snapshot.probes[probe] ?? { state: 'paused', intervalMs: 5000, effectiveIntervalMs: 5000 }
      handle.set({ probes: { ...snapshot.probes, [probe]: { ...rest, ...waits ? { argsWait: true as const } : {} } } })
    },
    deliver: tick => {
      if (!handle.holdArgsApplied) {
        for (const sample of tick.samples) { applied.set(sample.probe, argsSeq); if (!sample.resorted) sampled.set(sample.probe, argsSeq) }
      }
      for (const listener of [...ticks]) listener({ subscriptionId: snapshot.subscriptionId ?? 'sub', tick })
    },
    setProbe: (probe, patch) => {
      handle.probes.push({ probe, patch })
      if ('view' in patch || 'filter' in patch) argsSeq++
    },
    setArgs: (args, options) => {
      handle.args.push(args)
      argsSeq++
      if (options?.refresh) handle.refreshes++
    },
    setUserPaused: paused => { handle.paused.push(paused); handle.set(paused ? { status: 'paused', pausedBy: 'user' } : { status: 'live', pausedBy: undefined }) },
    refresh: () => { handle.refreshes++ },
    probeOptions: () => undefined,
    track: vi.fn(),
    ring: () => undefined,
    table: (probe, index = 0) => handle.tables.get(`${probe}:${index}`),
    argsState: probe => ({ seq: argsSeq, appliedSeq: applied.get(probe) ?? 0 }),
    sampledSeq: probe => sampled.get(probe) ?? 0,
    onTick: listener => { ticks.add(listener); return { dispose: () => { ticks.delete(listener) } } },
    onRings: () => ({ dispose: () => {} }),
    dispose: () => { handle.disposed = true }
  }
  return handle
}

/** `LiveService.open` for a service under test: every handle it made, newest last. */
export function fakeLive() {
  const handles: FakeLiveHandle[] = []
  // getSnapshot, subscribe and get: what Object Explorer's footer reads (explorer-live.ts), with no views of its own.
  return { handles, getSnapshot: () => ({ handles: [] }), subscribe: () => () => {}, get: () => undefined, open: vi.fn((spec: LiveSpec, owner: LiveOwner) => { const handle = fakeLiveHandle(spec, owner); handles.push(handle); return handle as LiveHandle }) }
}
