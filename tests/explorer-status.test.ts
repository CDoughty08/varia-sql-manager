import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult, ResultDescriptor } from '../src/shared/contracts'
import { bigQueryStatusChipKinds, statusChipKinds } from '../src/shared/explorer/catalog'
import { agentChips, agentJobChips, agentXpsSublabel, bigQueryChips, databaseChips, loginChips, queryStoreChips, serverChips, ssisCatalogChips, ssisContainerChips, ssisPackageChips, statusChipDocs } from '../src/shared/explorer/status'
import { liveProbes, liveSources } from '../src/shared/live/catalog'
import type { LiveEnd, LiveEvent, LiveSubscribeParams, LiveTick } from '../src/shared/live/schema'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { explorerContribution } from '../src/renderer/src/contributions/explorer'
import { toneIcons } from '../src/renderer/src/kit/StatusPill'
import { ExplorerStatusService, onlineStatus, rowStatus, statusKey } from '../src/renderer/src/explorer/ExplorerStatusService'
import { LiveService, liveServiceLimits, type PageVisibility } from '../src/renderer/src/live/LiveService'
import type { LivePatch, LiveStream, ResultHandle, RowWindow } from '../src/renderer/src/results/ResultClient'
import type { ResultKey } from '../src/renderer/src/results/worker-protocol'
import { ConnectionService } from '../src/renderer/src/services/connections'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { PaneService } from '../src/renderer/src/services/panes'
import type { ConnectionInfo } from '../src/shared/contracts'

describe('Object Explorer status chips', () => {
  const row = (fields: Partial<Parameters<typeof databaseChips>[0] & object> = {}) => ({ name: 'Sales', state: 0, userAccess: 0, readOnly: false, standby: false, ...fields })
  it('turns a database\'s state, read-only flag and user access into chips, with a running restore\'s progress', () => {
    expect(databaseChips(undefined)).toEqual([])
    expect(databaseChips(row())).toEqual([])
    expect(databaseChips(row({ state: 1 }), { name: 'Sales', command: 'RESTORE DATABASE', percent: 42.9 }).map(chip => [chip.label, chip.tone, chip.words])).toEqual([['RESTORING 42 %', 'running', 'Restoring 42 %']])
    expect(databaseChips(row({ state: 1 }))[0]).toMatchObject({ label: 'RESTORING', title: 'The database is being restored, or waits for more backups to restore (WITH NORECOVERY).' })
    expect(databaseChips(row({ state: 2 }), { name: 'Sales', command: 'DB STARTUP', percent: 7 })[0]).toMatchObject({ label: 'RECOVERING 7 %', title: 'The database is recovering. It comes online when recovery ends. DB STARTUP: 7 % done.' })
    expect(databaseChips(row({ state: 3 }))[0]).toMatchObject({ label: 'RECOVERY PENDING', tone: 'critical' })
    expect(databaseChips(row({ state: 4 }))[0]).toMatchObject({ label: 'SUSPECT', tone: 'critical' })
    expect(databaseChips(row({ state: 5 }))[0]).toMatchObject({ label: 'EMERGENCY', tone: 'critical' })
    expect(databaseChips(row({ state: 6 }))[0]).toMatchObject({ label: 'OFFLINE', tone: 'warning' })
    expect(databaseChips(row({ state: 10 }))[0]).toMatchObject({ label: 'OFFLINE', title: 'The database is an offline secondary.' })
    // A state SQL Server adds later says its number rather than nothing.
    expect(databaseChips(row({ state: 42 }))[0]).toMatchObject({ label: 'STATE 42', tone: 'neutral' })
    expect(databaseChips(row({ readOnly: true, userAccess: 1 })).map(chip => chip.label)).toEqual(['READ-ONLY', 'SINGLE USER'])
    expect(databaseChips(row({ readOnly: true, standby: true, userAccess: 2, state: 1 })).map(chip => chip.label)).toEqual(['RESTORING', 'STANDBY', 'RESTRICTED USER'])
    // Percentages stay within 0 to 100 and whole.
    expect(databaseChips(row({ state: 1 }), { name: 'Sales', command: 'RESTORE LOG', percent: 140 })[0].label).toBe('RESTORING 100 %')
    // A request's progress on a database the list still has online (state 0) says what the request does.
    expect(databaseChips(row(), { name: 'Sales', command: 'DB STARTUP', percent: 7 })[0]).toMatchObject({ label: 'RECOVERING 7 %', tone: 'running' })
    expect(databaseChips(row(), { name: 'Sales', command: 'RESTORE DATABASE', percent: 7 })[0]).toMatchObject({ label: 'RESTORING 7 %', tone: 'running' })
  })
  it('turns its glyph only while a restore or recovery makes progress', () => {
    // A database left RESTORING WITH NORECOVERY can wait for months: its chip keeps the running tone with a still glyph.
    for (const state of [1, 2]) {
      expect(databaseChips(row({ state }))[0]).toMatchObject({ tone: 'running', icon: 'history' })
      expect(databaseChips(row({ state }), { name: 'Sales', command: 'RESTORE DATABASE', percent: 3 })[0].icon).toBeUndefined()
    }
    expect(databaseChips(row({ state: 6 }))[0].icon).toBeUndefined()
    // Replication and change data capture agents are jobs that never end, so the jobs chip never spins either.
    expect(serverChips(2, undefined)[0]).toMatchObject({ tone: 'running', icon: 'agent-job' })
    // The number a narrow row must never cut: a progress's percentage, the running jobs' count.
    expect(databaseChips(row({ state: 1 }), { name: 'Sales', command: 'RESTORE DATABASE', percent: 42 })[0].value).toBe('42 %')
    expect(databaseChips(row({ state: 1 }))[0].value).toBeUndefined()
    expect(serverChips(1200, [{ name: 'AG1', health: 2, role: 1 }]).map(chip => chip.value)).toEqual(['1,200', undefined])
  })
  it('gives every chip a glyph, which is all a narrow row shows of it', () => {
    const progress = { name: 'Sales', command: 'RESTORE DATABASE', percent: 42 }
    const job = (status: string | null, lastOutcome: string | null = null) => agentJobChips({ enabled: 'Yes', status, step: null, lastOutcome }, true).chips
    const ssisPackage = (status: number, lastFailed = false) => ssisPackageChips({ folder: 'F', project: 'P', package: 'A.dtsx', status, executionId: 1, tasksDone: 0, tasksTotal: 0, lastFailed })
    const groups: ReturnType<typeof databaseChips>[] = [
      ...[1, 2, 3, 4, 5, 6, 7, 10, 42].flatMap(state => [databaseChips(row({ state })), databaseChips(row({ state }), progress)]),
      databaseChips(row(), progress), databaseChips(row({ readOnly: true, userAccess: 1 })), databaseChips(row({ standby: true, userAccess: 2 })),
      ...[0, 1, 2].map(health => serverChips(1, [{ name: 'AG1', health, role: 1 }], 1)), bigQueryChips(1),
      ...[1, 2, 3, 5, 6, 7].map(state => [...agentChips({ xps: 1, state }, 1).chips]),
      ...['Executing', 'Waiting for worker thread', 'Performing completion actions', 'Between retries', 'Suspended'].map(status => [...job(status)]), [...job('Idle', 'Failed')],
      ssisCatalogChips(1, 1), ssisContainerChips(1, 0, 'F'), ssisContainerChips(0, 1, 'F'), ...[2, 5, 8].map(status => ssisPackage(status)), ssisPackage(0, true),
      loginChips('noAccess'), loginChips('disabled'), ...['Enabled', 'Read-only database', 'Off'].map(queryStoreChips)
    ]
    expect(groups.filter(chips => !chips.length)).toEqual([])
    expect(groups.flat().filter(chip => !(chip.icon ?? toneIcons[chip.tone])).map(chip => chip.label)).toEqual([])
  })
  it('gives a BigQuery connection\'s node a chip for the principal\'s running jobs, none while none runs', () => {
    expect(bigQueryChips(undefined)).toEqual([])
    expect(bigQueryChips(null)).toEqual([])
    expect(bigQueryChips(0)).toEqual([])
    expect(bigQueryChips(1)).toEqual([{ id: 'jobs', tone: 'running', label: '1 job', value: '1', words: 'BigQuery: 1 job running', title: 'BigQuery: 1 job running in the billing project, started by this account.', icon: 'agent-job' }])
    expect(bigQueryChips(1200)[0]).toMatchObject({ label: '1,200 jobs', value: '1,200' })
    expect(bigQueryChips(10_000, true)[0]).toMatchObject({ label: '10,000+ jobs', value: '10,000+' })
    expect(statusChipDocs.filter(doc => doc.kind === 'BigQuery server').map(doc => doc.chip)).toEqual(['n jobs'])
    expect(bigQueryStatusChipKinds.server).toEqual(liveSources['bigquery.explorer'].probes)
  })

  it('gives the server a running-jobs chip and its availability groups\' health, the least healthy first', () => {
    expect(serverChips(undefined, undefined)).toEqual([])
    expect(serverChips(0, [])).toEqual([])
    expect(serverChips(null, undefined)).toEqual([])
    expect(serverChips(1, undefined)).toEqual([expect.objectContaining({ id: 'jobs', tone: 'running', label: '1 Agent job', words: 'SQL Server Agent: 1 job running' })])
    expect(serverChips(1200, undefined)[0].label).toBe('1,200 Agent jobs')
    expect(serverChips(undefined, [{ name: 'AG1', health: 2, role: 1 }])).toEqual([expect.objectContaining({ id: 'availability', tone: 'success', label: 'AG1 healthy', icon: 'pass', title: 'Availability groups\nAG1: healthy, primary' })])
    const mixed = serverChips(2, [{ name: 'AG1', health: 2, role: 1 }, { name: 'AG2', health: 1, role: 2 }, { name: 'AG3', health: 1, role: 0 }])
    expect(mixed.map(chip => [chip.label, chip.tone])).toEqual([['2 AGs partially healthy', 'warning'], ['2 Agent jobs', 'running']])
    expect(mixed[0].title).toBe('Availability groups\nAG1: healthy, primary\nAG2: partially healthy, secondary\nAG3: partially healthy, resolving')
    expect(serverChips(0, [{ name: 'AG1', health: 0, role: 2 }])[0]).toMatchObject({ label: 'AG1 not healthy', tone: 'critical' })
    const many = serverChips(0, Array.from({ length: 12 }, (_, at) => ({ name: 'AG' + at, health: 2, role: 1 })))[0]
    expect(many.label).toBe('12 AGs healthy')
    expect(many.title.split('\n')).toHaveLength(12)
    expect(many.title.endsWith('and 2 more')).toBe(true)
  })
  it('puts a group that is not healthy first, which is all a narrow pane shows, and healthy groups last', () => {
    const order = (health: number) => serverChips(3, [{ name: 'AG1', health, role: 1 }], 1).map(chip => chip.id)
    expect(order(0)).toEqual(['availability', 'jobs', 'ssis'])
    expect(order(1)).toEqual(['availability', 'jobs', 'ssis'])
    expect(order(2)).toEqual(['jobs', 'ssis', 'availability'])
    // The SSIS count joins a server's live chips later, by the same rule.
    const node = { parent: undefined, kind: 'server', connectionId: 'c1', ref: { type: 'object', object: { kind: 'server' } } } as unknown as Parameters<typeof rowStatus>[1]
    const merged = (health: number) => rowStatus({ server: { chips: serverChips(3, [{ name: 'AG1', health, role: 1 }]), live: true, words: '' }, databases: undefined, complete: false }, node, undefined,
      { serverRunningCount: () => 1 } as unknown as Parameters<typeof rowStatus>[3])!.chips.map(chip => chip.id)
    expect(merged(0)).toEqual(['availability', 'jobs', 'ssis'])
    expect(merged(2)).toEqual(['jobs', 'ssis', 'availability'])
  })
  it('turns SQL Server Agent\'s service state, Agent XPs and running jobs into the Agent node\'s chips and sublabel (AG-1)', () => {
    // Running, or a state the login may not read, shows no state chip; Agent shows state only, with no Start or Stop.
    expect(agentChips(undefined, undefined)).toEqual({ chips: [] })
    expect(agentChips({ xps: 1, state: 4, startup: 2 }, 0)).toEqual({ chips: [] })
    expect(agentChips({ xps: 1 }, undefined)).toEqual({ chips: [] })
    expect(agentChips({ xps: 0, state: 1 }, undefined)).toEqual({ chips: [expect.objectContaining({ id: 'service', label: 'STOPPED', tone: 'warning', words: 'Stopped' })], sublabel: agentXpsSublabel })
    expect(agentChips({ xps: 1, state: 2 }, undefined).chips.map(chip => chip.label)).toEqual(['STARTING'])
    expect(agentChips({ xps: 1, state: 7 }, undefined).chips[0]).toMatchObject({ label: 'PAUSED', tone: 'warning' })
    expect(agentChips({ xps: 1, state: 4 }, 2).chips).toEqual([expect.objectContaining({ id: 'jobs', tone: 'running', label: '2 jobs', words: '2 jobs running' })])
    expect(agentChips({ xps: 1, state: 4 }, 1).chips[0].label).toBe('1 job')
    expect(statusChipDocs.filter(doc => doc.kind === 'agent').map(doc => doc.chip)).toEqual(['STOPPED', 'STARTING', 'STOPPING', 'RESUMING', 'PAUSING', 'PAUSED', 'n jobs'])
  })
  it('declares its kinds and probes in the explorer catalogue, from the explorer live source, and documents every chip', () => {
    expect(Object.keys(statusChipKinds)).toEqual(['server', 'database', 'agent'])
    expect([...new Set([...statusChipKinds.database, ...statusChipKinds.server, ...statusChipKinds.agent])].sort()).toEqual([...liveSources.explorer.probes].sort())
    for (const probe of liveSources.explorer.probes) expect(liveProbes[probe as keyof typeof liveProbes].source).toBe('explorer')
    expect(statusChipDocs.filter(doc => doc.kind === 'database').map(doc => doc.chip)).toEqual(['RESTORING n %', 'RECOVERING n %', 'RECOVERY PENDING', 'SUSPECT', 'EMERGENCY', 'OFFLINE', 'COPYING', 'READ-ONLY / STANDBY', 'SINGLE USER / RESTRICTED USER'])
  })
})

// The service against LiveService over a fake ResultClient: the test plays the backend (live.opened, ticks with tables
// whose rows the fake handles serve, ends), as tests/live-service.test.ts does.
interface FakeStream { params: LiveSubscribeParams; onEvent: (event: LiveEvent, bytes: number) => void; updates: LivePatch[]; cancelled: boolean; ended: boolean; end(result: ApiResult<LiveEnd>): void }
class FakeClient {
  readonly streams: FakeStream[] = []
  readonly rows = new Map<number, (string | null)[][]>()
  reads = 0
  /** Reads of these results wait until the test releases them (holds), or fail as a released result's would (failing). */
  readonly hold = new Set<number>()
  readonly holds = new Map<number, () => void>()
  readonly failing = new Set<number>()
  live(params: LiveSubscribeParams, onEvent: (event: LiveEvent, bytes: number) => void): LiveStream {
    let settle!: (result: ApiResult<LiveEnd>) => void
    const done = new Promise<ApiResult<LiveEnd>>(resolve => { settle = resolve })
    const fake: FakeStream = {
      params: structuredClone(params), onEvent, updates: [], cancelled: false, ended: false,
      end: result => { if (!fake.ended) { fake.ended = true; settle(result) } }
    }
    this.streams.push(fake)
    return {
      subscriptionId: params.subscriptionId, done,
      update: patch => { fake.updates.push(structuredClone(patch)); return Promise.resolve({ ok: true, value: { applied: true, probes: [] } }) },
      cancel: () => { fake.cancelled = true; fake.end({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } }) },
      ack: () => {}
    }
  }
  open(descriptor: ResultDescriptor): ResultHandle {
    const rows = this.rows.get(descriptor.resultId) ?? []
    return {
      key: { generation: descriptor.generation, resultId: descriptor.resultId }, columns: descriptor.columns, getSnapshot: () => ({ state: 'complete' }),
      getWindow: async (first: number, count: number): Promise<RowWindow> => {
        this.reads++
        if (this.hold.has(descriptor.resultId)) await new Promise<void>(resolve => this.holds.set(descriptor.resultId, resolve))
        if (this.failing.has(descriptor.resultId)) throw new Error('This result was released.')
        const shown = rows.slice(first, first + count), columns = descriptor.columns.length
        return { first, count: shown.length, colStart: 0, colEnd: columns, text: shown.flatMap(cells => cells.map(cell => cell ?? '')), flags: Uint8Array.from(shown.flatMap(cells => cells.map(cell => cell === null ? 1 : 0))) }
      }
    } as unknown as ResultHandle
  }
  release(_keys: readonly ResultKey[]): Promise<void> { return Promise.resolve() }
}

let client: FakeClient
let live: LiveService
let connections: ConnectionService
let panes: PaneService
let settings: { getSnapshot(): { values: SettingsValues }; subscribe(listener: () => void): () => void; set(patch: Partial<SettingsValues>): void }
let status: ExplorerStatusService
let resultId = 1
let seq = 0
const first = '6f1e3a52-8a8b-4d63-9a43-2c1e1e0d7c11', second = '0b6f2f8e-0b0e-4f6a-9d61-6d8c2b7f1e22'
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const info = (id: string, o: { server?: string; login?: string } = {}): ConnectionInfo => ({ id, server: o.server ?? 'srv-' + id.slice(0, 4), generation: 1, ...o.login ? { login: o.login } : {} } as unknown as ConnectionInfo)
const database = (name: string) => ({ parent: 3, kind: 'database' as const, ref: { type: 'object' as const, object: { kind: 'database' as const, name } } })

function columns(probe: 'explorer.databases' | 'explorer.progress' | 'explorer.availability') {
  return liveProbes[probe].tables![0].columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true }))
}
/** A stored table revision holding `rows`. */
function table(probe: 'explorer.databases' | 'explorer.progress' | 'explorer.availability', rows: (string | null)[][], diff?: { added: number; removed: number; changed: number }, cut?: { rowsRead: number }) {
  const id = resultId++
  client.rows.set(id, rows)
  const descriptor = { generation: 1, resultId: id, columns: columns(probe), rowsRead: cut?.rowsRead ?? rows.length, rowsStored: rows.length, rowsAvailable: rows.length, bytesStored: 1, truncatedCells: 0, state: 'complete', statement: 0, ...cut ? { truncated: 'rowLimit' } : {} } as unknown as ResultDescriptor
  return { probe, costMs: 1, effectiveIntervalMs: 5000, tables: [{ table: 0, descriptor, revision: id, ...diff ? { diff } : {} }] }
}
const tick = (samples: unknown[], errors?: LiveTick['errors']): LiveTick => ({ type: 'live.tick', seq: ++seq, sampledAt: Date.now(), samples, ...errors ? { errors } : {} } as LiveTick)
function open(fake: FakeStream) {
  fake.onEvent({ type: 'live.opened', seq: 0, source: 'explorer', probes: fake.params.probes.map(probe => ({ probe: probe.probe, intervalMs: probe.intervalMs, minIntervalMs: 2000, maxIntervalMs: 300_000, state: 'ok' as const })) }, 10)
}
const streamOf = (connectionId: string) => client.streams.filter(stream => stream.params.connectionId === connectionId).at(-1)!

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-10-27T10:00:00Z') })
  client = new FakeClient()
  seq = 0
  let values: SettingsValues = { ...defaultSettings }
  const listeners = new Set<() => void>()
  settings = {
    getSnapshot: () => ({ values }), subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: patch => { values = { ...values, ...patch }; for (const listener of [...listeners]) listener() }
  }
  const page: PageVisibility = { hidden: () => false, subscribe: () => () => {} }
  live = new LiveService({ client, settings, page, schedule: callback => callback() })
  connections = new ConnectionService()
  panes = new PaneService()
  panes.set({ explorer: true, editor: true })
  status = new ExplorerStatusService({ live, connections, panes, settings, schedule: callback => callback() })
})
afterEach(() => { status.dispose(); live.dispose(); vi.useRealTimers() })

describe('ExplorerStatusService', () => {
  it('opens one background view of the explorer source per connected server, with every status probe', () => {
    connections.add(info(first), { server: 'a' } as never)
    connections.add(info(second), { server: 'b' } as never)
    expect(client.streams.map(stream => [stream.params.connectionId, stream.params.source, stream.params.probes.map(probe => [probe.probe, probe.intervalMs])])).toEqual([
      [first, 'explorer', [['explorer.databases', 5000], ['explorer.progress', 5000], ['explorer.agent', 10_000], ['explorer.availability', 10_000], ['explorer.agentService', 10_000]]],
      [second, 'explorer', [['explorer.databases', 5000], ['explorer.progress', 5000], ['explorer.agent', 10_000], ['explorer.availability', 10_000], ['explorer.agentService', 10_000]]]
    ])
    expect(live.getSnapshot().handles.map(handle => handle.ownerKey)).toEqual(['explorer:' + first, 'explorer:' + second])
    // Removing a server ends its view; a lost one ends too.
    connections.remove(second)
    expect(streamOf(second).cancelled).toBe(true)
    connections.markLostBefore(2)
    expect(streamOf(first).cancelled).toBe(true)
    expect(status.getSnapshot().servers.size).toBe(0)
  })

  it('samples the Agent node\'s probe with no release gate to open (AG-9), each probe once, and shows its chips and sublabel (AG-1)', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    expect(fake.params.probes.map(probe => probe.probe)).toEqual(['explorer.databases', 'explorer.progress', 'explorer.agent', 'explorer.availability', 'explorer.agentService'])
    open(fake)
    const agentNode = { parent: 1, kind: 'agent', ref: { type: 'object', object: { kind: 'agent' } } } as never
    fake.onEvent(tick([
      { probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [0] },
      { probe: 'explorer.agentService', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 0 }, { id: 'serviceState', value: 1 }, { id: 'startupType', value: 3 }, { id: 'clustered', value: 0 }] }
    ]), 10)
    await settle()
    const stopped = status.server(first)!
    expect(stopped.agentService).toEqual({ xps: 0, state: 1, startup: 3, clustered: false })
    expect(rowStatus(stopped, agentNode)).toMatchObject({ words: 'Stopped, Agent XPs disabled', sublabel: 'Agent XPs disabled' })
    expect(rowStatus(stopped, agentNode)?.chips.map(chip => chip.label)).toEqual(['STOPPED'])
    // Running with jobs: the jobs chip; a state the login may not read (no serviceState) shows no state chip.
    fake.onEvent(tick([
      { probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [2] },
      { probe: 'explorer.agentService', costMs: 1, effectiveIntervalMs: 10_000, status: [{ id: 'agentXps', value: 1 }, { id: 'clustered', value: 1 }] }
    ]), 10)
    await settle()
    const running = status.server(first)!
    // A failover cluster instance (AG-10): the Agent node's service verbs grey up front.
    expect(running.agentService).toEqual({ xps: 1, clustered: true })
    expect(rowStatus(running, agentNode)).toMatchObject({ words: '2 jobs running' })
    expect(rowStatus(running, agentNode)?.sublabel).toBeUndefined()
  })

  it('shows chips from the probes\' rows only while they sample, and online for databases the probe does not list', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    expect(status.server(first)).toMatchObject({ server: undefined, databases: undefined })
    fake.onEvent(tick([
      table('explorer.databases', [['Archive', '0', '0', '1', '0'], ['Restored', '1', '0', '0', '0'], ['Solo', '0', '1', '0', '0']]),
      table('explorer.progress', [['Restored', 'RESTORE DATABASE', '42']]),
      { probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [3] },
      table('explorer.availability', [['AG1', '2', '1']])
    ]), 10)
    await settle()
    const server = status.server(first)!
    expect(server.server?.chips.map(chip => chip.label)).toEqual(['3 Agent jobs', 'AG1 healthy'])
    expect(server.server?.words).toBe('SQL Server Agent: 3 jobs running, Availability groups: AG1 healthy')
    expect(server.databases?.get('Restored')).toMatchObject({ live: true, words: 'Restoring 42 %', state: 'unavailable' })
    expect(server.databases?.get('Archive')).toMatchObject({ words: 'Read-only', state: 'readOnly' })
    expect(server.databases?.get('Solo')?.state).toBeUndefined()
    expect(rowStatus(server, database('Sales'))).toBe(onlineStatus)
    expect(rowStatus(server, { parent: 0, kind: 'server', ref: { type: 'object', object: { kind: 'server' } } } as never)).toBe(server.server)
    expect(rowStatus(server, { parent: 9, kind: 'table', ref: { type: 'object', object: { kind: 'table', database: 'Sales', schema: 'dbo', name: 'T' } } } as never)).toBeUndefined()

    // An unchanged revision is not read again, and unchanged chips keep their objects (memoised rows do not render).
    const reads = client.reads, before = status.server(first)!
    fake.onEvent(tick([table('explorer.databases', [], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(client.reads).toBe(reads)
    expect(status.server(first)!.databases).toBe(before.databases)
    expect(status.server(first)!.server).toBe(before.server)
    // The restore finished: only its row changes.
    fake.onEvent(tick([table('explorer.databases', [['Archive', '0', '0', '1', '0'], ['Solo', '0', '1', '0', '0']]), table('explorer.progress', [])]), 10)
    await settle()
    const after = status.server(first)!.databases!
    expect(after.get('Restored')).toBeUndefined()
    expect(after.get('Archive')).toBe(before.databases!.get('Archive'))

    // A probe that fails says nothing (its rows show again with its next sample); the others carry on.
    fake.onEvent(tick([{ probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [1] }], [{ probe: 'explorer.databases', code: 'BLOCKED', message: 'Another session held a lock this view needed for more than a second. It tries again.', retryInMs: 5000, terminal: false }]), 10)
    await settle()
    expect(status.server(first)).toMatchObject({ databases: undefined })
    expect(status.server(first)!.server?.chips.map(chip => chip.label)).toEqual(['1 Agent job', 'AG1 healthy'])
  })

  it('gives a peek at a database\'s last sampled runtime state, dated by the tick that sampled it (D3a)', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    expect(status.databaseRuntime(first, 'Archive')).toBeUndefined()
    const sampled = Date.now()
    fake.onEvent(tick([table('explorer.databases', [['Archive', '6', '0', '0', '0']])]), 10)
    await settle()
    expect(status.databaseRuntime(first, 'Archive')).toEqual({ at: sampled, row: { name: 'Archive', state: 6, userAccess: 0, readOnly: false, standby: false }, complete: true })
    // A database the complete list leaves out is plainly online; the caller (currentDatabaseRuntime) decides.
    expect(status.databaseRuntime(first, 'Sales')).toEqual({ at: sampled, row: undefined, complete: true })
    expect(status.databaseRuntime(second, 'Archive')).toBeUndefined()
    // An unchanged revision dates the rows already read to its own tick, and publishes nothing.
    vi.advanceTimersByTime(5000)
    const before = status.getSnapshot()
    fake.onEvent(tick([table('explorer.databases', [], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(status.databaseRuntime(first, 'Archive')?.at).toBe(sampled + 5000)
    expect(status.getSnapshot()).toBe(before)
    // While a changed revision is still being read, an unchanged tick cannot date the rows it replaces.
    vi.advanceTimersByTime(5000)
    const changed = table('explorer.databases', [['Archive', '0', '0', '0', '0']], { added: 0, removed: 0, changed: 1 })
    const heldId = (changed.tables[0].descriptor as unknown as { resultId: number }).resultId
    client.hold.add(heldId)
    fake.onEvent(tick([changed]), 10)
    vi.advanceTimersByTime(5000)
    fake.onEvent(tick([table('explorer.databases', [], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(status.databaseRuntime(first, 'Archive')?.at).toBe(sampled + 5000)
    client.hold.delete(heldId)
    client.holds.get(heldId)!()
    await settle()
    expect(status.databaseRuntime(first, 'Archive')).toMatchObject({ at: sampled + 10_000, row: { state: 0 } })
    // A probe that fails says nothing.
    fake.onEvent(tick([], [{ probe: 'explorer.databases', code: 'BLOCKED', message: 'Blocked.', retryInMs: 5000, terminal: false }]), 10)
    await settle()
    expect(status.databaseRuntime(first, 'Archive')).toBeUndefined()
  })

  it('leaves a database without progress when the progress probe is unavailable, and the server without chips while nothing runs', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    fake.onEvent({
      type: 'live.opened', seq: 0, source: 'explorer', probes: fake.params.probes.map(probe => ({
        probe: probe.probe, intervalMs: probe.intervalMs, minIntervalMs: 2000, maxIntervalMs: 300_000,
        ...probe.probe === 'explorer.progress' || probe.probe === 'explorer.availability' ? { state: 'unavailable' as const, reason: 'PERMISSION_DENIED' as const } : { state: 'ok' as const }
      }))
    }, 10)
    fake.onEvent(tick([table('explorer.databases', [['Restored', '1', '0', '0', '0']]), { probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [0] }]), 10)
    await settle()
    expect(status.server(first)!.databases?.get('Restored')?.words).toBe('Restoring')
    expect(status.server(first)!.server).toBeUndefined()
  })

  it('keeps sampling while the main window is minimized only when Object Explorer is in a popout window', async () => {
    status.dispose(); live.dispose()
    let hidden = false
    const pageListeners = new Set<() => void>()
    const page: PageVisibility = { hidden: () => hidden, subscribe: listener => { pageListeners.add(listener); return () => { pageListeners.delete(listener) } } }
    live = new LiveService({ client, settings, page, schedule: callback => callback() })
    status = new ExplorerStatusService({ live, connections, panes, settings, schedule: callback => callback() })
    const shown = { explorer: true, editor: true }
    const at = (explorer: 'grid' | 'window') => ({ explorer, editor: 'grid', results: 'closed', messages: 'closed', plan: 'closed', statistics: 'closed' } as const)
    panes.set(shown, at('window'))
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    hidden = true
    for (const listener of [...pageListeners]) listener()
    vi.advanceTimersByTime(defaultSettings['liveData.pauseAfterSeconds'] * 1000)
    await settle()
    expect(fake.updates).toEqual([])
    // Docked back into the minimized main window: it pauses, though Object Explorer still counts as shown.
    panes.set(shown, at('grid'))
    vi.advanceTimersByTime(defaultSettings['liveData.pauseAfterSeconds'] * 1000)
    await settle()
    expect(fake.updates).toEqual([{ paused: true }])
  })

  it('pauses while Object Explorer is hidden, and ends every view when the setting is turned off', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    panes.set({ explorer: false, editor: true })
    vi.advanceTimersByTime(defaultSettings['liveData.pauseAfterSeconds'] * 1000)
    await settle()
    expect(fake.updates).toEqual([{ paused: true }])
    panes.set({ explorer: true, editor: true })
    await settle()
    expect(fake.updates).toEqual([{ paused: true }, { paused: false }])
    // Object Explorer's Refresh samples the server at once.
    status.refresh(first)
    await settle()
    expect(fake.updates.at(-1)).toEqual({ refresh: true })
    settings.set({ 'liveData.explorerStatus': false })
    expect(fake.cancelled).toBe(true)
    expect(live.getSnapshot().handles).toEqual([])
    settings.set({ 'liveData.explorerStatus': true })
    expect(client.streams).toHaveLength(2)
  })

  it('opens no view while Object Explorer is hidden, so a server connected then runs no SQL until the pane shows', () => {
    panes.set({ explorer: false, editor: true })
    connections.add(info(first), { server: 'a' } as never)
    expect(client.streams).toHaveLength(0)
    panes.set({ explorer: true, editor: true })
    expect(client.streams.map(stream => stream.params.connectionId)).toEqual([first])
  })

  it('tries a view the server refused again when Object Explorer shows again, not before', async () => {
    connections.add(info(first), { server: 'a' } as never)
    streamOf(first).end({ ok: false, error: 'Too many live views are reading this server.', code: 'TOO_MANY_REQUESTS' })
    await settle()
    expect(client.streams).toHaveLength(1)
    // The ended view holds no slot in the window.
    expect(live.getSnapshot().handles).toEqual([])
    expect(status.server(first)).toMatchObject({ server: undefined, databases: undefined })
    panes.set({ explorer: false, editor: true })
    expect(client.streams).toHaveLength(1)
    panes.set({ explorer: true, editor: true })
    expect(client.streams).toHaveLength(2)
  })

  it('opens a BigQuery connection\'s own view of bigquery.explorer, whose running jobs become its node\'s chip', async () => {
    connections.add({ ...info(first), providerId: 'bigquery' } as ConnectionInfo, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' } as never)
    connections.add(info(second), { server: 'b' } as never)
    expect(client.streams.map(stream => [stream.params.connectionId, stream.params.source, stream.params.probes.map(probe => [probe.probe, probe.intervalMs])])).toEqual([
      [first, 'bigquery.explorer', [['explorer.bigquery', 10_000]]],
      [second, 'explorer', [['explorer.databases', 5000], ['explorer.progress', 5000], ['explorer.agent', 10_000], ['explorer.availability', 10_000], ['explorer.agentService', 10_000]]]
    ])
    expect(live.getSnapshot().handles.map(handle => handle.ownerKey)).toEqual(['explorer:' + first, 'explorer:' + second])
    const fake = streamOf(first)
    open(fake)
    const root = { parent: 0, kind: 'server', ref: { type: 'object', object: { kind: 'server' } } } as never
    const jobs = (count: number, more = 0) => ({ probe: 'explorer.bigquery', costMs: 1, effectiveIntervalMs: 10_000, metrics: [count], status: [{ id: 'more', value: more }] })
    // Nothing running: no chip.
    fake.onEvent(tick([jobs(0)]), 10)
    await settle()
    expect(rowStatus(status.server(first), root)).toBeUndefined()
    fake.onEvent(tick([jobs(3)]), 10)
    await settle()
    expect(rowStatus(status.server(first), root)).toMatchObject({ words: 'BigQuery: 3 jobs running', chips: [{ id: 'jobs', tone: 'running', label: '3 jobs' }] })
    // A dataset row has no chip.
    expect(rowStatus(status.server(first), { parent: 2, kind: 'database', ref: { type: 'object', object: { kind: 'bqDataset', name: 'sales' } } } as never)).toBeUndefined()
    // A count stopped at its cap reads "n+".
    fake.onEvent(tick([jobs(10_000, 1)]), 10)
    await settle()
    expect(rowStatus(status.server(first), root)?.chips[0].label).toBe('10,000+ jobs')
    // A probe that failed for good says nothing.
    fake.onEvent(tick([], [{ probe: 'explorer.bigquery', code: 'PERMISSION_DENIED', message: 'Denied.', retryInMs: 0, terminal: true }]), 10)
    await settle()
    expect(rowStatus(status.server(first), root)).toBeUndefined()
    // Hidden Object Explorer pauses it, as a SQL Server view.
    panes.set({ explorer: false, editor: true })
    vi.advanceTimersByTime(defaultSettings['liveData.pauseAfterSeconds'] * 1000)
    await settle()
    expect(fake.updates).toEqual([{ paused: true }])
    settings.set({ 'liveData.explorerStatus': false })
    expect(fake.cancelled).toBe(true)
  })

  it('takes only background slots, so the documents a user opens always find one', () => {
    const count = liveServiceLimits.background + 2
    for (let at = 0; at < count; at++) connections.add(info(`00000000-0000-4000-8000-${at.toString(16).padStart(12, '0')}`), { server: 's' + at } as never)
    expect(client.streams).toHaveLength(liveServiceLimits.background)
    expect(live.getSnapshot().handles).toHaveLength(count)
  })

  it('keeps status separate for distinct targets even when their server and login look equivalent', async () => {
    connections.add(info(first, { server: 'SQL01 ', login: 'CORP\\ana' }), { server: 'SQL01' } as never)
    connections.add(info(second, { server: 'sql01', login: 'corp\\ANA' }), { server: 'sql01' } as never)
    const other = '00000000-0000-4000-8000-000000000003'
    connections.add(info(other, { server: 'sql01', login: 'sa' }), { server: 'sql01' } as never)
    expect(client.streams.map(stream => stream.params.connectionId)).toEqual([first, second, other])
    const fake = streamOf(first)
    open(fake)
    fake.onEvent(tick([table('explorer.databases', [['Sales', '6', '0', '0', '0']])]), 10)
    await settle()
    expect(status.server(first)?.databases?.get('Sales')?.words).toBe('Offline')
    expect(status.server(second)?.databases).toBeUndefined()
    expect(status.server(other)?.databases).toBeUndefined()
    // Disconnecting one target ends only that target's view.
    connections.remove(first)
    await settle()
    expect(fake.cancelled).toBe(true)
    expect(client.streams).toHaveLength(3)
    expect(streamOf(second).cancelled).toBe(false)
    expect(status.server(first)).toBeUndefined()
    expect(live.getSnapshot().handles).toHaveLength(2)
  })
  it('uses a fresh status identity for a new handle or backend generation on the same target', () => {
    const connection = { targetId: first, id: second, generation: 1 }
    expect(statusKey(connection)).not.toBe(statusKey({ ...connection, generation: 2 }))
    expect(statusKey(connection)).not.toBe(statusKey({ ...connection, id: first }))
    expect(statusKey(connection)).not.toBe(statusKey({ ...connection, targetId: second }))
  })
  it('samples only connected visible targets, ending a probe before disconnect and reopening on a fresh handle', () => {
    class Connections extends SnapshotStore<readonly LiveConnection[]> { set(value: readonly LiveConnection[]) { this.publish(value) } }
    const source = new Connections([])
    status.dispose()
    status = new ExplorerStatusService({ live, connections: source, panes, settings, schedule: callback => callback() })
    const connection: LiveConnection = { ...info(first), targetId: second, options: { server: 'a' } as never }
    source.set([{ ...connection, inExplorer: false }])
    expect(client.streams).toHaveLength(0)
    source.set([{ ...connection, lifecycle: { state: 'connecting', attemptId: first } }])
    expect(client.streams).toHaveLength(0)
    source.set([{ ...connection, lifecycle: { state: 'connected', handle: { id: first, generation: 1 } } }])
    expect(client.streams).toHaveLength(1)
    source.set([{ ...connection, lifecycle: { state: 'disconnecting', handle: { id: first, generation: 1 }, attemptId: first } }])
    expect(streamOf(first).cancelled).toBe(true)
    expect(status.server(first)).toBeUndefined()
    source.set([{ ...connection, id: second, generation: 2, lifecycle: { state: 'connected', handle: { id: second, generation: 2 } } }])
    expect(client.streams).toHaveLength(2)
    expect(client.streams[1].params.connectionId).toBe(second)
  })

  it('says nothing of a database past a list cut at its row cap, rather than call it online', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    const rows = Array.from({ length: 1000 }, (_, at) => ['db' + String(at).padStart(5, '0'), '6', '0', '0', '0'])
    fake.onEvent(tick([table('explorer.databases', rows, undefined, { rowsRead: 1300 })]), 10)
    await settle()
    let server = status.server(first)!
    expect(server.complete).toBe(false)
    expect(rowStatus(server, database('db00999'))?.words).toBe('Offline')
    expect(rowStatus(server, database('db01200'))).toBeUndefined()
    // A whole list again: a database it does not name is online.
    fake.onEvent(tick([table('explorer.databases', [['db00001', '6', '0', '0', '0']])]), 10)
    await settle()
    server = status.server(first)!
    expect(server.complete).toBe(true)
    expect(rowStatus(server, database('db01200'))).toBe(onlineStatus)
  })

  it('drops rows it could not bring up to date, and reads the next revision whatever its diff', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    fake.onEvent(tick([table('explorer.databases', [['Sales', '0', '0', '1', '0']])]), 10)
    await settle()
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Read-only')
    // The changed revision was released before it was read (two quick samples): Read-only is no longer known to be true.
    const changed = table('explorer.databases', [['Sales', '6', '0', '0', '0']], { added: 0, removed: 0, changed: 1 })
    client.failing.add(changed.tables[0].descriptor.resultId)
    fake.onEvent(tick([changed]), 10)
    await settle()
    expect(status.server(first)!.databases).toBeUndefined()
    const reads = client.reads
    fake.onEvent(tick([table('explorer.databases', [['Sales', '6', '0', '0', '0']], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(client.reads).toBe(reads + 1)
    expect(status.server(first)!.databases?.get('Sales')).toMatchObject({ words: 'Offline', state: 'unavailable' })
  })

  it('keeps the newer rows when an older read finishes last', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    const older = table('explorer.databases', [['Sales', '0', '0', '1', '0']])
    client.hold.add(older.tables[0].descriptor.resultId)
    fake.onEvent(tick([older]), 10)
    fake.onEvent(tick([table('explorer.databases', [['Sales', '6', '0', '0', '0']], { added: 0, removed: 0, changed: 1 })]), 10)
    await settle()
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Offline')
    client.holds.get(older.tables[0].descriptor.resultId)!()
    await settle()
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Offline')
    // An unchanged revision after it is not read again, and keeps what the newer read said.
    fake.onEvent(tick([table('explorer.databases', [], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Offline')
  })

  it('shows nothing of an earlier subscription once the view subscribes again', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    fake.onEvent(tick([table('explorer.databases', [['Sales', '0', '0', '1', '0']]), table('explorer.progress', [['Sales', 'RESTORE LOG', '5']])]), 10)
    await settle()
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Restoring 5 %, Read-only')
    // Hidden long enough to go dormant, then shown: a new subscription, whose first sample brings no table yet.
    panes.set({ explorer: false, editor: true })
    vi.advanceTimersByTime(defaultSettings['liveData.stopAfterHiddenMinutes'] * 60_000 + 1000)
    await settle()
    expect(fake.cancelled).toBe(true)
    panes.set({ explorer: true, editor: true })
    await settle()
    const next = client.streams.at(-1)!
    expect(next).not.toBe(fake)
    open(next)
    next.onEvent(tick([{ probe: 'explorer.agent', costMs: 1, effectiveIntervalMs: 10_000, metrics: [0] }]), 10)
    await settle()
    expect(status.server(first)!.databases).toBeUndefined()
    // Its first table is read even though it reports no change: the rows before it belong to the old subscription.
    const reads = client.reads
    next.onEvent(tick([table('explorer.databases', [['Sales', '0', '0', '1', '0']], { added: 0, removed: 0, changed: 0 })]), 10)
    await settle()
    expect(client.reads).toBe(reads + 1)
    expect(status.server(first)!.databases?.get('Sales')?.words).toBe('Read-only')
  })

  it('takes a database\'s usability from its state: emergency mode is usable, a standby read-only', async () => {
    connections.add(info(first), { server: 'a' } as never)
    const fake = streamOf(first)
    open(fake)
    fake.onEvent(tick([table('explorer.databases', [['Em', '5', '0', '0', '0'], ['Standby', '0', '0', '0', '1'], ['Pending', '3', '0', '0', '0']])]), 10)
    await settle()
    const databases = status.server(first)!.databases!
    expect(databases.get('Em')).toMatchObject({ words: 'Emergency' })
    expect(databases.get('Em')!.state).toBeUndefined()
    expect(databases.get('Standby')).toMatchObject({ words: 'Standby, read-only', state: 'readOnly' })
    expect(databases.get('Pending')).toMatchObject({ words: 'Recovery pending', state: 'unavailable' })
  })

  it('refreshes only the view of the connection Refresh names, and opens again one that ended', async () => {
    connections.add(info(first), { server: 'a' } as never)
    connections.add(info(second), { server: 'b' } as never)
    const a = streamOf(first), b = streamOf(second)
    open(a)
    open(b)
    await settle()
    status.refresh(first)
    await settle()
    expect(a.updates).toEqual([{ refresh: true }])
    expect(b.updates).toEqual([])
    // Every probe stopped for good (the login's password was reset): the view ends, and F5 opens it again, once.
    a.end({ ok: true, value: { ended: 'failed', code: 'LOGIN_FAILED', message: 'Login failed. Refresh or reconnect to sign in again.', ticks: 1, elapsedMs: 10 } })
    await settle()
    expect(live.getSnapshot().handles.map(handle => handle.connectionId)).toEqual([second])
    status.refresh(first)
    await settle()
    expect(client.streams.map(stream => stream.params.connectionId)).toEqual([first, second, first])
    expect(b.updates).toEqual([])
    status.refresh('00000000-0000-4000-8000-0000000000ff')
    expect(client.streams).toHaveLength(3)
  })

  it('follows the visibility it is given, such as the Object Explorer container\'s', () => {
    status.dispose()
    let shown = false
    const listeners = new Set<() => void>()
    const visibility = { get: () => shown, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
    status = new ExplorerStatusService({ live, connections, panes, settings, visibility, schedule: callback => callback() })
    connections.add(info(first), { server: 'a' } as never)
    expect(client.streams).toHaveLength(0)
    shown = true
    for (const listener of [...listeners]) listener()
    expect(client.streams.map(stream => stream.params.connectionId)).toEqual([first])
  })
})

describe('Object Explorer\'s Refresh', () => {
  it('samples the refreshed node\'s server at once', () => {
    const handlers = new Map<string, (args?: unknown) => unknown>()
    const commands = { register: (id: string, handler: { run: (args?: unknown) => unknown }) => { handlers.set(id, handler.run); return { dispose: () => {} } } }
    const refreshed: (number | undefined)[] = [], sampled: (string | undefined)[] = []
    const node = { id: 7, connectionId: first, kind: 'database', lost: false, ref: { type: 'object', object: { kind: 'database', name: 'Sales' } } }
    const explorer = { menuNode: () => node, getSnapshot: () => ({ selected: 7 }), refresh: (id?: number) => { refreshed.push(id) } }
    const disposable = explorerContribution({ commands, documents: {}, connections: { isLive: () => true, get: () => undefined }, explorer, explorerStatus: { refresh: (id?: string) => { sampled.push(id) } } } as never, { writeClipboardText: async () => ({ ok: true, value: undefined }) } as never)
    handlers.get('explorer.refresh')!()
    expect(refreshed).toEqual([7])
    expect(sampled).toEqual([first])
    disposable.dispose()
  })
})

describe("BigQuery's Preview Rows command", () => {
  it('opens a query tab with the SELECT it stands for and previews the table, in its dataset only when the table is in the billing project', async () => {
    const handlers = new Map<string, { when?: (args?: unknown) => boolean; run: (args?: unknown) => unknown }>()
    const commands = { register: (id: string, handler: { when?: (args?: unknown) => boolean; run: (args?: unknown) => unknown }) => { handlers.set(id, handler); return { dispose: () => {} } } }
    const connection = { id: 'bq-1', server: 'varia-alpha', database: 'sales_home' }
    let node: unknown
    const table = (project: string, kind = 'bqTable') => ({ id: 3, connectionId: 'bq-1', kind, lost: false, ref: { type: 'object', object: { kind, project, dataset: 'sales', name: 'orders' } } })
    const explorer = { menuNode: () => node, getSnapshot: () => ({ selected: 3 }) }
    const newQuery = vi.fn((_sql: string, _name: unknown, _connection: string, _dataset: string) => ({ id: 'tab-1' }))
    const execute = vi.fn(async () => {})
    const disposable = explorerContribution({ commands, documents: { newQuery }, connections: { isLive: () => true, get: () => connection }, explorer, queries: { execute } } as never, {} as never)
    const preview = handlers.get('explorer.previewRows')!
    node = table('varia-alpha', 'bqView')
    expect(preview.when?.()).toBe(false)
    node = table('varia-alpha')
    expect(preview.when?.()).toBe(true)
    await preview.run()
    expect(newQuery.mock.calls[0][0]).toContain('SELECT *\nFROM `varia-alpha.sales.orders`\nLIMIT 1000;')
    expect(newQuery.mock.calls[0].slice(2)).toEqual(['bq-1', 'sales'])
    expect(execute).toHaveBeenCalledWith('tab-1', { project: 'varia-alpha', dataset: 'sales', table: 'orders' })
    // Another project's table: the tab keeps the connection's dataset, and the preview names the table in full.
    node = table('other-proj')
    await preview.run()
    expect(newQuery.mock.calls[1].slice(2)).toEqual(['bq-1', 'sales_home'])
    expect(execute).toHaveBeenLastCalledWith('tab-1', { project: 'other-proj', dataset: 'sales', table: 'orders' })
    disposable.dispose()
  })
})
