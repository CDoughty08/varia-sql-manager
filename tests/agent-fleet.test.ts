import { describe, expect, it, vi } from 'vitest'
import { agentLimits, agentPlatform } from '../src/shared/agent/catalog'
import {
  clampFleetMaxServers, clampFleetPollIntervalMs, computeFleetKpis, evaluateFleetEligibility, filterFleetRows,
  fleetBulkUnavailable, fleetLimits, fleetServicePollIntervalMs, groupFleetSelection, isFleetEligibleConnection,
  partitionFleetTargets, type FleetCandidateConnection, type FleetJobRow, type FleetServerState
} from '../src/shared/agent/fleet'
import { agentJobsProbe, agentServiceProbe } from '../src/shared/agent/jobs'
import { liveProbes } from '../src/shared/live/catalog'
import { FleetJobActivityService } from '../src/renderer/src/agent/FleetJobActivityService'
import { AgentJobStarts } from '../src/renderer/src/agent/AgentJobStarts'
import { AgentJobStatusService } from '../src/renderer/src/agent/AgentJobStatusService'
import { buildBoundedFleetTable, buildFleetRowRemap } from '../src/renderer/src/agent/FleetJobActivity'
import { SuspendSnapshotService } from '../src/renderer/src/agent/SuspendSnapshotService'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { suspendSnapshotSentences } from '../src/main/suspend-snapshot'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { fakeLive } from './fixtures/live-handle'
import { documentFixture } from './fixtures/documents'
import { PaneService } from '../src/renderer/src/services/panes'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { contextCommandIds } from '../src/shared/commands/menus'
import { argsFor, contextMenuLabel, menuForTarget } from '../src/renderer/src/menus/targets'

const jobCols = liveProbes[agentJobsProbe].tables![0]!.columns

function makeCandidate(overrides: Partial<FleetCandidateConnection> = {}): FleetCandidateConnection {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    targetId: overrides.targetId ?? crypto.randomUUID(),
    server: overrides.server ?? 'sql01.corp',
    displayName: overrides.displayName,
    color: overrides.color,
    environment: overrides.environment,
    providerId: overrides.providerId ?? 'sqlserver',
    engineEdition: overrides.engineEdition === undefined ? 3 : overrides.engineEdition,
    linux: overrides.linux ?? false,
    lost: overrides.lost,
    lifecycle: overrides.lifecycle ?? { state: 'connected' }
  }
}

class MutableConnectionsStore extends SnapshotStore<readonly LiveConnection[]> {
  set(next: readonly LiveConnection[]): void { this.publish(next) }
}

function makeLiveConnection(overrides: Partial<LiveConnection> & { id: string; server: string }): LiveConnection {
  return {
    database: 'master',
    serverVersion: '16.0',
    generation: 1,
    engineEdition: 3,
    linux: false,
    options: { ...connectionOptions, server: overrides.server },
    lifecycle: { state: 'connected', handle: { id: overrides.id, generation: 1 } },
    ...overrides
  }
}

function makeFleetRow(overrides: Partial<FleetJobRow> = {}): FleetJobRow {
  const connectionId = overrides.connectionId ?? 'conn-1'
  const jobId = overrides.jobId ?? '11111111-1111-1111-1111-111111111111'
  return {
    rowKey: `${connectionId}:${jobId}`,
    connectionId,
    serverLabel: overrides.serverLabel ?? 'SQL01',
    serverColor: overrides.serverColor,
    serverEnvironment: overrides.serverEnvironment,
    jobId,
    name: overrides.name ?? 'Nightly ETL',
    enabled: overrides.enabled ?? 'Yes',
    status: overrides.status ?? 'Idle',
    step: overrides.step ?? '',
    lastOutcome: overrides.lastOutcome ?? 'Succeeded',
    lastRun: overrides.lastRun ?? '2026-12-01 02:00:00',
    elapsed: overrides.elapsed ?? '',
    nextRun: overrides.nextRun ?? '2026-12-02 02:00:00',
    category: overrides.category ?? '[Uncategorized (Local)]',
    runnable: overrides.runnable ?? 'Yes',
    scheduled: overrides.scheduled ?? 'Yes',
    owner: overrides.owner ?? 'sa',
    created: overrides.created ?? '2025-01-01',
    tone: overrides.tone ?? ''
  }
}

function makeJobsTable(rows: readonly (readonly string[])[]) {
  return {
    probe: agentJobsProbe,
    index: 0,
    mode: 'snapshot' as const,
    descriptor: {
      generation: 1,
      resultId: 1,
      index: 0,
      batchNumber: 0,
      iteration: 0,
      kind: 'rows' as const,
      columns: jobCols.map(col => ({ name: col.name, dataType: col.dataType, wire: 'text' as const, nullable: true })),
      rowsRead: rows.length,
      rowsStored: rows.length,
      rowsAvailable: rows.length,
      bytesStored: 0,
      truncatedCells: 0,
      state: 'complete' as const,
      incomplete: false
    },
    handle: {
      getSnapshot: () => ({ rowsRead: rows.length, rowsStored: rows.length, rowsAvailable: rows.length, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }),
      subscribe: () => () => {},
      getWindow: async (first: number, count: number, o?: { colStart?: number; colEnd?: number }) => {
        const colStart = o?.colStart ?? 0
        const colEnd = o?.colEnd ?? jobCols.length
        const width = colEnd - colStart
        const actual = Math.max(0, Math.min(count, rows.length - first))
        const text = new Array<string>(actual * width)
        const flags = new Uint8Array(actual * width)
        for (let r = 0; r < actual; r++) {
          for (let c = 0; c < width; c++) {
            text[r * width + c] = rows[first + r]![colStart + c] ?? ''
          }
        }
        return { first, count: actual, colStart, colEnd, text, flags }
      },
      peekWindow: () => undefined,
      prefetch: () => {},
      measure: async () => ({ rows: 0, widths: new Uint16Array(0) })
    }
  }
}

describe('Fleet Job Activity platform gating and budget caps', () => {
  it('filters strictly via agentPlatform(): excludes Express (4), Azure SQL DB (5), Synapse (6/11), Fabric (12), unknown, BigQuery and disconnected', () => {
    for (const edition of [1, 2, 3, 8]) {
      expect(agentPlatform(edition, false)).not.toBeNull()
      expect(isFleetEligibleConnection(makeCandidate({ engineEdition: edition, linux: false }))).toBe(true)
    }
    expect(isFleetEligibleConnection(makeCandidate({ engineEdition: 3, linux: true }))).toBe(true)

    for (const edition of [4, 5, 6, 9, 11, 12]) {
      expect(agentPlatform(edition, false)).toBeNull()
      const res = evaluateFleetEligibility(makeCandidate({ engineEdition: edition }))
      expect(res.eligible).toBe(false)
      expect(res.reason).toBe('unsupportedEdition')
    }

    const unknownEdition = evaluateFleetEligibility({ ...makeCandidate(), engineEdition: undefined })
    expect(unknownEdition.eligible).toBe(false)
    expect(unknownEdition.reason).toBe('unsupportedEdition')

    const bq = evaluateFleetEligibility(makeCandidate({ providerId: 'bigquery', engineEdition: 3 }))
    expect(bq.eligible).toBe(false)
    expect(bq.reason).toBe('bigquery')

    const lost = evaluateFleetEligibility(makeCandidate({ lost: true }))
    expect(lost.eligible).toBe(false)
    expect(lost.reason).toBe('disconnected')

    const disconnecting = evaluateFleetEligibility(makeCandidate({ lifecycle: { state: 'disconnected' } }))
    expect(disconnecting.eligible).toBe(false)
    expect(disconnecting.reason).toBe('disconnected')
  })

  it('enforces concurrency cap (default 16, max 24) and slower poll interval (>= 15 s)', () => {
    expect(fleetLimits.defaultMaxServers).toBe(16)
    expect(fleetLimits.maxServersCap).toBe(24)
    expect(fleetLimits.minPollIntervalMs).toBe(15_000)

    expect(clampFleetMaxServers(undefined)).toBe(16)
    expect(clampFleetMaxServers(0)).toBe(1)
    expect(clampFleetMaxServers(20)).toBe(20)
    expect(clampFleetMaxServers(64)).toBe(24)

    expect(clampFleetPollIntervalMs(undefined)).toBe(15_000)
    expect(clampFleetPollIntervalMs(2_000)).toBe(15_000)
    expect(clampFleetPollIntervalMs(5_000)).toBe(15_000)
    expect(clampFleetPollIntervalMs(30_000)).toBe(30_000)
    expect(clampFleetPollIntervalMs(999_999)).toBe(300_000)
    expect(fleetServicePollIntervalMs(15_000)).toBe(30_000)
    expect(fleetServicePollIntervalMs(60_000)).toBe(60_000)
  })

  it('partitions 20 eligible + 3 ineligible servers cleanly with overflow reporting', () => {
    const eligible = Array.from({ length: 20 }, (_, i) => makeCandidate({ id: `sql-${i}`, targetId: `target-${i}`, server: `sql-${i}.corp`, engineEdition: 3 }))
    const ineligible = [
      makeCandidate({ id: 'express', server: 'express.corp', engineEdition: 4 }),
      makeCandidate({ id: 'azuresql', server: 'azure.database.windows.net', engineEdition: 5 }),
      makeCandidate({ id: 'bq', server: 'my-gcp-project', providerId: 'bigquery' })
    ]
    const defaultPart = partitionFleetTargets([...eligible, ...ineligible])
    expect(defaultPart.active).toHaveLength(16)
    expect(defaultPart.overflow).toHaveLength(4)
    expect(defaultPart.excluded).toHaveLength(3)

    const raisedPart = partitionFleetTargets([...eligible, ...ineligible], { maxServers: 24 })
    expect(raisedPart.active).toHaveLength(20)
    expect(raisedPart.overflow).toHaveLength(0)

    const scopedPart = partitionFleetTargets([...eligible, ...ineligible], {
      preferredIds: ['target-18', 'express', 'target-19', 'bq'],
      scopedToPreferred: true
    })
    expect(scopedPart.active.map(c => c.id)).toEqual(['sql-18', 'sql-19'])
    expect(scopedPart.overflow).toHaveLength(0)
  })
})

describe('Fleet KPIs, filtering and per-server bulk grouping', () => {
  const rows: FleetJobRow[] = [
    makeFleetRow({ connectionId: 's1', serverLabel: 'PROD-01', serverEnvironment: 'Production', jobId: '11111111-1111-1111-1111-111111111111', name: 'Billing ETL', status: 'Executing', lastOutcome: 'Succeeded', tone: 'running' }),
    makeFleetRow({ connectionId: 's1', serverLabel: 'PROD-01', serverEnvironment: 'Production', jobId: '22222222-2222-2222-2222-222222222222', name: 'Backup Log', status: 'Idle', lastOutcome: 'Failed', tone: 'error' }),
    makeFleetRow({ connectionId: 's2', serverLabel: 'DEV-01', serverEnvironment: 'Development', jobId: '33333333-3333-3333-3333-333333333333', name: 'Index Rebuild', enabled: 'No', status: 'Idle', lastOutcome: 'Succeeded', tone: 'muted' })
  ]
  const servers: FleetServerState[] = [
    { connectionId: 's1', server: 'prod01', label: 'PROD-01', environment: 'Production', linux: false, status: 'live', availability: 'running', jobCount: 2, runningCount: 1, failedCount: 1, disabledCount: 0, truncated: false },
    { connectionId: 's2', server: 'dev01', label: 'DEV-01', environment: 'Development', linux: false, status: 'live', availability: 'running', jobCount: 1, runningCount: 0, failedCount: 0, disabledCount: 1, truncated: false }
  ]

  it('computes accurate Fleet KPIs and server issue counts', () => {
    expect(computeFleetKpis(rows, servers)).toEqual({
      running: 1,
      failed: 1,
      disabled: 1,
      serversActive: 2,
      serversWithIssues: 1
    })
  })

  it('filters by server chip, KPI view, outcome and search text', () => {
    expect(filterFleetRows(rows, { view: 'running', serverIds: [], outcome: '', text: '' }).map(r => r.name)).toEqual(['Billing ETL'])
    expect(filterFleetRows(rows, { view: 'failed', serverIds: [], outcome: '', text: '' }).map(r => r.name)).toEqual(['Backup Log'])
    expect(filterFleetRows(rows, { view: 'disabled', serverIds: [], outcome: '', text: '' }).map(r => r.name)).toEqual(['Index Rebuild'])
    expect(filterFleetRows(rows, { view: 'all', serverIds: ['s2'], outcome: '', text: '' }).map(r => r.name)).toEqual(['Index Rebuild'])
    expect(filterFleetRows(rows, { view: 'all', serverIds: [], outcome: 'Failed', text: '' }).map(r => r.name)).toEqual(['Backup Log'])
    expect(filterFleetRows(rows, { view: 'all', serverIds: [], outcome: '', text: 'production' }).map(r => r.name)).toEqual(['Billing ETL', 'Backup Log'])
  })

  it('groups selection per server, identifies Production targets and enforces per-server cap', () => {
    const plan = groupFleetSelection(rows)
    expect(plan.groups).toHaveLength(2)
    expect(plan.groups[0]!.connectionId).toBe('s1')
    expect(plan.groups[0]!.isProduction).toBe(true)
    expect(plan.groups[0]!.jobs).toHaveLength(2)
    expect(plan.groups[1]!.connectionId).toBe('s2')
    expect(plan.groups[1]!.isProduction).toBe(false)
    expect(plan.productionServers).toHaveLength(1)
    expect(plan.overServerCap).toHaveLength(0)

    const tooMany = Array.from({ length: agentLimits.startJobs + 1 }, (_, i) =>
      makeFleetRow({ connectionId: 's1', jobId: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, name: `Job ${i}` })
    )
    expect(fleetBulkUnavailable(tooMany, false, 'startJob')).toContain('at most 100 jobs per server')
  })
})

describe('FleetJobActivityService live subscriptions and per-server bulk execution', () => {
  it.each(['enable', 'startJob'] as const)('keeps healthy replies and queued %s jobs when another server drops', async verb => {
    const { documents } = documentFixture()
    const servers = ['A', 'B'].map(id => makeLiveConnection({ id, targetId: id, server: id }))
    const connections = new MutableConnectionsStore(servers)
    let reply!: () => void
    const success = { ok: true as const, value: { steps: [], messages: [], elapsedMs: 1 } }
    const executeObjectAction = vi.fn(async () => success)
    executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(success) }))
    const api = { executeObjectAction }
    const status = new AgentJobStatusService({ connections, api, live: fakeLive() })
    const starts = new AgentJobStarts({ connections, api, status, workspace: { active: 'sql', switchTo: () => true }, notifications: { notify: vi.fn() }, view: vi.fn() })
    const service = new FleetJobActivityService({ api, documents, panes: new PaneService(), live: fakeLive(), connections, starts })
    service.open()
    const rows = ['A1', 'A2', 'B1'].map(name => makeFleetRow({ name, connectionId: name[0], serverLabel: name[0], jobId: crypto.randomUUID() }))
    const run = service.runBulk(verb, rows)
    expect(executeObjectAction).toHaveBeenCalledTimes(1)
    connections.set([servers[0]])
    reply()
    await run
    const lines = service.getSnapshot().bulk!.lines
    expect(lines.map(line => [line.name, line.state])).toEqual([['A1', 'done'], ['A2', 'done'], ['B1', 'skipped']])
    expect(executeObjectAction).toHaveBeenCalledTimes(2)
    if (verb === 'startJob') expect(lines[0].activity?.label).toBe('View activity')
    service.dispose()
    starts.dispose()
    status.dispose()
  })

  it.each(['cancel', 'close', 'replace', 'confirm', 'relabel'] as const)('never lets an old Fleet batch send or publish across %s', async mode => {
    const { documents } = documentFixture()
    const connection = makeLiveConnection({ id: 'conn-1', targetId: 'target', server: 'SQL01', environment: 'Production' })
    const connections = new MutableConnectionsStore([connection])
    const live = fakeLive()
    let reply!: () => void
    const success = { ok: true as const, value: { steps: [], messages: [], elapsedMs: 1 } }
    const executeObjectAction = vi.fn(async () => success)
    executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(success) }))
    const api = { executeObjectAction }
    const status = new AgentJobStatusService({ connections, api, live: fakeLive() })
    const notifications = { notify: vi.fn() }
    const starts = new AgentJobStarts({ connections, api, status, workspace: { active: 'sql', switchTo: () => true }, notifications, view: vi.fn() })
    const service = new FleetJobActivityService({ api, documents, panes: new PaneService(), live, connections, starts, notifications })
    const id = service.open()
    const rows = ['First', 'Second'].map(name => makeFleetRow({ name, serverEnvironment: 'Production', jobId: crypto.randomUUID(), targetId: 'target' }))
    const review = service.prepareBulk('startJob', rows)
    const replace = () => connections.set([{ ...connection, generation: 2, lifecycle: { state: 'connected', handle: { id: connection.id, generation: 2 } } }])
    if (mode === 'confirm' || mode === 'relabel') {
      if (mode === 'confirm') replace()
      else {
        connections.set([{ ...connection, environment: 'Test' }])
        connections.set([connection])
      }
      await review.confirm()
      await review.confirm()
      expect(executeObjectAction).not.toHaveBeenCalled()
      expect(notifications.notify).toHaveBeenCalledOnce()
      expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warning', message: expect.stringContaining('selected servers changed') }))
    } else {
      const run = review.confirm()
      expect(executeObjectAction).toHaveBeenCalledTimes(1)
      if (mode === 'cancel') service.stopBulk()
      else if (mode === 'replace') replace()
      else { service.closed(id); service.open() }
      if (mode !== 'cancel') {
        await service.runBulk('enable', [rows[1]])
        expect(service.getSnapshot().bulk?.verb).toBe('enable')
      }
      const next = live.handles.at(-1)!, refreshes = next.refreshes
      reply()
      await run
      if (mode === 'cancel') expect(service.getSnapshot().bulk?.lines.map(line => line.state)).toEqual(['done', 'skipped'])
      else {
        expect(service.getSnapshot().bulk?.verb).toBe('enable')
        expect(next.refreshes).toBe(refreshes)
      }
      expect(executeObjectAction).toHaveBeenCalledTimes(mode === 'cancel' ? 1 : 2)
      await service.runBulk('startJob', [rows[1]])
      expect(service.getSnapshot().bulk?.lines[0].state).toBe('done')
    }
    service.dispose()
    starts.dispose()
    status.dispose()
  })

  it('keeps the servers it was opened for through their reconnects and a merge into another target', () => {
    const { documents } = documentFixture()
    const server = (id: string, targetId: string) => makeLiveConnection({ id, targetId, server: targetId })
    const connections = new MutableConnectionsStore([server('a1', 'a'), server('b1', 'b'), server('c1', 'c')])
    const service = new FleetJobActivityService({ api: { executeObjectAction: vi.fn() }, documents, panes: new PaneService(), live: fakeLive(), connections, staggerWaveMs: 0 })
    const shown = () => service.getSnapshot().servers.map(item => item.connectionId)
    try {
      service.open({ connectionIds: ['b1', 'a1'] })
      expect(shown()).toEqual(['b1', 'a1'])
      connections.set([server('c1', 'c')])
      expect(shown()).toEqual([])
      connections.set([server('a2', 'a'), server('b2', 'b'), server('c1', 'c')])
      expect(shown()).toEqual(['b2', 'a2'])
      // The reconnect found the server already open under another target.
      connections.set([server('a2', 'a'), server('c1', 'c')])
      service.coalesceScope('b', 'c')
      expect(shown()).toEqual(['c1', 'a2'])
      service.includeAllServers()
      service.coalesceScope('a', 'c')
      expect([service.getSnapshot().scopedIds, shown()]).toEqual([undefined, ['a2', 'c1']])
    } finally { service.dispose() }
  })

  it('shows the surviving connection once the workbench merges a chosen server into another target', () => {
    const f = workbenchFixture(), uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const from = uuid(1), to = uuid(2), shown = () => f.fleetJobActivity.getSnapshot().servers.map(item => item.connectionId)
    const accept = (targetId: string, id: string, generation: number) => {
      const attempt = f.connections.beginConnect(connectionOptions, generation, targetId)!
      const authentication = { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } } as const
      expect(f.connections.accept({ ...connectionInfo(id, generation), engineEdition: 3 }, connectionOptions, targetId, authentication, attempt).status).toBe('accepted')
    }
    try {
      accept(from, uuid(50), 1)
      f.fleetJobActivity.open({ connectionIds: [uuid(50)] })
      expect(shown()).toEqual([uuid(50)])
      f.connections.markLostBefore(2)
      accept(to, uuid(51), 2)
      expect(shown()).toEqual([])
      f.targets.coalesceTarget(from, to, uuid(51))
      expect(shown()).toEqual([uuid(51)])
    } finally { f.dispose() }
  })

  it('allows all five jobs to start again after a fresh Fleet list and server clock, including displaced jobs', async () => {
    const { documents } = documentFixture()
    const connection = makeLiveConnection({ id: 'conn-1', targetId: 'target', server: 'SQL01' })
    const connections = new MutableConnectionsStore([connection])
    const live = fakeLive(), watches = fakeLive()
    const api = { executeObjectAction: vi.fn(async () => ({ ok: true as const, value: { steps: [], messages: [], elapsedMs: 1 } })) }
    const status = new AgentJobStatusService({ connections, api, live: watches })
    const starts = new AgentJobStarts({ connections, api, status, workspace: { active: 'sql', switchTo: () => true }, notifications: { notify: vi.fn() }, view: vi.fn() })
    const service = new FleetJobActivityService({ api, documents, panes: new PaneService(), live, connections, starts })
    try {
      service.open()
      const jobs = Array.from({ length: 5 }, (_, index) => makeFleetRow({ name: `Job ${index}`, jobId: crypto.randomUUID() }))
      await service.runBulk('startJob', jobs)
      expect(api.executeObjectAction).toHaveBeenCalledTimes(5)
      const metrics = Array.from({ length: 3 }, () => [1, 1, 2, 20261214090010, 1, 20261201020000]).flat()
      watches.handles.at(-1)!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
        { probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 5000, metrics: [...metrics, 20261214090012] }
      ] })
      expect(starts.unresolvedCount).toBe(0)
      await service.runBulk('startJob', jobs.slice(0, 2))
      expect(api.executeObjectAction).toHaveBeenCalledTimes(5)
      const list = live.handles[0]!
      const table = makeJobsTable(jobs.map(job => jobCols.map(col =>
        col.id === 'lastRun' ? '2026-12-14 09:00:10' : String(job[col.id as keyof FleetJobRow] ?? ''))))
      list.tables.set(`${agentJobsProbe}:0`, table as never)
      list.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [
        { probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 0, descriptor: table.descriptor as never, revision: 1 }] }
      ] })
      await vi.waitFor(() => expect(service.getSnapshot().rows).toHaveLength(5))
      expect(starts.unresolvedCount).toBe(0)
      await service.runBulk('startJob', jobs)
      expect(api.executeObjectAction).toHaveBeenCalledTimes(10)
    } finally {
      service.dispose()
      starts.dispose()
      status.dispose()
    }
  })

  it('subscribes only to Agent-capable servers with >= 15 s poll interval, respects cap 16 -> 24, merges rows and runs per-server bulk actions', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conns: LiveConnection[] = [
      ...Array.from({ length: 18 }, (_, i) => makeLiveConnection({
        id: `conn-${i}`,
        targetId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        server: `sql${i}.corp`,
        displayName: `SQL-${i}`,
        color: i === 0 ? '#e05252' : '#4a90d9',
        environment: i === 0 ? 'Production' : 'Staging',
        engineEdition: 3
      })),
      makeLiveConnection({ id: 'express', server: 'express.corp', engineEdition: 4 }),
      makeLiveConnection({ id: 'azure', server: 'azure.database.windows.net', engineEdition: 5 }),
      makeLiveConnection({ id: 'bq', server: 'gcp-proj', providerId: 'bigquery', engineEdition: undefined })
    ]
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>(conns)

    const live = fakeLive()

    const executed: { readonly action: string; readonly connectionId: string; readonly jobId?: string; readonly name?: string }[] = []
    const api = {
      executeObjectAction: vi.fn(async (params: { action: string; connectionId: string; target: { name?: string }; agentIdentity?: { jobId: string } }) => {
        executed.push({ action: params.action, connectionId: params.connectionId, jobId: params.agentIdentity?.jobId, name: params.target.name })
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: params.action }], messages: [], elapsedMs: 1 } }
      })
    }
    const suspendSnapshots = new SuspendSnapshotService({})
    const status = new AgentJobStatusService({ api: api as never, live: fakeLive(), connections: connectionsStore })
    const starts = new AgentJobStarts({ api: api as never, status, connections: connectionsStore, workspace: { active: 'sql', switchTo: () => true }, notifications: { notify: vi.fn() }, view: vi.fn() })
    const service = new FleetJobActivityService({
      api: api as never,
      starts,
      documents,
      panes,
      live,
      connections: connectionsStore,
      suspendSnapshots,
      preSuspendRefreshTimeoutMs: 0
    })

    const docId = service.open()
    expect(docId).toBeTruthy()
    // Default cap is 16: only 16 Agent-capable SQL Servers open; Express, Azure SQL DB and BigQuery are excluded.
    expect(live.handles).toHaveLength(16)
    expect(live.handles.map(item => item.spec.connectionId)).not.toContain('express')
    expect(live.handles.map(item => item.spec.connectionId)).not.toContain('azure')
    expect(live.handles.map(item => item.spec.connectionId)).not.toContain('bq')
    expect(service.getSnapshot().overflowServers).toHaveLength(2)
    expect(service.getSnapshot().excludedCount).toBe(3)

    // Every subscription uses fleet poll interval >= 15 s (and service >= 30 s).
    for (const item of live.handles) {
      const listProbe = item.spec.probes.find(p => p.probe === agentJobsProbe)
      const svcProbe = item.spec.probes.find(p => p.probe === agentServiceProbe)
      expect(listProbe?.intervalMs).toBeGreaterThanOrEqual(15_000)
      expect(svcProbe?.intervalMs).toBeGreaterThanOrEqual(30_000)
    }

    // Raising cap to 24 admits the 2 waiting servers without recreating the original 16.
    service.setMaxServers(24)
    expect(live.handles).toHaveLength(18)
    expect(service.getSnapshot().overflowServers).toHaveLength(0)

    // Feed live job rows into conn-0 and conn-1.
    const row0 = ['Billing ETL', 'Yes', 'Executing', '1', 'Succeeded', '2026-12-01 01:00:00', '00:01:20', '2026-12-02 01:00:00', 'ETL', 'Yes', 'Yes', 'sa', '11111111-1111-1111-1111-111111111111', '2025-01-01', 'running']
    const row1 = ['Nightly Cleanup', 'Yes', 'Idle', '', 'Failed', '2026-12-01 02:00:00', '', '2026-12-02 02:00:00', 'Maint', 'Yes', 'Yes', 'sa', '22222222-2222-2222-2222-222222222222', '2025-01-01', 'error']
    const row1Disabled = ['Legacy Export', 'No', 'Idle', '', 'Succeeded', '', '', '', 'Export', 'Yes', 'No', 'sa', '33333333-3333-3333-3333-333333333333', '2025-01-01', 'muted']

    live.handles[0]!.set({ status: 'live' })
    live.handles[0]!.tables.set(`${agentJobsProbe}:0`, makeJobsTable([row0]) as never)
    live.handles[0]!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    live.handles[1]!.set({ status: 'live' })
    live.handles[1]!.tables.set(`${agentJobsProbe}:0`, makeJobsTable([row1, row1Disabled]) as never)
    live.handles[1]!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })

    await vi.waitFor(() => {
      expect(service.getSnapshot().rows).toHaveLength(3)
    })

    expect(service.getSnapshot().kpis).toEqual({
      running: 1,
      failed: 1,
      disabled: 1,
      serversActive: 18,
      serversWithIssues: 1
    })

    // Select jobs across conn-0 and conn-1 and run Start: dispatches per server cleanly.
    const selected = service.getSnapshot().rows.filter(r => r.name === 'Billing ETL' || r.name === 'Nightly Cleanup')
    service.setSelection(selected)
    await service.runBulk('startJob')
    expect(executed).toEqual([
      { action: 'startJob', connectionId: 'conn-0', jobId: '11111111-1111-1111-1111-111111111111', name: 'Billing ETL' },
      { action: 'startJob', connectionId: 'conn-1', jobId: '22222222-2222-2222-2222-222222222222', name: 'Nightly Cleanup' }
    ])
    expect(service.getSnapshot().bulk?.running).toBe(false)
    expect(service.getSnapshot().bulk?.lines.every(line => line.state === 'done')).toBe(true)
    expect(status.getSnapshot().jobs).toHaveLength(2)
    starts.dispose()
    status.dispose()

    // Single-server Maintenance Suspend from Fleet JAM disables only enabled jobs and records snapshot.
    const conn1Rows = service.getSnapshot().rows.filter(r => r.connectionId === 'conn-1')
    service.setSelection(conn1Rows)
    const suspended = await service.suspendSingleServerSelection('Patch window')
    expect(suspended.disabledCount).toBe(1)
    expect(suspended.uncertainCount).toBe(0)
    expect(suspended.alreadyDisabledCount).toBe(1)
    expect(suspended.failedCount).toBe(0)
    expect(suspended.skippedCount).toBe(0)
    expect(suspended.snapshot?.originallyEnabledJobIds).toEqual(['22222222-2222-2222-2222-222222222222'])
    expect(suspended.snapshot?.alreadyDisabledJobIds).toEqual(['33333333-3333-3333-3333-333333333333'])

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('H2: persists snapshot when Fleet tab closes mid-run, skips unsent post-disconnect jobs, and separates uncertain from confirmed disables', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const targetId = '11111111-1111-4111-8111-111111111111'
    const conn = makeLiveConnection({ id: 'conn-1', targetId, server: 'prod01.corp', environment: 'Production', engineEdition: 3 })
    const connectionsStore = new MutableConnectionsStore([conn])
    const live = fakeLive()
    const suspendSnapshots = new SuspendSnapshotService({})

    let callIndex = 0
    const api = {
      executeObjectAction: vi.fn(async () => {
        callIndex++
        if (callIndex === 1) {
          return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
        }
        if (callIndex === 2) {
          // Mid-flight connection drop -> uncertain, then connection goes offline before job 3 is sent!
          connectionsStore.set([{ ...conn, lost: true }])
          return { ok: false as const, error: 'Connection lost', code: 'CONNECTION_LOST' as const }
        }
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
      })
    }

    const service = new FleetJobActivityService({ api: api as never, documents, panes, live, connections: connectionsStore, suspendSnapshots })
    const docId = service.open()
    const rows: FleetJobRow[] = [
      makeFleetRow({ connectionId: 'conn-1', targetId, serverLabel: 'prod01.corp', jobId: '11111111-1111-1111-1111-111111111111', name: 'Job 1', enabled: 'Yes' }),
      makeFleetRow({ connectionId: 'conn-1', targetId, serverLabel: 'prod01.corp', jobId: '22222222-2222-2222-2222-222222222222', name: 'Job 2', enabled: 'Yes' }),
      makeFleetRow({ connectionId: 'conn-1', targetId, serverLabel: 'prod01.corp', jobId: '33333333-3333-3333-3333-333333333333', name: 'Job 3', enabled: 'Yes' })
    ]

    const result = await service.suspendSingleServerSelection('Patch 1', rows)
    // Job 1 confirmed disabled, Job 2 uncertain mid-flight (counted in uncertainCount & failedCount, NOT disabledCount), Job 3 skipped unsent!
    expect(result.disabledCount).toBe(1)
    expect(result.uncertainCount).toBe(1)
    expect(result.failedCount).toBe(1)
    expect(result.skippedCount).toBe(1)
    expect(api.executeObjectAction).toHaveBeenCalledTimes(2)
    expect(result.snapshot?.originallyEnabledJobIds).toEqual([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222'
    ])
    // Job 3 was never sent, so its bulk line is 'skipped' and it is NOT in the snapshot.
    expect(service.getSnapshot().bulk?.lines[2]?.state).toBe('skipped')

    // Now test closing the Fleet tab mid-run: Job 1 still gets saved in the snapshot!
    connectionsStore.set([conn])
    let closeMidRunCalls = 0
    api.executeObjectAction.mockImplementation(async () => {
      closeMidRunCalls++
      if (closeMidRunCalls === 1) {
        service.closed(docId)
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
      }
      return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
    })
    const docId2 = service.open()
    expect(docId2).toBeTruthy()
    const midClose = await service.suspendSingleServerSelection('Mid-close test', rows.slice(0, 2))
    expect(midClose.disabledCount).toBe(1)
    expect(midClose.skippedCount).toBe(1)
    expect(midClose.snapshot?.originallyEnabledJobIds).toEqual(['11111111-1111-1111-1111-111111111111'])
    expect(suspendSnapshots.forServer({ server: conn.server, targetId })).toHaveLength(2)

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('H3: service-probe ticks rebuild from current connections, not a stale initial partition closure', () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn1 = makeLiveConnection({ id: 'conn-1', server: 'sql1.corp', engineEdition: 3 })
    const conn2 = makeLiveConnection({ id: 'conn-2', server: 'sql2.corp', engineEdition: 3 })
    const connectionsStore = new MutableConnectionsStore([conn1])
    const live = fakeLive()
    const service = new FleetJobActivityService({
      api: { executeObjectAction: vi.fn() } as never,
      documents,
      panes,
      live,
      connections: connectionsStore
    })

    service.open()
    expect(service.getSnapshot().servers.map(s => s.connectionId)).toEqual(['conn-1'])

    // A second server connects later -> both conn-1 and conn-2 are active.
    connectionsStore.set([conn1, conn2])
    expect(service.getSnapshot().servers.map(s => s.connectionId)).toEqual(['conn-1', 'conn-2'])

    // Now deliver a service-probe tick on conn-1 (which opened under the old 1-server partition!).
    live.handles[0]!.deliver({
      type: 'live.tick',
      seq: 2,
      sampledAt: 2,
      samples: [{ probe: agentServiceProbe, costMs: 1, effectiveIntervalMs: 30_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }]
    })
    // Both servers must remain present (stale closure must NOT drop conn-2!).
    expect(service.getSnapshot().servers.map(s => s.connectionId)).toEqual(['conn-1', 'conn-2'])

    service.dispose()
  })

  it('H4: buildFleetRowRemap tracks selection by rowKey and deselects removed rows instead of shifting onto another server', () => {
    const devRow = makeFleetRow({ connectionId: 'dev', serverLabel: 'DEV-01', jobId: '11111111-1111-1111-1111-111111111111', name: 'Dev Job' })
    const prodRow = makeFleetRow({ connectionId: 'prod', serverLabel: 'PROD-01', serverEnvironment: 'Production', jobId: '22222222-2222-2222-2222-222222222222', name: 'Prod Billing' })
    const oldRows = [devRow, prodRow]
    // After filtering out devRow, prodRow moves from view row 1 -> view row 0.
    const nextRows = [prodRow]
    const remap = buildFleetRowRemap(oldRows, r => r, nextRows, r => r, false)
    // Old row 0 (devRow) is gone -> MUST map to -1 (deselected), NEVER 0 (prodRow)!
    expect(remap(0)).toBe(-1)
    // Old row 1 (prodRow) moved to view row 0 -> follows prodRow accurately!
    expect(remap(1)).toBe(0)
  })

  it('registers agent.fleetJobActivity and agent.refreshFleetJobs in the workbench and respects Express exclusion', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.api.push(readyBackend())
      await Promise.resolve()
      // Express-only connection cannot open Fleet JAM.
      fixture.connections.add({ ...connectionInfo('exp1'), engineEdition: 4 }, connectionOptions)
      expect(fixture.commands.isEnabled('agent.fleetJobActivity')).toBe(false)

      // Adding an Enterprise SQL Server enables Fleet JAM and opens its custom document.
      fixture.connections.add({ ...connectionInfo('ent1'), engineEdition: 3 }, connectionOptions)
      expect(fixture.commands.isEnabled('agent.fleetJobActivity')).toBe(true)
      await fixture.commands.execute('agent.fleetJobActivity', undefined, 'palette')
      expect(fixture.documents.active?.kind).toBe('agentFleetJobActivity')
      expect(fixture.commands.isEnabled('agent.refreshFleetJobs')).toBe(true)
    } finally {
      fixture.dispose()
    }
  })

  it('runs the row menu of Job Activity Monitor on the Fleet jobs, each on its own server', async () => {
    const fixture = workbenchFixture()
    try {
      const { api, commands, documents, fleetJobActivity, jobActivity, logViewer, jobDocuments } = fixture
      api.push(readyBackend())
      await Promise.resolve()
      for (const server of ['test', 'prod']) {
        fixture.connections.add({ ...connectionInfo(server), server, displayName: server, engineEdition: 3, ...server === 'prod' ? { environment: 'Production' } : {} }, connectionOptions)
      }
      const tabId = fleetJobActivity.open()
      const target = { kind: 'jobActivity', tabId, fleet: true } as const, args = argsFor(target)
      expect(args.tabId).toBe(tabId)
      expect(contextMenuLabel(menuForTarget[target.kind], target)).toBe('Fleet Job Activity Monitor')
      const job = (connectionId: string, name: string, at: number) => makeFleetRow({ connectionId, serverLabel: connectionId, name, jobId: `00000000-0000-4000-8000-00000000000${at}`,
        targetId: fixture.connections.get(connectionId)?.targetId, ...connectionId === 'prod' ? { serverEnvironment: 'Production' } : {} })
      const nightly = job('test', 'Nightly', 1), backup = job('test', 'Backup', 2), live = job('prod', 'Nightly', 3)
      // The menu's one Refresh is the Fleet monitor's own, with F5, and Job Activity Monitor's is off here, in the palette too.
      const items = contextCommandIds('agent.jobs.context').filter(id => id !== 'agent.refreshJobs')
      expect(commands.isEnabled('agent.refreshJobs')).toBe(false)
      expect(commands.isEnabled('agent.refreshFleetJobs')).toBe(true)
      expect(commandDescriptor('agent.refreshFleetJobs').keybindings).toMatchObject([{ key: 'f5' }])
      expect(items.length).toBeGreaterThan(10)
      const enabled = () => items.filter(id => commands.isEnabled(id, args))
      const without = (...ids: string[]) => items.filter(id => !ids.includes(id))

      // Nothing picked: only Refresh runs. One job: every item does.
      expect(enabled()).toEqual(['agent.refreshFleetJobs'])
      fleetJobActivity.setSelection([nightly])
      expect(enabled()).toEqual(items)
      // Two servers' jobs: what needs one job, or one server, waits, and says why.
      fleetJobActivity.setSelection([nightly, live])
      expect(enabled()).toEqual(without('agent.openJob', 'agent.createJobLike', 'agent.copyJobToServer', 'agent.scriptJob', 'agent.changeJobCategory', 'agent.suspendJobs', 'agent.viewHistory'))
      expect(commands.unavailableReason('agent.viewHistory', args)).toBe('Select jobs from one server to view their history.')

      const openJob = vi.spyOn(jobDocuments, 'openJob').mockReturnValue(''), openLog = vi.spyOn(logViewer, 'open').mockReturnValue('')
      fleetJobActivity.setSelection([live])
      await commands.execute('agent.openJob', args, 'menu')
      expect(openJob).toHaveBeenCalledWith('prod', 'Nightly')
      await commands.execute('agent.viewHistory', args, 'menu')
      expect(openLog).toHaveBeenCalledWith('prod', { jobs: [live.jobId] })
      // What copies, compares or scripts one job reaches that job, not its namesake on the other server.
      const script = vi.spyOn(fixture.scripting, 'run').mockResolvedValue(undefined), like = vi.spyOn(jobDocuments, 'createLike').mockReturnValue('')
      const compare = vi.spyOn(fixture.jobDiff, 'pickAndCompare').mockReturnValue(undefined), copy = vi.spyOn(jobDocuments, 'promoteJob').mockReturnValue('')
      const compareTwo = vi.spyOn(fixture.jobDiff, 'openDiff').mockReturnValue(''), pickers = vi.spyOn(fixture.quickInput, 'show').mockReturnValue(undefined)
      await commands.execute('agent.scriptJob', args, 'menu')
      expect(script.mock.calls).toEqual([['create', 'newQuery', expect.objectContaining({ connectionId: 'prod', ref: { type: 'object', object: { kind: 'agentJob', name: 'Nightly' } } })]])
      await commands.execute('agent.createJobLike', args, 'menu')
      expect(like.mock.calls).toEqual([['prod', 'Nightly']])
      await commands.execute('agent.compareJob', args, 'menu')
      expect(compare.mock.calls).toEqual([[{ connectionId: 'prod', jobName: 'Nightly' }]])
      expect(pickers).not.toHaveBeenCalled()
      await commands.execute('agent.copyJobToServer', args, 'menu')
      const destination = pickers.mock.calls[0]![0], servers = await (destination.items as unknown as (() => readonly { id: string }[]) | readonly { id: string }[])
      expect((typeof servers === 'function' ? servers() : servers).map(item => item.id)).toEqual(['test'])
      destination.onDidAccept!({ id: 'test', label: 'test' })
      expect(copy.mock.calls).toEqual([['prod', 'Nightly', 'test', undefined]])
      fleetJobActivity.setSelection([nightly, live])
      await commands.execute('agent.compareJob', args, 'menu')
      expect(compareTwo.mock.calls).toEqual([[{ connectionId: 'test', jobName: 'Nightly' }, { connectionId: 'prod', jobName: 'Nightly' }]])
      pickers.mockRestore()

      // As many of one server's jobs as the viewer checks one by one; with more the menu says why, and the palette opens every job.
      const several = (count: number) => Array.from({ length: count }, (_, at) => ({ ...job('test', `Job ${at}`, 1), jobId: `00000000-0000-4000-9000-${String(at).padStart(12, '0')}`, rowKey: `test|${at}` }))
      fleetJobActivity.setSelection(several(agentLimits.historyJobs))
      expect(fleetJobActivity.getSnapshot().selectedRows).toHaveLength(agentLimits.historyJobs)
      expect(commands.isEnabled('agent.viewHistory', args)).toBe(true)
      fleetJobActivity.setSelection(several(agentLimits.historyJobs + 1))
      expect(commands.isEnabled('agent.viewHistory', args)).toBe(false)
      expect(commands.unavailableReason('agent.viewHistory', args)).toBe('Select at most 64 jobs to view their history.')
      documents.activate(tabId)
      await commands.execute('agent.viewHistory', undefined, 'palette')
      expect(openLog).toHaveBeenLastCalledWith('test', {})
      fleetJobActivity.setSelection([live])

      // Production is asked about first, and Cancel sends nothing.
      api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
      await commands.execute('agent.disableJobs', args, 'menu')
      expect(fleetJobActivity.getSnapshot().request).toMatchObject({ kind: 'bulk', verb: 'disable' })
      fleetJobActivity.closeRequest(false)
      expect(fleetJobActivity.getSnapshot().request).toBeUndefined()
      expect(api.executeObjectAction).not.toHaveBeenCalled()
      fleetJobActivity.setSelection([nightly, backup])
      await commands.execute('agent.disableJobs', args, 'menu')
      expect(api.executeObjectAction.mock.calls.map(([request]) => [request.connectionId, request.action, request.target.name])).toEqual([['test', 'disable', 'Nightly'], ['test', 'disable', 'Backup']])
      await commands.execute('agent.suspendJobs', args, 'menu')
      expect(fleetJobActivity.getSnapshot().request).toMatchObject({ kind: 'suspend', group: { connectionId: 'test' }, selected: [{ name: 'Nightly' }, { name: 'Backup' }] })
      fleetJobActivity.closeRequest(false)

      // Change Category opens its form where Object Explorer's does: the Job Activity Monitor of the jobs' server.
      const openForm = vi.spyOn(jobActivity, 'openForm').mockResolvedValue(undefined)
      const focus = vi.spyOn(documents, 'focusActive')
      await commands.execute('agent.changeJobCategory', args, 'menu')
      expect(focus).toHaveBeenCalled()
      focus.mockRestore()
      expect(documents.active).toMatchObject({ kind: 'agentJobActivity', connectionId: 'test' })
      expect(openForm).toHaveBeenCalledWith(documents.active!.id, 'changeCategory', [expect.objectContaining({ id: nightly.jobId }), expect.objectContaining({ id: backup.jobId })])
      // A monitor that cannot open the form now says why, as nothing else would.
      const reported = vi.spyOn(commands, 'reportError')
      openForm.mockResolvedValueOnce('Another action runs there.')
      documents.activate(tabId)
      await commands.execute('agent.changeJobCategory', args, 'menu')
      expect(reported.mock.calls).toEqual([['Another action runs there.']])

      // So do Change Job Owner and Attach Schedule, from the palette.
      for (const [command, verb] of [['agent.changeJobOwner', 'changeOwner'], ['agent.attachJobSchedule', 'attachSchedule']] as const) {
        documents.activate(tabId)
        fleetJobActivity.setSelection([nightly, live])
        expect(commands.isEnabled(command)).toBe(false)
        expect(commands.unavailableReason(command)).toBe('Select jobs from one server to change them.')
        fleetJobActivity.setSelection([nightly])
        expect(commands.isEnabled(command)).toBe(true)
        await commands.execute(command, undefined, 'palette')
        expect(openForm).toHaveBeenLastCalledWith(documents.active!.id, verb, [expect.objectContaining({ id: nightly.jobId })])
      }
    } finally {
      fixture.dispose()
    }
  })

  it('shows a value a server has none of as NULL, as Job Activity Monitor does', () => {
    const [cells] = buildBoundedFleetTable([makeFleetRow({ step: '', elapsed: '', nextRun: '' })]).bound.rows
    expect([cells![4], cells![7], cells![8], cells![15]]).toEqual([null, null, null, ''])
  })

  it('explicitly tracks >10,000 merged Fleet rows truncation and surfaces per-server hidden counts without dropping filtered servers', () => {
    const rows: FleetJobRow[] = []
    for (let s = 0; s < 16; s++) {
      const connectionId = `conn-${s}`
      for (let j = 0; j < 700; j++) {
        rows.push(makeFleetRow({
          connectionId,
          serverLabel: `SQL-${s}`,
          jobId: `00000000-0000-4000-8000-${String(s * 1000 + j + 1).padStart(12, '0')}`,
          name: `Job ${s}-${j}`
        }))
      }
    }
    expect(rows).toHaveLength(11_200)

    const bounded = buildBoundedFleetTable(rows)
    expect(bounded.totalRows).toBe(11_200)
    expect(bounded.displayedRows).toHaveLength(10_000)
    expect(bounded.bound.rows).toHaveLength(10_000)
    expect(bounded.hiddenRows).toBe(1_200)
    // Last two servers (SQL-14: 500 hidden, SQL-15: 700 hidden) are explicitly reported!
    expect(bounded.hiddenByServer).toEqual([
      { connectionId: 'conn-14', label: 'SQL-14', hidden: 500 },
      { connectionId: 'conn-15', label: 'SQL-15', hidden: 700 }
    ])

    // Filtering to SQL-15 recovers all 700 of its rows with 0 hidden!
    const onlyLast = filterFleetRows(rows, { view: 'all', serverIds: ['conn-15'], outcome: '', text: '' })
    const boundedLast = buildBoundedFleetTable(onlyLast)
    expect(boundedLast.displayedRows).toHaveLength(700)
    expect(boundedLast.hiddenRows).toBe(0)
  })

  it('refuses Fleet Suspend up front with ZERO disables when snapshot save fails, and re-reads fresh enabled state before disabling', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeLiveConnection({ id: 'conn-1', targetId: 't-1', server: 'prod01.corp', engineEdition: 3 })
    const connectionsStore = new MutableConnectionsStore([conn])
    const live = fakeLive()
    const api = { executeObjectAction: vi.fn(async () => ({ ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } })) }

    // Part 1: save rejects -> ZERO executeObjectAction calls!
    const failingStore = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [] } })),
      saveAgentSuspendSnapshot: vi.fn(async () => ({ ok: false as const, error: suspendSnapshotSentences.capReached }))
    })
    const svc1 = new FleetJobActivityService({ api: api as never, documents, panes, live, connections: connectionsStore, suspendSnapshots: failingStore, staggerWaveMs: 0 })
    svc1.open()
    const staleRowA = makeFleetRow({ connectionId: 'conn-1', serverLabel: 'prod01.corp', jobId: '11111111-1111-1111-1111-111111111111', name: 'Job A', enabled: 'Yes' })
    const staleRowB = makeFleetRow({ connectionId: 'conn-1', serverLabel: 'prod01.corp', jobId: '22222222-2222-2222-2222-222222222222', name: 'Job B', enabled: 'Yes' })
    const refused = await svc1.suspendSingleServerSelection('Patch\u200b window\u200b', [staleRowA, staleRowB])
    expect(refused.error).toBe(suspendSnapshotSentences.capReached)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    svc1.dispose()
    failingStore.dispose()

    // Part 2: Job B became disabled in live table after dialog opened -> only Job A is disabled and recorded!
    const okStore = new SuspendSnapshotService({})
    const svc2 = new FleetJobActivityService({ api: api as never, documents, panes, live, connections: connectionsStore, suspendSnapshots: okStore, staggerWaveMs: 0 })
    svc2.open()
    const handle = live.handles.at(-1)!
    handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
      ['Job A', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', '11111111-1111-1111-1111-111111111111', '2025-01-01', ''],
      ['Job B', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', '22222222-2222-2222-2222-222222222222', '2025-01-01', 'muted']
    ]) as never)
    const freshRes = await svc2.suspendSingleServerSelection('Fresh Fleet check', [staleRowA, staleRowB])
    expect(freshRes.disabledCount).toBe(1)
    expect(freshRes.alreadyDisabledCount).toBe(1)
    expect(api.executeObjectAction).toHaveBeenCalledTimes(1)
    expect(freshRes.snapshot?.originallyEnabledJobIds).toEqual(['11111111-1111-1111-1111-111111111111'])
    expect(freshRes.snapshot?.alreadyDisabledJobIds).toEqual(['22222222-2222-2222-2222-222222222222'])
    svc2.dispose()
    okStore.dispose()
  })

  it('reads and writes Fleet max-servers and poll interval through SettingsService (no localStorage) and reacts live', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conns = Array.from({ length: 14 }, (_, i) => makeLiveConnection({ id: `c-${i}`, server: `sql${i}.corp`, engineEdition: 3 }))
    const connectionsStore = new MutableConnectionsStore(conns)
    const live = fakeLive()
    const settingsStore = new SnapshotStore<{ readonly values: SettingsValues; readonly revision: number; readonly loaded: boolean }>({
      values: { ...defaultSettings, 'liveData.fleetMaxServers': 10, 'liveData.fleetPollIntervalSeconds': 30 },
      revision: 1,
      loaded: true
    })
    const update = vi.fn(async (patch: Partial<SettingsValues>) => {
      const prev = settingsStore.getSnapshot()
      ;(settingsStore as unknown as { publish(v: typeof prev): void }).publish({
        ...prev,
        revision: prev.revision + 1,
        values: { ...prev.values, ...patch }
      })
    })
    const service = new FleetJobActivityService({
      api: { executeObjectAction: vi.fn() } as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      settings: { getSnapshot: () => settingsStore.getSnapshot(), subscribe: l => settingsStore.subscribe(l), update },
      staggerWaveMs: 0
    })

    expect(service.getSnapshot().maxServers).toBe(10)
    expect(service.getSnapshot().pollIntervalMs).toBe(30_000)

    service.open()
    expect(live.handles).toHaveLength(10)

    // Changing settings from the picker persists through SettingsService.update().
    service.setMaxServers(12)
    service.setPollIntervalMs(60_000)
    expect(update).toHaveBeenCalledWith({ 'liveData.fleetMaxServers': 12 })
    expect(update).toHaveBeenCalledWith({ 'liveData.fleetPollIntervalSeconds': 60 })
    expect(live.handles).toHaveLength(12)

    // External Tools > Options settings update applies live!
    await update({ 'liveData.fleetMaxServers': 14, 'liveData.fleetPollIntervalSeconds': 45 })
    expect(service.getSnapshot().maxServers).toBe(14)
    expect(service.getSnapshot().pollIntervalMs).toBe(45_000)
    expect(live.handles).toHaveLength(14)

    service.dispose()
  })

  it('staggers initial Fleet slot waves (<= 3 servers / 6 statements per wave) and skips republishing filteredRows when rows do not change', async () => {
    vi.useFakeTimers()
    try {
      const { documents } = documentFixture()
      const panes = new PaneService()
      const conns = Array.from({ length: 10 }, (_, i) => makeLiveConnection({ id: `s-${i}`, server: `sql${i}.corp`, engineEdition: 3 }))
      const connectionsStore = new MutableConnectionsStore(conns)
      const live = fakeLive()
      const service = new FleetJobActivityService({
        api: { executeObjectAction: vi.fn() } as never,
        documents,
        panes,
        live,
        connections: connectionsStore,
        staggerWaveMs: 500
      })

      service.open()
      expect(live.handles).toHaveLength(10)
      // Wave 0 (indices 0, 1, 2): active immediately (<= 6 statements < limits.live.statements = 8).
      // Waves 1..3 (indices 3..9): opened paused so they do not burst 20 statements at once!
      expect(live.handles.slice(0, 3).every(h => !h.spec.paused)).toBe(true)
      expect(live.handles.slice(3).every(h => h.spec.paused === true)).toBe(true)

      // Advancing 500 ms unpauses wave 1 (indices 3, 4, 5) ONLY!
      vi.advanceTimersByTime(500)
      expect(live.handles.slice(3, 6).every(h => h.paused.at(-1) === false)).toBe(true)
      expect(live.handles.slice(6).every(h => h.paused.length === 0)).toBe(true)

      // Advancing through remaining waves unpauses all 10 handles.
      vi.advanceTimersByTime(1500)
      expect(live.handles.slice(3).every(h => h.paused.at(-1) === false)).toBe(true)

      // Incremental change-detection: deliver rows on s-0, then deliver a service tick (no row change) -> filteredRows ref stays identical!
      live.handles[0]!.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
        ['Job 1', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', '11111111-1111-1111-1111-111111111111', '2025-01-01', '']
      ]) as never)
      live.handles[0]!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
      await Promise.resolve()
      await Promise.resolve()
      const rowsRefBefore = service.getSnapshot().filteredRows
      expect(rowsRefBefore).toHaveLength(1)

      let publishes = 0
      const stopSub = service.subscribe(() => { publishes++ })
      // Identical handle status notification -> zero publishes!
      live.handles[0]!.set({ status: 'connecting' })
      expect(publishes).toBe(0)
      // Service tick that changes availability -> publishes server status, KEEPS exact same filteredRows ref!
      live.handles[0]!.deliver({
        type: 'live.tick', seq: 2, sampledAt: 2,
        samples: [{ probe: agentServiceProbe, costMs: 1, effectiveIntervalMs: 30_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }]
      })
      expect(publishes).toBe(1)
      expect(service.getSnapshot().filteredRows).toBe(rowsRefBefore)
      // Duplicate identical service tick -> zero publishes!
      live.handles[0]!.deliver({
        type: 'live.tick', seq: 3, sampledAt: 3,
        samples: [{ probe: agentServiceProbe, costMs: 1, effectiveIntervalMs: 30_000, status: [{ id: 'agentXps', value: 1 }, { id: 'serviceState', value: 4 }] }]
      })
      expect(publishes).toBe(1)

      stopSub()
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('triggers handle.refresh() before Fleet Suspend, guards transient getWindow errors without wedging bulk.running, recomputes filteredRows on open({ connectionIds }), and uses single-pass selectOnlyServer', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn1 = makeLiveConnection({ id: 'conn-1', targetId: 't-1', server: 'sql1.corp', displayName: 'SQL-1', engineEdition: 3 })
    const conn2 = makeLiveConnection({ id: 'conn-2', targetId: 't-2', server: 'sql2.corp', displayName: 'SQL-2', engineEdition: 3 })
    const connectionsStore = new MutableConnectionsStore([conn1, conn2])
    const live = fakeLive()
    const disabledIds: string[] = []
    const api = {
      executeObjectAction: vi.fn(async (params: { agentIdentity?: { jobId: string } }) => {
        if (params.agentIdentity?.jobId) disabledIds.push(params.agentIdentity.jobId)
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
      })
    }
    const suspendSnapshots = new SuspendSnapshotService({})
    const service = new FleetJobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, suspendSnapshots, staggerWaveMs: 0
    })

    service.open()
    const h1 = live.handles[0]!
    const h2 = live.handles[1]!
    h1.set({ status: 'live' })
    h2.set({ status: 'live' })
    const j1 = '11111111-1111-4111-8111-111111111111'
    const j2 = '22222222-2222-4222-8222-222222222222'
    const j3 = '33333333-3333-4333-8333-333333333333'
    h1.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
      ['Job 1', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j1, '2025-01-01', ''],
      ['Job 2', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j2, '2025-01-01', '']
    ]) as never)
    h2.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
      ['Job 3', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j3, '2025-01-01', '']
    ]) as never)
    h1.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    h2.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    await vi.waitFor(() => { expect(service.getSnapshot().rows).toHaveLength(3) })

    // Single-pass selectOnlyServer publishes once and filters to conn-2.
    let filterPublishes = 0
    const stopFilterSub = service.subscribe(() => { filterPublishes++ })
    service.selectOnlyServer('conn-2')
    stopFilterSub()
    expect(filterPublishes).toBe(1)
    expect(service.getSnapshot().filteredRows.map(r => r.connectionId)).toEqual(['conn-2'])

    // Calling open({ connectionIds: ['conn-1', 'conn-2'] }) resets filter.serverIds AND MUST recompute filteredRows!
    service.open({ connectionIds: ['conn-1', 'conn-2'] })
    expect(service.getSnapshot().filter.serverIds).toEqual([])
    expect(service.getSnapshot().filteredRows).toHaveLength(3)

    // Pre-suspend refresh: handle.refresh() fires and returns Job 2 newly disabled by another DBA -> skipped!
    const origRefresh = h1.refresh
    h1.refresh = () => {
      origRefresh()
      if (h1.refreshes === 1) {
        queueMicrotask(() => {
          const t = makeJobsTable([
            ['Job 1', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j1, '2025-01-01', ''],
            ['Job 2', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j2, '2025-01-01', 'muted']
          ])
          t.descriptor.resultId = 2
          h1.tables.set(`${agentJobsProbe}:0`, t as never)
          h1.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
        })
      }
    }
    const conn1Rows = service.getSnapshot().rows.filter(r => r.connectionId === 'conn-1')
    const suspended = await service.suspendSingleServerSelection('Fleet refresh check', conn1Rows)
    expect(h1.refreshes).toBeGreaterThanOrEqual(1)
    expect(disabledIds).toEqual([j1])
    expect(suspended.disabledCount).toBe(1)
    expect(suspended.alreadyDisabledCount).toBe(1)
    expect(suspended.snapshot?.originallyEnabledJobIds).toEqual([j1])
    expect(suspended.snapshot?.alreadyDisabledJobIds).toEqual([j2])
    expect(service.getSnapshot().bulk?.running).toBe(false)

    // Mid-suspend transient getWindow RESULT_RELEASED error must NOT wedge bulk.running or skip trimming!
    const failingTable = makeJobsTable([['Job 1', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', j1, '2025-01-01', '']])
    failingTable.descriptor.resultId = 3
    failingTable.handle.getWindow = async () => { throw Object.assign(new Error('released'), { code: 'RESULT_RELEASED' }) }
    h1.tables.set(`${agentJobsProbe}:0`, failingTable as never)
    h1.set({ status: 'connecting' })
    const transientRes = await service.suspendSingleServerSelection('Transient check', [conn1Rows[0]!])
    expect(transientRes.error).toBeUndefined()
    expect(transientRes.disabledCount).toBe(1)
    expect(service.getSnapshot().bulk?.running).toBe(false)
    service.dispose()

    // When 0 jobs disabled AND remove() fails, surface removal error and retain pendingSnapshot reference!
    const removeFailStore = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [] } })),
      saveAgentSuspendSnapshot: vi.fn(async snap => ({ ok: true as const, value: { snapshot: snap, snapshots: [snap], pruned: 0 } })),
      removeAgentSuspendSnapshot: vi.fn(async () => ({ ok: false as const, error: 'Locked file' }))
    })
    api.executeObjectAction.mockResolvedValue({ ok: false as const, error: 'SQL error' } as never)
    const svcRf = new FleetJobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, suspendSnapshots: removeFailStore, staggerWaveMs: 0, preSuspendRefreshTimeoutMs: 0
    })
    svcRf.open()
    const rfRes = await svcRf.suspendSingleServerSelection('Remove fail fleet', [conn1Rows[0]!])
    expect(rfRes.snapshot?.label).toBe('Remove fail fleet')
    expect(rfRes.error).toContain('could not be removed: Locked file')

    svcRf.dispose()
    removeFailStore.dispose()
    suspendSnapshots.dispose()
  })
})
