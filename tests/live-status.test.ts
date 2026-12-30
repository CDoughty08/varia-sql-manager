import { describe, expect, it } from 'vitest'
import type { LiveProbeSnapshot, LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatInterval, formatUpdated, liveIndicator, pillStatus } from '../src/renderer/src/live/status'
import { liveLabel, liveNote } from '../src/renderer/src/kit/format'
import { LivePill } from '../src/renderer/src/kit/LivePill'
import { explorerLiveHealth, explorerLiveWords } from '../src/renderer/src/explorer/explorer-live'

const now = 1_800_000_000_000
const probe = (patch: Partial<LiveProbeSnapshot> = {}): LiveProbeSnapshot => ({ state: 'fresh', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt: now - 1500, ...patch })
const snapshot = (patch: Partial<LiveSnapshot> = {}, probes: Record<string, LiveProbeSnapshot> = { a: probe() }): LiveSnapshot => ({ status: 'live', probes, connectionId: 'c', ...patch })

describe('live indicator', () => {
  it('formats intervals and ages as the pills say them', () => {
    expect([500, 1000, 2000, 2500, 30_000, 60_000, 90_000, 300_000, 3_600_000, 5_400_000].map(formatInterval)).toEqual(['500 ms', '1 s', '2 s', '2.5 s', '30 s', '1 min', '90 s', '5 min', '1 h', '1 h 30 min'])
    expect([now - 400, now - 1000, now - 12_900, now - 61_000, now - 3 * 3_600_000, now + 5000].map(at => formatUpdated(at, now))).toEqual(['Updated just now', 'Updated 1 s ago', 'Updated 12 s ago', 'Updated 1 min ago', 'Updated 3 h ago', 'Updated just now'])
  })

  it('says Live with the shortest running interval, and when it last updated', () => {
    expect(liveIndicator(snapshot({}, { a: probe(), b: probe({ intervalMs: 5000, effectiveIntervalMs: 5000, lastSampleAt: now - 400 }), c: probe({ state: 'paused', intervalMs: 1000, effectiveIntervalMs: 1000 }) }), now))
      .toEqual({ tone: 'live', label: 'Live · every 2 s', detail: 'Updated just now' })
    expect(liveIndicator(snapshot({}, { a: probe({ lastSampleAt: undefined }) }), now)).toEqual({ tone: 'live', label: 'Live · every 2 s' })
    // Only the probes a view shows count.
    expect(liveIndicator(snapshot({}, { a: probe(), b: probe({ state: 'stale' }) }), now, ['a' as never]).tone).toBe('live')
  })

  it('says Slowed when the backend backed off, and stale with the reason when a probe fails or falls behind', () => {
    expect(liveIndicator(snapshot({}, { a: probe({ effectiveIntervalMs: 4000 }) }), now)).toEqual({ tone: 'slowed', label: 'Slowed to 4 s', detail: 'Updated 1 s ago' })
    expect(liveIndicator(snapshot({}, { a: probe({ state: 'stale', lastSampleAt: now - 12_000 }) }), now)).toEqual({ tone: 'stale', label: 'Live', detail: 'Updated 12 s ago' })
    const blocked = probe({ state: 'failing', error: { probe: 'debug.synthetic.table', code: 'BLOCKED', message: 'Blocked by a lock, retrying in 4 s.', retryInMs: 4000, terminal: false } })
    expect(liveIndicator(snapshot({}, { a: blocked }), now)).toEqual({ tone: 'stale', label: 'Live', detail: 'Updated 1 s ago · Blocked by a lock, retrying in 4 s.' })
    expect(liveIndicator(snapshot({}, { a: probe({ state: 'stale', lastSampleAt: undefined }) }), now).detail).toBe('Waiting for the first sample')
  })

  it('adds the reason a running view\'s last change was refused, so a refused pause never reads as a quiet Live or Paused', () => {
    const error = { code: 'TOO_MANY_REQUESTS' as const, message: 'Too many pending backend requests.' }
    expect(liveIndicator(snapshot({ error }), now)).toEqual({ tone: 'live', label: 'Live · every 2 s', detail: 'Updated 1 s ago · Too many pending backend requests.' })
    expect(liveIndicator(snapshot({ error }, { a: probe({ lastSampleAt: undefined }) }), now)).toEqual({ tone: 'live', label: 'Live · every 2 s', detail: 'Too many pending backend requests.' })
    expect(liveIndicator(snapshot({ error }, { a: probe({ effectiveIntervalMs: 4000 }) }), now).detail).toBe('Updated 1 s ago · Too many pending backend requests.')
    expect(liveIndicator(snapshot({ error }, { a: probe({ state: 'stale' }) }), now).detail).toBe('Updated 1 s ago · Too many pending backend requests.')
    expect(liveIndicator(snapshot({ error, hiddenMode: 'statusOnly' }), now).detail).toBe('Updated 1 s ago · Too many pending backend requests.')
    // A refused resume: paused, but by nobody's wish.
    expect(liveIndicator(snapshot({ status: 'paused', error }), now)).toEqual({ tone: 'paused', label: 'Paused', detail: 'Updated 1 s ago · Too many pending backend requests.' })
    expect(liveIndicator(snapshot({ status: 'paused', pausedBy: 'hidden', error }), now).label).toBe('Paused while hidden')
  })

  it('says why a view is not live', () => {
    expect(liveIndicator(snapshot({ status: 'connecting' }, { a: probe({ lastSampleAt: undefined }) }), now)).toEqual({ tone: 'connecting', label: 'Connecting' })
    expect(liveIndicator(snapshot({ status: 'paused', pausedBy: 'user' }), now)).toEqual({ tone: 'paused', label: 'Paused', detail: 'Updated 1 s ago' })
    expect(liveIndicator(snapshot({ status: 'paused', pausedBy: 'hidden' }), now).label).toBe('Paused while hidden')
    expect(liveIndicator(snapshot({ status: 'dormant', pausedBy: 'hidden' }), now).label).toBe('Paused while hidden')
    expect(liveIndicator(snapshot({ hiddenMode: 'statusOnly' }, { a: probe({ effectiveIntervalMs: 30_000 }), t: probe({ state: 'paused' }) }), now)).toEqual({ tone: 'paused', label: 'Hidden · status every 30 s', detail: 'Updated 1 s ago' })
    expect(liveIndicator(snapshot({ status: 'lost', error: { code: 'BACKEND_LOST', message: 'The SQL backend restarted.' } }), now)).toEqual({ tone: 'lost', label: 'Connection lost', detail: 'The SQL backend restarted.' })
    expect(liveIndicator(snapshot({ status: 'ended', ended: { ended: 'disconnected', ticks: 1, elapsedMs: 1 } }), now)).toEqual({ tone: 'ended', label: 'Disconnected', detail: 'Updated 1 s ago' })
    expect(liveIndicator(snapshot({ status: 'ended', ended: { ended: 'sourceEnded', ticks: 1, elapsedMs: 1 } }), now).label).toBe('Finished')
    expect(liveIndicator(snapshot({ status: 'ended', error: { code: 'TOO_MANY_REQUESTS', message: 'Too many live views are open in this window. Close one and retry.' } }, { a: probe({ lastSampleAt: undefined }) }), now))
      .toEqual({ tone: 'ended', label: 'Stopped', detail: 'Too many live views are open in this window. Close one and retry.' })
  })

  it('says a view waits for a live slot, and why a shared server reads more slowly, in the pill and its tooltip', () => {
    expect(liveIndicator(snapshot({ status: 'dormant', waiting: true }), now).label).toBe('Waiting for a live slot')
    const waiting = pillStatus(snapshot({ status: 'dormant', waiting: true }))!
    expect(liveLabel(waiting)).toBe('Waiting for a live slot')
    expect(liveNote(waiting)).toBe('Every live slot is taken. This view starts by itself when another live view closes or stops.')
    expect(liveLabel(pillStatus(snapshot({ status: 'dormant' }))!)).toBe('Stopped while hidden')
    const shared = pillStatus(snapshot({ shared: 12 }, { a: probe({ effectiveIntervalMs: 5000 }) }))!
    expect(shared).toMatchObject({ state: 'slowed', effectiveMs: 5000, shared: 12 })
    expect(liveNote(shared)).toBe('Asked every 2 s; updating about every 5 s.\n12 live views share this server, so they read in turn. Pause or close live views you are not using to speed them up.')
    // Slowed by the server alone, or live: no note.
    expect(liveNote(pillStatus(snapshot({}, { a: probe({ effectiveIntervalMs: 5000 }) }))!)).toBeUndefined()
    expect(liveNote(pillStatus(snapshot())!)).toBeUndefined()
    expect(renderToStaticMarkup(createElement(LivePill, shared))).toContain('title="Asked every 2 s; updating about every 5 s.')
    expect(renderToStaticMarkup(createElement(LivePill, pillStatus(snapshot())!))).not.toContain('title=')
  })
})

describe("Object Explorer's live health (footer)", () => {
  const view = (ownerKey: string, patch: Partial<LiveSnapshot> = {}, probes?: Record<string, LiveProbeSnapshot>, connectionId = 'c') => ({ ownerKey, connectionId, snapshot: snapshot(patch, probes) })
  it("says nothing while Object Explorer's views keep up, and ignores other views", () => {
    expect(explorerLiveHealth([view('explorer:status'), view('document:1', { status: 'dormant', waiting: true })])).toBeUndefined()
    expect(explorerLiveHealth([view('activity:1', {}, { a: probe({ effectiveIntervalMs: 8000 }) })])).toBeUndefined()
  })
  it('describes and ranks a slowdown against the interval actually requested in the background', () => {
    const background = view('explorer:agent.jobs', {}, { a: probe({ intervalMs: 10_000, requestedIntervalMs: 30_000, effectiveIntervalMs: 45_000 }) })
    const foreground = view('explorer:status', {}, { b: probe({ intervalMs: 10_000, effectiveIntervalMs: 20_000 }) })
    expect(explorerLiveHealth([background])).toEqual({ state: 'slowed', intervalMs: 30_000, effectiveMs: 45_000 })
    expect(explorerLiveHealth([background, foreground])).toEqual({ state: 'slowed', intervalMs: 10_000, effectiveMs: 20_000 })
  })
  it('says waiting over slowed, since its oldest newest sample, and slowed by the worst ratio, per connection', () => {
    const slowed = view('explorer:agent.jobs', { shared: 12 }, { a: probe({ effectiveIntervalMs: 6000 }), b: probe({ intervalMs: 10_000, effectiveIntervalMs: 12_000 }) })
    expect(explorerLiveHealth([slowed])).toEqual({ state: 'slowed', intervalMs: 2000, effectiveMs: 6000, shared: 12 })
    const waiting = view('explorer:agent.tree', { status: 'dormant', waiting: true }, { a: probe({ lastSampleAt: now - 9000 }), b: probe({ lastSampleAt: now - 4000 }) })
    expect(explorerLiveHealth([slowed, waiting])).toEqual({ state: 'waiting', since: now - 4000 })
    expect(explorerLiveHealth([slowed, waiting], 'other')).toBeUndefined()
    expect(explorerLiveHealth([view('explorer:x', { status: 'dormant', waiting: true }, {})])).toEqual({ state: 'waiting' })
  })
  it('words the footer, short when narrow, with a tooltip that says why and what helps', () => {
    const slowed = explorerLiveWords({ state: 'slowed', intervalMs: 2000, effectiveMs: 6000, shared: 12 }, 'sql01', false)
    expect(slowed.label).toBe('Live status slowed to 6 s')
    expect(slowed.title).toBe('Live status in Object Explorer is updating about every 6 s instead of every 2 s: 12 live views share sql01, so they read in turn.\nPause or close live views you are not using to speed them up.')
    expect(explorerLiveWords({ state: 'slowed', intervalMs: 2000, effectiveMs: 6000 }, undefined, true)).toMatchObject({ label: 'Slowed to 6 s', title: expect.stringContaining('The server is busy') })
    const since = new Date(2026, 10, 30, 14, 2, 7).getTime()
    const waiting = explorerLiveWords({ state: 'waiting', since }, 'sql01', true)
    expect(waiting.label).toBe('Live status waiting')
    expect(waiting.title).toContain('Faded chips show what was true at 14:02:07.')
    expect(explorerLiveWords({ state: 'waiting' }, 'sql01', false).title).not.toContain('Faded')
  })
})
