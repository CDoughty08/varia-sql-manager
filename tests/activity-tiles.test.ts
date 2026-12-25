import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { activityIntervalsSeconds, grantStatement, serverStatePermission, tileSpecs, unavailableMessage } from '../src/shared/activity/catalog'
import { liveProbes } from '../src/shared/live/catalog'
import { defaultSettings, settingDef, settingDefs } from '../src/shared/settings/catalog'
import { chartScaleOf, crossings, gridRows, latestValue, tileBrief, monitorFacts, monitorNotice, nextAnnouncement, lateNote, lateProbes, overviewNotice, seriesIndex, tileReading, tileReadings, tileTone, toneAnnouncement } from '../src/renderer/src/activity/tiles'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { MetricRing, scaledRing } from '../src/renderer/src/live/ring'
import { freshness, pillStatus } from '../src/renderer/src/live/status'
import InlineError from '../src/renderer/src/kit/InlineError'
import { computed } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

const overviewSeries = liveProbes['activity.overview'].series!.length
/** An overview ring with one sample: the named series set, the rest missing. */
function ring(values: Readonly<Record<string, number>>, samples = 1): MetricRing {
  const result = new MetricRing(16, overviewSeries)
  for (let sample = 0; sample < samples; sample++) {
    const row: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
    for (const [id, value] of Object.entries(values)) row[seriesIndex(id)] = value
    result.push(1_000 * (sample + 1), row)
  }
  return result
}
const tile = (caption: string) => tileSpecs.find(spec => spec.caption === caption)!

describe('Activity Monitor tiles', () => {
  it('read the newest sample in the tile\'s unit: bytes a second as MB/s, wait milliseconds a second as tasks', () => {
    const values = ring({ ioMegabytes: 3 * 1_048_576, waitingTasks: 2_100, cpuPercent: 34 })
    expect([latestValue(values, 'ioMegabytes'), latestValue(values, 'waitingTasks'), latestValue(values, 'cpuPercent')]).toEqual([3, 2.1, 34])
    // A rate's first sample has no value; a series the catalogue does not send has none either.
    expect([latestValue(values, 'batchRequests'), latestValue(values, 'nope'), latestValue(undefined, 'cpuPercent')].every(Number.isNaN)).toBe(true)
  })
  it('say each value with its unit and secondary figures, leaving out what has no value yet', () => {
    const values = ring({ cpuPercent: 34.4, schedulerDelay: 12, ioMegabytes: 18.4 * 1_048_576, readLatency: 3, writeLatency: 5.25, batchRequests: 1_284, runnablePerScheduler: 0.42 })
    const readings = tileReadings(values, defaultSettings)
    expect(readings[0]).toEqual({ caption: '% Processor Time', value: '34.4', unit: '%', context: 'Scheduler delay 12 ms/s', brief: '12 ms/s delay' })
    expect(readings[2]).toEqual({ caption: 'Database I/O', value: '18.4', unit: 'MB/s', context: 'Read latency 3 ms · Write latency 5.3 ms', brief: '5.3 ms write' })
    expect(readings[3]).toEqual({ caption: 'Batch Requests/sec', value: '1,284', unit: '/s' })
    expect(readings[6]).toEqual({ caption: 'CPU Pressure', value: '0.42', unit: 'per scheduler', drawnUnit: '/CPU' })
    // Before the first sample: no value, so the tile shows a dash.
    expect(tileReading(tileSpecs[1], undefined, defaultSettings)).toEqual({ caption: 'Waiting Tasks', unit: 'tasks' })
  })
  it('draw one figure whose number leads and stays short, however large it is', () => {
    const brief = (caption: string, values: Readonly<Record<string, number>>) => tileBrief(tile(caption), id => latestValue(ring(values), id))
    expect([brief('Blocked Sessions', { longestBlock: 41_200 }), brief('Blocked Sessions', { longestBlock: 11_111_000 }), brief('Memory Grants Pending', { pageLifeExpectancy: 5_400, deadlocks: 2 })])
      .toEqual(['41.2 s longest', '3.1 h longest', '1.5 h page life'])
    expect([brief('Database I/O', { readLatency: 9, writeLatency: 2 }), brief('Active Requests', { userSessions: 87, logins: 4 }), brief('Batch Requests/sec', { compilations: 123_456 })]).toEqual(['9 ms read', '87 sessions', '123K/s compiles'])
    expect(brief('Database I/O', {})).toBeUndefined()
    // Every tile with secondary figures has one to draw, its number first.
    for (const spec of tileSpecs) if (spec.secondary.length) expect(tileBrief(spec, () => 987_654), spec.caption).toMatch(/^[\d.,]{1,5}(K|M| ?[a-z])/)
  })
  it('take the worst threshold crossed, from the settings where a threshold has them', () => {
    const tone = (caption: string, values: Readonly<Record<string, number>>, settings = {}) => tileTone(tile(caption), id => latestValue(ring(values), id), { ...defaultSettings, ...settings })
    expect([tone('% Processor Time', { cpuPercent: 79 }), tone('% Processor Time', { cpuPercent: 80 }), tone('% Processor Time', { cpuPercent: 95 })]).toEqual([undefined, 'warning', 'critical'])
    expect(tone('% Processor Time', { cpuPercent: 85 }, { 'activityMonitor.cpuWarningPercent': 90 })).toBeUndefined()
    // The longest block counts only while sessions are blocked, against settings in seconds.
    expect([tone('Blocked Sessions', { blockedSessions: 1, longestBlock: 6_000 }), tone('Blocked Sessions', { blockedSessions: 0, longestBlock: 60_000 }), tone('Blocked Sessions', { blockedSessions: 2, longestBlock: 30_000 })])
      .toEqual(['warning', undefined, 'critical'])
    expect(tone('Blocked Sessions', { blockedSessions: 1, longestBlock: 6_000 }, { 'activityMonitor.blockedWarningSeconds': 10 })).toBeUndefined()
    expect([tone('Database I/O', { readLatency: 25 }), tone('Database I/O', { readLatency: 1, writeLatency: 50 }), tone('Database I/O', { readLatency: 60 }, { 'activityMonitor.fileLatencyErrorMs': 100 })]).toEqual(['warning', 'critical', 'warning'])
    expect([tone('CPU Pressure', { runnablePerScheduler: 1.2, workQueue: 0 }), tone('CPU Pressure', { runnablePerScheduler: 0.1, workQueue: 1 }), tone('Memory Grants Pending', { grantsPending: 1 })]).toEqual(['warning', 'critical', 'warning'])
    expect(tone('Waiting Tasks', { waitingTasks: 1e9 })).toBeUndefined()
    // An error bound below the warning one acts as the warning one, as in Data File I/O: 20 ms is under a 50 ms warning.
    const inverted = { 'activityMonitor.fileLatencyWarningMs': 50, 'activityMonitor.fileLatencyErrorMs': 10 }
    expect([tone('Database I/O', { readLatency: 20 }, inverted), tone('Database I/O', { readLatency: 50 }, inverted)]).toEqual([undefined, 'critical'])
  })
  it('announce a threshold once, as it is crossed upward', () => {
    expect(toneAnnouncement('% Processor Time', undefined, 'warning')).toBe('% Processor Time is above its warning threshold.')
    expect(toneAnnouncement('% Processor Time', 'warning', 'critical')).toBe('% Processor Time is above its critical threshold.')
    expect([toneAnnouncement('A', 'warning', 'warning'), toneAnnouncement('A', 'critical', 'warning'), toneAnnouncement('A', 'warning', undefined)]).toEqual([undefined, undefined, undefined])
  })
  it('chart each series in a unit its labels can say, CPU up to 100 %', () => {
    expect(chartScaleOf('waitingTasks')).toEqual({ scale: { unit: 'count' }, factor: 0.001 })
    expect(chartScaleOf('cpuPercent')).toEqual({ scale: { unit: 'percent', max: 100 }, factor: 1 })
    expect(chartScaleOf('ioMegabytes')).toEqual({ scale: { unit: 'bytesPerSecond' }, factor: 1 })
    expect(chartScaleOf('pageLifeExpectancy')).toEqual({ scale: { unit: 'seconds' }, factor: 1 })
  })
})

describe('scaled rings', () => {
  it('read the ring\'s values times the factor, with its own times, flags and revision, one view per ring and factor', () => {
    const source = ring({ waitingTasks: 2_000 }, 3), view = scaledRing(source, 0.001), index = seriesIndex('waitingTasks')
    expect([view.value(2, index), view.minMax(index, 0, 3), view.length, view.time(1), view.lastTime]).toEqual([2, [2, 2], 3, 2_000, 3_000])
    expect(scaledRing(source, 0.001)).toBe(view)
    expect(scaledRing(source, 1)).toBe(source)
    const revision = view.revision
    source.push(4_000, Array.from({ length: overviewSeries }, () => 500))
    expect([view.revision > revision, view.value(3, index)]).toEqual([true, 0.5])
  })
})

describe('Activity Monitor header state', () => {
  const probe = (state: LiveSnapshot['probes'][string]['state'], intervalMs: number, extra: Partial<LiveSnapshot['probes'][string]> = {}) => ({ state, intervalMs, effectiveIntervalMs: intervalMs, ...extra })
  const snapshot = (status: LiveSnapshot['status'], probes: LiveSnapshot['probes'], extra: Partial<LiveSnapshot> = {}): LiveSnapshot => ({ status, probes, connectionId: 'c', ...extra })
  it('gives the states kit\'s pill the pace of the probes that run, slowed when the backend runs one slower', () => {
    const probes = { 'activity.overview': probe('fresh', 2_000), 'activity.sessions': probe('paused', 1_000), 'activity.resources': probe('unavailable', 5_000) }
    expect(pillStatus(snapshot('live', probes))).toEqual({ state: 'live', intervalMs: 2_000 })
    expect(pillStatus(snapshot('live', { ...probes, 'activity.overview': probe('fresh', 2_000, { effectiveIntervalMs: 4_000 }) }))).toEqual({ state: 'slowed', intervalMs: 2_000, effectiveMs: 4_000 })
    expect(pillStatus(snapshot('paused', probes, { pausedBy: 'user' }))).toEqual({ state: 'paused', intervalMs: 2_000, pausedBy: 'user' })
    expect(pillStatus(snapshot('ended', probes, { ended: { ended: 'disconnected', ticks: 3, elapsedMs: 1 } }))).toEqual({ state: 'ended', intervalMs: 2_000, ended: 'disconnected' })
    expect([pillStatus(snapshot('connecting', {})), pillStatus(snapshot('lost', probes)), pillStatus(snapshot('dormant', probes))].map(status => status?.state)).toEqual(['connecting', 'lost', 'dormant'])
    // Live, with nothing that can run (no permission for the overview, the panes' probes paused): no pill claims it is live.
    expect(pillStatus(snapshot('live', { ...probes, 'activity.overview': probe('unavailable', 2_000) }))).toBeUndefined()
  })
  it('dates the data by its newest running sample, and marks it stale from the oldest late one', () => {
    const probes = { 'activity.overview': probe('fresh', 2_000, { lastSampleAt: 9_000 }), 'activity.sessions': probe('paused', 2_000, { lastSampleAt: 9_500 }) }
    expect(freshness(snapshot('live', probes), 10_000)).toEqual({ updatedAt: 9_000 })
    expect(freshness(snapshot('live', { ...probes, 'activity.overview': probe('failing', 2_000, { lastSampleAt: 4_000 }) }), 10_000)).toEqual({ updatedAt: 4_000, stale: { since: 4_000 } })
    // Paused is not stale: the pill says why nothing new arrives, and the time says how old the figures are.
    expect(freshness(snapshot('paused', { 'activity.overview': probe('paused', 2_000, { lastSampleAt: 4_000 }) }), 10_000)).toEqual({ updatedAt: 4_000 })
    expect(freshness(snapshot('live', {}), 10_000)).toEqual({})
    // The overview runs but has no sample yet: the panes' last one, though their probe is paused now.
    expect(freshness(snapshot('live', { 'activity.overview': probe('fresh', 2_000), 'activity.sessions': probe('paused', 2_000, { lastSampleAt: 3_000 }) }), 10_000)).toEqual({ updatedAt: 3_000 })
  })
  it('lets no fresher probe speak for a late one once sampling has paused or stopped', () => {
    const shown = ['activity.overview', 'activity.sessions'] as const
    const failed = { probe: 'activity.overview' as const, code: 'BLOCKED' as const, message: 'Blocked by a lock.', retryInMs: 4_000, terminal: false }
    const at = (overview: number, extra = {}) => ({ 'activity.overview': probe('paused', 2_000, { lastSampleAt: overview, ...extra }), 'activity.sessions': probe('paused', 2_000, { lastSampleAt: 98_000 }), 'activity.queries': probe('paused', 30_000, { lastSampleAt: 1_000 }) })
    for (const status of ['paused', 'ended', 'lost'] as const) {
      expect(freshness(snapshot(status, at(40_000)), 100_000, shown), status).toEqual({ updatedAt: 98_000, stale: { since: 40_000 } })
      expect(freshness(snapshot(status, at(96_500, { error: failed })), 100_000, shown), status).toEqual({ updatedAt: 98_000, stale: { since: 96_500 } })
      // A probe of a hidden pane is old, not late.
      expect(freshness(snapshot(status, at(97_000)), 100_000, shown), status).toEqual({ updatedAt: 98_000 })
    }
    expect(lateProbes(snapshot('paused', at(40_000)), shown)).toEqual([{ id: 'activity.overview', title: 'Overview', message: expect.stringMatching(/^The last sample is from \d\d:\d\d:\d\d\.$/) }])
  })
  it('promises new data only from a probe that will be sampled again', () => {
    const trying = { id: 'activity.overview', title: 'Overview', message: 'Late.' }, stopped = { id: 'activity.sessions', title: 'Sessions', message: 'Denied.', stopped: true as const }
    expect(lateNote([trying], 'live')).toMatch(/ Activity Monitor keeps trying\.$/)
    expect(lateNote([stopped], 'live')).toMatch(/good sample\. Sampling has stopped until you choose Refresh Now\.$/)
    expect(lateNote([trying, stopped], 'live')).toMatch(/keeps trying Overview\. Sampling has stopped for Sessions until you choose Refresh Now\.$/)
    expect(lateNote([trying], 'paused')).toMatch(/ Sampling is paused\.$/)
    for (const status of ['ended', 'lost'] as const) expect(lateNote([trying], status)).toBe('What is shown is from the last good sample.')
  })
  it('says why the overview shows nothing new: no permission at open or found later, a server it does not cover, a failed sample', () => {
    const error = (code: 'PERMISSION_DENIED' | 'BLOCKED', terminal: boolean) => ({ probe: 'activity.overview' as const, code, message: code === 'BLOCKED' ? 'Blocked by a lock.' : 'No permission.', retryInMs: 4_000, terminal })
    const overview = (extra: Partial<LiveSnapshot['probes'][string]>, state: LiveSnapshot['probes'][string]['state'] = 'fresh') => snapshot('live', { 'activity.overview': probe(state, 2_000, extra) })
    expect(overviewNotice(overview({}))).toBeUndefined()
    expect(overviewNotice(overview({ reason: 'PERMISSION_DENIED', note: 'x' }, 'unavailable'))).toEqual({ kind: 'permission' })
    // AM1's sampler stops a server-state probe for good when the session probe finds the permission gone after open.
    expect(overviewNotice(overview({ error: error('PERMISSION_DENIED', true) }, 'failing'))).toEqual({ kind: 'permission' })
    expect(overviewNotice(overview({ reason: 'NOT_SUPPORTED', note: 'Some note.' }, 'unavailable'))).toEqual({ kind: 'unavailable', message: unavailableMessage })
    // A failed sample takes no room above the tiles, which would move them: the header's Stale chip gives its reason.
    const failing = overview({ error: error('BLOCKED', false) }, 'failing')
    expect(overviewNotice(failing)).toBeUndefined()
    expect(lateProbes(failing)).toEqual([{ id: 'activity.overview', title: 'Overview', code: 'BLOCKED', message: 'Blocked by a lock.' }])
    expect(lateProbes(overview({}, 'stale'))).toEqual([{ id: 'activity.overview', title: 'Overview', message: 'No new sample has arrived in time.' }])
    expect(lateProbes(overview({ error: error('PERMISSION_DENIED', true) }, 'failing'))).toMatchObject([{ stopped: true }])
    expect(lateProbes(overview({ error: error('BLOCKED', false) }, 'fresh'))).toEqual([])
    expect(overviewNotice(snapshot('live', {}))).toBeUndefined()
  })
  it('says why a view that ended shows nothing, offering Retry only where it can help', () => {
    const ended = (code: string, message = 'Failed.') => snapshot('ended', {}, { ended: { ended: 'failed', ticks: 0, elapsedMs: 1 }, error: { code, message } } as Partial<LiveSnapshot>)
    // A server none of whose probes can run (Azure SQL Database, before SQL Server 2016) ends NOT_SUPPORTED: the running
    // view's words, and no Retry.
    expect(monitorNotice(ended('NOT_SUPPORTED', 'This server does not support this view.'))).toEqual({ kind: 'unavailable', message: unavailableMessage })
    // Without the permission it ends as the running view says it: Retry helps once the GRANT has run.
    expect(monitorNotice(ended('PERMISSION_DENIED'))).toEqual({ kind: 'permission' })
    expect(monitorNotice(ended('BACKEND_ERROR', 'The live view failed.'))).toEqual({ kind: 'ended', code: 'BACKEND_ERROR', message: 'The live view failed.' })
    expect(monitorNotice(snapshot('ended', {}, { ended: { ended: 'disconnected', ticks: 0, elapsedMs: 1 } }))).toEqual({ kind: 'disconnected' })
    expect(monitorNotice(snapshot('ended', {}, { ended: { ended: 'cancelled', ticks: 0, elapsedMs: 1 } }))).toBeUndefined()
    expect(monitorNotice(snapshot('lost', {}, { error: { code: 'BACKEND_LOST', message: 'The SQL backend restarted.' } } as Partial<LiveSnapshot>))).toEqual({ kind: 'lost', code: 'BACKEND_LOST', message: 'The SQL backend restarted.' })
    // Running, the overview's notice; paused, none.
    expect(monitorNotice(snapshot('live', { 'activity.overview': probe('unavailable', 2_000, { reason: 'NOT_SUPPORTED' }) }))).toEqual({ kind: 'unavailable', message: unavailableMessage })
    expect(monitorNotice(snapshot('paused', { 'activity.overview': probe('unavailable', 2_000, { reason: 'NOT_SUPPORTED' }) }))).toBeUndefined()
  })
  it('announces crossings as new sentences, the same words again included', () => {
    expect(crossings([], [{ caption: 'Blocked Sessions', tone: 'critical' }, { caption: 'Waiting Tasks', tone: 'warning' }])).toBe('Blocked Sessions is above its critical threshold. Waiting Tasks is above its warning threshold.')
    expect(crossings(['critical', 'warning'], [{ caption: 'Blocked Sessions', tone: 'critical' }, { caption: 'Waiting Tasks' }])).toBeUndefined()
    // A live region whose text does not change says nothing, so the same sentence twice is two announcements with their own ids.
    const first = nextAnnouncement(undefined, 'Blocked Sessions is above its critical threshold.'), again = nextAnnouncement(first, first.text)
    expect(again.text).toBe(first.text)
    expect(again.id).not.toBe(first.id)
  })
  it('lists only the facts the connection has in the header', () => {
    expect(monitorFacts(undefined)).toEqual([])
    expect(monitorFacts({ server: 'sql01', productVersion: '17.0.1000.7', serverVersion: '17.00.1000', engineEdition: 3, login: 'CONTOSO\\dba' }))
      .toEqual([{ label: 'Server', value: 'sql01' }, { label: 'Version', value: '17.0.1000.7' }, { label: 'Login', value: 'CONTOSO\\dba' }])
    expect(monitorFacts({ server: 'mi.contoso', serverVersion: '12.00.2000', engineEdition: 8 }))
      .toEqual([{ label: 'Server', value: 'mi.contoso' }, { label: 'Version', value: '12.00.2000' }, { label: 'Kind', value: 'Azure SQL Managed Instance' }])
  })
})

describe('Activity Monitor settings and permissions', () => {
  it('offer the monitor\'s intervals within the overview probe\'s live bounds, and the tiles\' thresholds as defaults', () => {
    const interval = settingDef('activityMonitor.refreshIntervalSeconds')
    const bounds = liveProbes['activity.overview'].intervalMs
    expect(interval.type === 'enum' && interval.values.map(value => Number(value.value))).toEqual(activityIntervalsSeconds.filter(seconds => seconds * 1_000 >= bounds.min && seconds * 1_000 <= bounds.max))
    expect(defaultSettings['activityMonitor.refreshIntervalSeconds']).toBe(String(bounds.default / 1_000))
    // Every threshold a tile reads from settings is one, defaulting to the tile's own bound.
    for (const spec of tileSpecs.flatMap(entry => entry.thresholds)) for (const bound of ['warning', 'error'] as const) {
      const key = spec.settings?.[bound]
      if (!key) continue
      expect(settingDefs.some(def => def.key === key), key).toBe(true)
      expect((defaultSettings as Record<string, unknown>)[key], key).toBe(spec[bound]! / (spec.settingScale ?? 1))
    }
  })
  it('name the permission the server needs, and quote any login in the GRANT statement it offers', () => {
    expect([serverStatePermission(16), serverStatePermission(17), serverStatePermission(15), serverStatePermission(undefined), serverStatePermission(16, 8)])
      .toEqual(['VIEW SERVER PERFORMANCE STATE', 'VIEW SERVER PERFORMANCE STATE', 'VIEW SERVER STATE', 'VIEW SERVER STATE', 'VIEW SERVER STATE'])
    expect(grantStatement('CONTOSO\\dba', 17)).toBe('GRANT VIEW SERVER PERFORMANCE STATE TO [CONTOSO\\dba];')
    expect(grantStatement('x]; DROP LOGIN sa; --', 15)).toBe('GRANT VIEW SERVER STATE TO [x]]; DROP LOGIN sa; --];')
  })
})

describe('Activity Monitor layout rules', () => {
  const rules = stylesheetRules()
  it('draws every banner as the kit draws an inline error, in the same box with the same inset', () => {
    // A rule for an inline error inside a banner would give banners built around one another inset than those that are one.
    expect(rules.filter(rule => /\.activity-banner\s+\S/.test(rule.selector)).map(rule => rule.selector)).toEqual([])
    const banner = computed(['div', '.inline-error', '.activity-banner']), kit = computed(['div', '.inline-error'])
    expect(banner.get('padding')).toBe(kit.get('padding'))
    expect(banner.get('border-color')).toBe('1px solid var(--varia-panel-border)')
    // Copy GRANT statement's outcome goes inside the error, in line with its sentence.
    const markup = renderToStaticMarkup(createElement(InlineError, { className: 'activity-banner', message: 'Needs a permission.', copy: false, children: createElement('p', { className: 'activity-note' }, 'Copied.') }))
    expect(markup).toMatch(/^<div class="inline-error activity-banner">.*<div class="inline-error-body"><p class="inline-error-message" role="alert">Needs a permission.<\/p><p class="activity-note">Copied.<\/p><\/div><\/div>$/)
  })
})

describe('expanded chart rows', () => {
  it('counts the rows any number of charts take in the columns the grid resolved, so each row keeps its floor', () => {
    expect(gridRows(2, '600px 600px')).toBe(1)
    expect(gridRows(8, '438.5px 438.5px')).toBe(4)
    expect(gridRows(8, '400px 400px 400px')).toBe(3)
    // auto-fit collapses tracks only when there are fewer charts than tracks, so they add no row.
    expect(gridRows(1, '900px 0px')).toBe(1)
    expect(gridRows(3, 'none')).toBe(3)
    expect(gridRows(0, '')).toBe(1)
  })
})
