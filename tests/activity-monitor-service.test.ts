import { afterEach, describe, expect, it } from 'vitest'
import { activityLiveProbes, paneProbes, pendingPanes } from '../src/shared/activity/catalog'
import { defaultSettings } from '../src/shared/settings/catalog'
import { defaultFilesFilter, defaultProcessesFilter, defaultQueriesFilter, defaultWaitsFilter, initialMonitor, latencyMs, mergeFacets, monitorArgs, monitorTitle, probeSettings, processesActivityFilter, shownPanes } from '../src/renderer/src/activity/ActivityMonitorService'
import type { AppliedTick } from '../src/renderer/src/live/LiveService'
import { cyclePanel } from '../src/renderer/src/contributions/activity'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

// ActivityMonitorService and its commands over the workbench fixture: LiveService is a stand-in that records each view
// (tests/fixtures/live-views.ts), so these check what the monitor asks the live layer for, not the samples.

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }

function monitorFixture(settings = {}) {
  const fixture = workbenchFixture({ settings })
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  return fixture
}
const serverNode = (connectionId: string, lost = false): ExplorerMenuNode => ({ id: 1, lost, kind: 'server', connectionId, label: connectionId, ref: { type: 'object', object: { kind: 'server', name: connectionId } } } as unknown as ExplorerMenuNode)

const resourceFilters = [{ table: 'waitCategories', hideBenign: true }, { table: 'waitTypes', hideBenign: true }, { table: 'recentQueries', showVaria: false }, { table: 'files', fileView: 'all', latencyWarningMs: 20, latencyErrorMs: 50 }]

describe('Activity Monitor document', () => {
  it('opens one tab per connection, subscribed once to every activity probe, with only what a shown pane reads running', async () => {
    const { activity, documents, connect, liveViews, commands } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    expect(documents.active).toMatchObject({ id, kind: 'activityMonitor', name: monitorTitle('c1.example'), dirty: false, connectionId: 'c1' })
    expect(documents.active?.name).toBe('Activity Monitor - c1.example')
    expect(liveViews.views).toHaveLength(1)
    expect(liveViews.last.spec).toEqual({
      connectionId: 'c1', source: 'activity',
      // The panes' filters go with the subscription, so the first sample is already filtered.
      args: { filters: [{ table: 'sessions', view: 'all', showSystem: false, showVaria: false }, ...resourceFilters] },
      // The tiles' overview, Sessions' sessions sample and Resource Waits' resources sample; Recent Expensive Queries' grid is
      // still to come (and not shown), so its probe waits, paused.
      probes: [
        { probe: 'activity.overview', intervalMs: 2000, paused: false },
        { probe: 'activity.sessions', intervalMs: 2000, paused: false },
        { probe: 'activity.resources', intervalMs: 5000, paused: false },
        { probe: 'activity.queries', intervalMs: 30_000, paused: true },
        { probe: 'activity.memory', intervalMs: 5000, paused: true }
      ]
    })
    expect(liveViews.last.owner.key).toBe(`tab:${id}`)
    // Opening it again activates the same tab and subscribes nothing new; another server gets its own.
    documents.create('q.sql', '', 'master', 'c1')
    expect(activity.open('c1')).toBe(id)
    expect(documents.getSnapshot().activeId).toBe(id)
    connect(connectionInfo('c2'))
    expect(activity.open('c2')).not.toBe(id)
    expect(liveViews.views.map(view => view.spec.connectionId)).toEqual(['c1', 'c2'])
    // A monitor has nothing to save, so Save is not offered on it.
    expect(commands.isEnabled('file.save')).toBe(false)
    expect(commands.isEnabled('file.save', { tabId: id })).toBe(false)
    await settled()
  })
  it('leaves Save on every other tab while a monitor is active, as a tab menu offers it', () => {
    const { activity, documents, connect, commands } = monitorFixture()
    connect(connectionInfo('c1'))
    const query = documents.create('q.sql', '', 'master', 'c1').id
    expect(commands.isEnabled('file.save', { tabId: query })).toBe(true)
    activity.open('c1')
    expect(documents.active?.kind).toBe('activityMonitor')
    expect(commands.isEnabled('file.save', { tabId: query })).toBe(true)
  })
  it('says each threshold crossing once per monitor, even when its view is drawn again after a tab switch', () => {
    const { activity, connect } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    const calm = [{ caption: 'Blocked Sessions' }, { caption: 'Waiting Tasks' }], blocked = [{ caption: 'Blocked Sessions', tone: 'critical' as const }, { caption: 'Waiting Tasks' }]
    expect(activity.noteTones(id, calm)).toBeUndefined()
    expect(activity.noteTones(id, blocked)).toBe('Blocked Sessions is above its critical threshold.')
    // The same readings again (another render, or the view mounted again on a tab switch) say nothing.
    expect(activity.noteTones(id, blocked)).toBeUndefined()
    expect(activity.noteTones(id, calm)).toBeUndefined()
    expect(activity.noteTones(id, blocked)).toBe('Blocked Sessions is above its critical threshold.')
    expect(activity.noteTones('nope', blocked)).toBeUndefined()
  })
  it('refuses a lost connection, and a server that is not connected', () => {
    const { activity, connect, connections, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    connections.markLostBefore(2)
    expect(() => activity.open('c1')).toThrow('Reconnect it first.')
    expect(() => activity.open('nope')).toThrow('Connect to the server first.')
    expect(liveViews.views).toHaveLength(0)
  })
  it('picks the server: the menu node, the active document, the Object Explorer selection, or one picked; with none, the Connect dialog', async () => {
    const { commands, documents, connect, connections, quickInput, events } = monitorFixture()
    const requested: string[] = []
    events.subscribe(event => { if (event.type === 'activity.connectRequested') requested.push(event.type) })
    await commands.execute('activity.open', undefined, 'palette')
    expect(requested).toEqual(['activity.connectRequested'])
    connect(connectionInfo('c1'))
    connect(connectionInfo('c2'))
    // The server node's menu names its server.
    await commands.execute('activity.open', { target: { kind: 'explorer', node: serverNode('c2') } }, 'menu')
    expect(documents.active).toMatchObject({ kind: 'activityMonitor', connectionId: 'c2' })
    // A lost server's menu does not offer it.
    expect(commands.isEnabled('activity.open', { target: { kind: 'explorer', node: serverNode('c1', true) } })).toBe(false)
    // The active query's server.
    documents.create('q.sql', '', 'master', 'c1')
    await commands.execute('activity.open', undefined, 'palette')
    expect(documents.active).toMatchObject({ kind: 'activityMonitor', connectionId: 'c1' })
    // A disconnected query: the server selected in Object Explorer (the first one connected).
    documents.create('r.sql', '', 'master')
    await commands.execute('activity.open', undefined, 'palette')
    expect(documents.active).toMatchObject({ kind: 'activityMonitor', connectionId: 'c1' })
    // That server lost and two others live: the user picks one of them.
    connect(connectionInfo('c3', 2))
    connect(connectionInfo('c4', 2))
    connections.markLostBefore(2)
    documents.create('s.sql', '', 'master')
    await commands.execute('activity.open', undefined, 'palette')
    expect(quickInput.getSnapshot()).toMatchObject({ visible: true, ariaLabel: 'Activity Monitor' })
    expect(quickInput.getSnapshot().rows.map(row => row.item.id)).toEqual(['c3', 'c4'])
    quickInput.hide('cancel')
    // One live server left: it is the one.
    connections.remove('c4')
    await commands.execute('activity.open', undefined, 'palette')
    expect(documents.active).toMatchObject({ kind: 'activityMonitor', connectionId: 'c3' })
  })
  it('pauses and resumes the whole view, refreshes only while it runs, and says so in its context keys', async () => {
    const { activity, commands, connect, liveViews, context } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    expect(context.getState()).toMatchObject({ activeDocumentIsActivityMonitor: true, activityPaused: false, activitySplit: true })
    await commands.execute('activity.refresh', undefined, 'keybinding')
    await commands.execute('activity.togglePause', undefined, 'toolbar')
    // getState is cached on the services' snapshots: the monitor's own store must be one of them.
    expect(context.getState()).toMatchObject({ activityPaused: true })
    expect(commands.isEnabled('activity.refresh')).toBe(false)
    activity.refresh(id)
    await commands.execute('activity.togglePause', { tabId: id }, 'toolbar')
    expect(context.getState()).toMatchObject({ activityPaused: false })
    expect(liveViews.last.calls).toEqual([{ method: 'refresh' }, { method: 'setUserPaused', paused: true }, { method: 'setUserPaused', paused: false }])
  })
  it('sends only the probes an interval changes, raised to each probe\'s floor', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    activity.setInterval(id, 1)
    // Resources never sample more often than every 5 s, so going from 2 s to 1 s leaves them alone.
    expect(liveViews.last.calls).toEqual([{ method: 'setProbe', probe: 'activity.overview', patch: { intervalMs: 1000 } }, { method: 'setProbe', probe: 'activity.sessions', patch: { intervalMs: 1000 } }])
    liveViews.last.calls.length = 0
    activity.setInterval(id, 10)
    expect(liveViews.last.calls.map(call => call.method === 'setProbe' ? [call.probe, call.patch.intervalMs] : [])).toEqual([['activity.overview', 10_000], ['activity.sessions', 10_000], ['activity.resources', 10_000], ['activity.memory', 10_000]])
    // Values the header does not offer are ignored.
    liveViews.last.calls.length = 0
    activity.setInterval(id, 7)
    expect([activity.get(id)?.intervalSeconds, liveViews.last.calls]).toEqual([10, []])
  })
  it('runs a probe only while a shown pane whose grid exists reads it', () => {
    expect(paneProbes(['processes', 'waits'], [])).toEqual(['activity.overview', 'activity.sessions', 'activity.resources'])
    expect(paneProbes(['recentQueries'], [])).toEqual(['activity.overview', 'activity.queries'])
    expect(paneProbes(['processes', 'waits'])).toEqual(['activity.overview', 'activity.sessions', 'activity.resources'])
    expect(paneProbes(['blocking', 'fileIo'])).toEqual(['activity.overview', 'activity.sessions', 'activity.resources'])
    expect(paneProbes(['activeQueries'])).toEqual(['activity.overview', 'activity.sessions'])
    expect(paneProbes(['fileIo', 'waits'])).toEqual(['activity.overview', 'activity.resources'])
    expect(paneProbes(['recentQueries'])).toEqual(['activity.overview', 'activity.queries'])
    expect(pendingPanes).toEqual([])
    const state = initialMonitor('m', 'server', defaultSettings)
    expect(shownPanes(state)).toEqual(['processes', 'waits'])
    expect(shownPanes({ ...state, split: false })).toEqual(['processes'])
    expect(probeSettings(state).map(entry => entry.probe)).toEqual([...activityLiveProbes])
  })
  it('keeps the panes apart, splits and unsplits, and expands any number of charts, each toggling alone', () => {
    const { activity, connect, liveViews, context } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    // SSMS's two charts are open first: % Processor Time and Waiting Tasks.
    expect(activity.get(id)).toMatchObject({ primary: 'processes', secondary: 'waits', split: true, expanded: [0, 1], windowMinutes: 15 })
    activity.setPane(id, 'secondary', 'processes')
    expect(activity.get(id)).toMatchObject({ primary: 'waits', secondary: 'processes' })
    // Swapping keeps Processes shown, so nothing changes; unsplit, only Resource Waits shows and Processes' probe pauses.
    expect(liveViews.last.calls).toEqual([])
    activity.toggleSplit(id)
    expect([activity.get(id)?.split, context.getState().activitySplit]).toEqual([false, false])
    expect(liveViews.last.calls).toEqual([{ method: 'setProbe', probe: 'activity.sessions', patch: { paused: true } }])
    // Data File I/O reads the same probe as Resource Waits, so nothing changes; Recent Expensive Queries reads query
    // statistics, so the resources probe pauses and that one resumes; Blocking reads the sessions probe, so showing it
    // resumes that probe.
    liveViews.last.calls.length = 0
    activity.setPane(id, 'primary', 'fileIo')
    expect(liveViews.last.calls).toEqual([])
    activity.setPane(id, 'primary', 'recentQueries')
    expect(liveViews.last.calls).toEqual([{ method: 'setProbe', probe: 'activity.resources', patch: { paused: true } }, { method: 'setProbe', probe: 'activity.queries', patch: { paused: false } }])
    liveViews.last.calls.length = 0
    activity.setPane(id, 'primary', 'blocking')
    expect(liveViews.last.calls).toEqual([{ method: 'setProbe', probe: 'activity.sessions', patch: { paused: false } }, { method: 'setProbe', probe: 'activity.queries', patch: { paused: true } }])
    activity.toggleTile(id, 4)
    expect(activity.get(id)?.expanded).toEqual([0, 1, 4])
    // Every tile may be expanded: an eighth never closes the first.
    for (const index of [2, 3, 5, 6, 7]) activity.toggleTile(id, index)
    expect(activity.get(id)?.expanded).toEqual([0, 1, 4, 2, 3, 5, 6, 7])
    for (const index of [0, 1, 2, 3, 5, 6, 7]) activity.toggleTile(id, index)
    expect(activity.get(id)?.expanded).toEqual([4])
    activity.toggleTile(id, 99)
    activity.setWindow(id, 60)
    activity.setWindow(id, 7)
    activity.setSplitRatio(id, 0.9)
    expect(activity.get(id)).toMatchObject({ expanded: [4], windowMinutes: 60, splitRatio: 0.75 })
  })
  it('sends Processes\' filter as the source\'s args, only when what the backend sees changes', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    activity.setProcessesFilter(id, { view: 'blocked' })
    activity.setProcessesFilter(id, { text: '  orders ' })
    // Spaces around the text change nothing the backend sees, so the draft is kept but nothing is sent.
    activity.setProcessesFilter(id, { text: 'orders  ' })
    activity.setProcessesFilter(id, { columnFilters: [{ column: 'login', values: ['app_orders'] }, { column: 'database' }] })
    activity.setProcessesFilter(id, { showVaria: true })
    // A view the catalogue does not offer is ignored.
    activity.setProcessesFilter(id, { view: 'nope' as never })
    expect(liveViews.last.calls.filter(call => call.method === 'setArgs').map(call => call.method === 'setArgs' ? call.args : undefined)).toEqual([
      { filters: [{ table: 'sessions', view: 'blocked', showSystem: false, showVaria: false }, ...resourceFilters] },
      { filters: [{ table: 'sessions', view: 'blocked', showSystem: false, showVaria: false, text: 'orders' }, ...resourceFilters] },
      { filters: [{ table: 'sessions', view: 'blocked', showSystem: false, showVaria: false, text: 'orders', columnFilters: [{ column: 'login', values: ['app_orders'] }] }, ...resourceFilters] },
      { filters: [{ table: 'sessions', view: 'blocked', showSystem: false, showVaria: true, text: 'orders', columnFilters: [{ column: 'login', values: ['app_orders'] }] }, ...resourceFilters] }
    ])
    expect(activity.get(id)?.processes).toMatchObject({ view: 'blocked', text: 'orders  ', showVaria: true })
    // Clear filters keeps the toggles.
    activity.clearProcessesFilter(id)
    expect(activity.get(id)?.processes).toEqual({ ...defaultProcessesFilter, showVaria: true })
    expect(liveViews.last.calls.at(-1)).toEqual({ method: 'setArgs', args: { filters: [{ table: 'sessions', view: 'all', showSystem: false, showVaria: true }, ...resourceFilters] } })
  })
  it('sends Hide benign waits and Data File I/O\'s view and thresholds as args, and Resource Waits\' table as none', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    const sent = () => liveViews.last.calls.filter(call => call.method === 'setArgs').map(call => call.method === 'setArgs' && 'filters' in call.args ? call.args.filters?.slice(1) : undefined)
    // Both tables come in every sample, so showing the types sends nothing.
    activity.setWaitsFilter(id, { table: 'waitTypes' })
    expect([activity.get(id)?.waits, sent()]).toEqual([{ table: 'waitTypes', hideBenign: true }, []])
    activity.setWaitsFilter(id, { hideBenign: false })
    activity.setFilesFilter(id, { view: 'overThreshold' })
    // Thresholds are whole milliseconds within the filter's bounds; the same ones again, or an unknown view, send nothing.
    activity.setFilesFilter(id, { warningMs: 0.4, errorMs: 99_999 })
    activity.setFilesFilter(id, { warningMs: 1, errorMs: 10_000, view: 'nope' as never })
    activity.setFilesFilter(id, { warningMs: Number.NaN })
    expect(sent()).toEqual([
      [{ table: 'waitCategories', hideBenign: false }, { table: 'waitTypes', hideBenign: false }, resourceFilters[2], resourceFilters[3]],
      [{ table: 'waitCategories', hideBenign: false }, { table: 'waitTypes', hideBenign: false }, resourceFilters[2], { table: 'files', fileView: 'overThreshold', latencyWarningMs: 20, latencyErrorMs: 50 }],
      [{ table: 'waitCategories', hideBenign: false }, { table: 'waitTypes', hideBenign: false }, resourceFilters[2], { table: 'files', fileView: 'overThreshold', latencyWarningMs: 1, latencyErrorMs: 10_000 }]
    ])
    // A new monitor takes its thresholds from the settings.
    expect(initialMonitor('m', 's', { ...defaultSettings, 'activityMonitor.fileLatencyWarningMs': 35, 'activityMonitor.fileLatencyErrorMs': 90 } as never).files).toEqual({ view: 'all', warningMs: 35, errorMs: 90 })
    expect(latencyMs('', 20)).toBe(20)
  })
  it('leaves Varia\'s own queries out of Recent Expensive Queries until its switch sends the filter', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    const sent = () => liveViews.last.calls.flatMap(call => call.method === 'setArgs' && 'filters' in call.args ? [call.args.filters?.filter(filter => 'showVaria' in filter)] : [])
    expect(activity.get(id)?.queries).toEqual({ showVaria: false })
    activity.setQueriesFilter(id, { showVaria: true })
    activity.setQueriesFilter(id, { showVaria: true })
    // Sessions' own switch is another one.
    expect(sent()).toEqual([[{ table: 'sessions', view: 'all', showSystem: false, showVaria: false }, { table: 'recentQueries', showVaria: true }]])
    expect(activity.get(id)?.processes.showVaria).toBe(false)
  })
  it('bounds a filter as the schema does', () => {
    const long = 'x'.repeat(1_000)
    const filter = processesActivityFilter({ ...defaultProcessesFilter, text: long, columnFilters: Array.from({ length: 12 }, (_, index) => ({ column: 'c' + index, values: Array.from({ length: 80 }, () => long) })) })
    expect(filter.text).toHaveLength(400)
    expect(filter.columnFilters).toHaveLength(8)
    expect(filter.columnFilters?.[0].values).toHaveLength(50)
    expect(filter.columnFilters?.[0].values?.[0]).toHaveLength(256)
    expect(monitorArgs({ processes: defaultProcessesFilter, waits: defaultWaitsFilter, queries: defaultQueriesFilter, files: defaultFilesFilter })).toEqual({ filters: [
      { table: 'sessions', view: 'all', showSystem: false, showVaria: false }, { table: 'waitCategories', hideBenign: true }, { table: 'waitTypes', hideBenign: true }, { table: 'recentQueries', showVaria: false },
      { table: 'files', fileView: 'all', latencyWarningMs: 20, latencyErrorMs: 50 }
    ] })
  })
  it('keeps each table\'s facets, merged as columns change, and the status values, until it subscribes again', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    const tick = (samples: unknown[]): AppliedTick => ({ subscriptionId: 's', tick: { type: 'live.tick', seq: 1, sampledAt: 1, samples } as never })
    const table = (facets?: unknown[]) => ({ table: 0, descriptor: {}, revision: 1, ...facets ? { facets } : {} })
    let published = 0
    activity.facts.subscribe(() => published++)
    liveViews.last.tick(tick([{ probe: 'activity.sessions', costMs: 1, effectiveIntervalMs: 2000, tables: [table([{ column: 'login', values: [{ text: 'sa', count: 2 }] }, { column: 'database', values: [{ text: 'master', count: 2 }] }])], status: [{ id: 'serverState', value: 1 }, { id: 'canKill', value: 0 }] }]))
    liveViews.last.tick(tick([{ probe: 'activity.sessions', costMs: 1, effectiveIntervalMs: 2000, tables: [table([{ column: 'login', values: [{ text: 'app', count: 1 }] }])] }]))
    // A sample with neither facets nor status values publishes nothing.
    liveViews.last.tick(tick([{ probe: 'activity.sessions', costMs: 1, effectiveIntervalMs: 2000, tables: [table()] }, { probe: 'activity.overview', costMs: 1, effectiveIntervalMs: 2000, metrics: [] }]))
    expect(published).toBe(2)
    expect(activity.factsOf(id)).toEqual({
      facets: { sessions: { login: { column: 'login', values: [{ text: 'app', count: 1 }] }, database: { column: 'database', values: [{ text: 'master', count: 2 }] } } },
      status: { serverState: 1, canKill: 0 }
    })
    activity.retry(id)
    expect(activity.factsOf(id)).toEqual({ facets: {}, status: {} })
    expect(mergeFacets(undefined, [])).toEqual({})
  })
  it('starts a new monitor from the settings, a second pane equal to the first or none unsplit', () => {
    expect(initialMonitor('m', 's', { ...defaultSettings, 'activityMonitor.refreshIntervalSeconds': '5', 'activityMonitor.chartWindowMinutes': '60', 'activityMonitor.primaryPane': 'blocking', 'activityMonitor.secondaryPane': 'none' }))
      .toMatchObject({ intervalSeconds: 5, windowMinutes: 60, primary: 'blocking', split: false })
    expect(initialMonitor('m', 's', { ...defaultSettings, 'activityMonitor.primaryPane': 'waits', 'activityMonitor.secondaryPane': 'waits' })).toMatchObject({ primary: 'waits', secondary: 'processes', split: false })
  })
  it('reads query statistics at their own interval from the settings, and only while Recent Expensive Queries shows', () => {
    const queries = (state: ReturnType<typeof initialMonitor>) => probeSettings(state).find(entry => entry.probe === 'activity.queries')
    const state = initialMonitor('m', 's', { ...defaultSettings, 'activityMonitor.queriesIntervalSeconds': 45 })
    expect(state.queriesIntervalSeconds).toBe(45)
    expect(queries(state)).toEqual({ probe: 'activity.queries', intervalMs: 45_000, paused: true })
    expect(queries({ ...state, secondary: 'recentQueries' })).toEqual({ probe: 'activity.queries', intervalMs: 45_000, paused: false })
    // The monitor's own interval raises it only past the setting; a value outside the bounds falls back to the default.
    expect(queries({ ...state, intervalSeconds: 60 })?.intervalMs).toBe(60_000)
    expect(initialMonitor('m', 's', { ...defaultSettings, 'activityMonitor.queriesIntervalSeconds': 5 }).queriesIntervalSeconds).toBe(30)
    expect(initialMonitor('m', 's', defaultSettings).queriesIntervalSeconds).toBe(30)
  })
  it('refuses server-name-only reassociation and closes through the normal document path', async () => {
    const { activity, commands, connect, liveViews, documents, targets } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    connect({ ...connectionInfo('c1b'), server: 'C1.EXAMPLE', login: 'another-account' })
    targets.retarget('c1', 'c1b')
    expect(documents.get(id)?.connectionId).toBe('c1')
    expect(activity.monitorOf('c1b')).toBeUndefined()
    await commands.execute('activity.close', undefined, 'keybinding')
    await settled()
    expect(documents.get(id)).toBeUndefined()
    expect(activity.get(id)).toBeUndefined()
    expect(liveViews.last.disposed).toBe(true)
  })
  it('subscribes again on Retry, and disposes every view with the service', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo('c1'))
    const id = activity.open('c1')
    activity.setPaused(id, true)
    activity.retry(id)
    expect(liveViews.views.map(view => view.disposed)).toEqual([true, false])
    // The new view subscribes paused, as the monitor is, rather than pausing once it has opened.
    expect(liveViews.last.spec.paused).toBe(true)
    expect(liveViews.last.calls).toEqual([])
    expect(activity.get(id)?.generation).toBe(1)
    activity.dispose()
    expect(liveViews.last.disposed).toBe(true)
  })
})

describe('F6 in the Activity Monitor', () => {
  /** A region as the DOM answers querySelector: the first of its elements, in document order, that a selector matches. */
  class Region {
    readonly focused: string[] = []
    constructor(readonly name: string, readonly elements: readonly { readonly name: string; readonly matches: readonly string[] }[]) {}
    contains(node: unknown): boolean { return node === this }
    querySelector(selector: string) {
      const element = this.elements.find(item => selector.split(', ').some(part => item.matches.includes(part)))
      return element ? { focus: () => { this.focused.push(element.name) } } as unknown as HTMLElement : null
    }
  }
  const button = 'button:not(:disabled)', selectedTab = '[role="tab"][aria-selected="true"]'
  it('moves to the next or previous region that has something to focus, wrapping, onto its selected tab or first control', () => {
    const tiles = new Region('tiles', [{ name: 'cpu toggle', matches: [button] }]), charts = new Region('charts', [])
    // The selected tab comes after the first tab in the document, which is a button too.
    const pane = (name: string) => new Region(name, [{ name: 'Processes', matches: [button] }, { name: 'Resource Waits', matches: [button, selectedTab] }])
    const primary = pane('primary'), secondary = pane('secondary')
    const root = { querySelectorAll: () => [tiles, charts, primary, secondary] } as unknown as ParentNode
    cyclePanel(root, tiles as unknown as Element, 1)
    cyclePanel(root, secondary as unknown as Element, 1)
    cyclePanel(root, tiles as unknown as Element, -1)
    cyclePanel(root, null, 1)
    expect([tiles.focused, primary.focused, secondary.focused, charts.focused]).toEqual([['cpu toggle', 'cpu toggle'], ['Resource Waits'], ['Resource Waits'], []])
  })
})
