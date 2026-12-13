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
import { buildFleetRowRemap } from '../src/renderer/src/agent/FleetJobActivity'
import { SuspendSnapshotService } from '../src/renderer/src/agent/SuspendSnapshotService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { fakeLive } from './fixtures/live-handle'
import { documentFixture } from './fixtures/documents'
import { PaneService } from '../src/renderer/src/services/panes'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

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
    const eligible = Array.from({ length: 20 }, (_, i) => makeCandidate({ id: `sql-${i}`, server: `sql-${i}.corp`, engineEdition: 3 }))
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
      preferredIds: ['sql-18', 'express', 'sql-19', 'bq'],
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
    const service = new FleetJobActivityService({
      api: api as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      suspendSnapshots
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
    expect(suspendSnapshots.forServer(targetId)).toHaveLength(2)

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
})
