import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSuspendSnapshot, diffSuspendSnapshot, durableServerTargetId, formatRestoreDiffSummary,
  planSuspendJobs, remainingSnapshotAfterRestore, suspendSnapshotLimits, suspendSnapshotSchema,
  type SuspendSnapshot
} from '../src/shared/agent/suspend-snapshot'
import { SuspendSnapshotStore, suspendSnapshotSentences } from '../src/main/suspend-snapshot'
import { agentJobsProbe } from '../src/shared/agent/jobs'
import { liveProbes } from '../src/shared/live/catalog'
import { JobActivityService } from '../src/renderer/src/agent/JobActivityService'
import { SuspendSnapshotService } from '../src/renderer/src/agent/SuspendSnapshotService'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import { fakeLive } from './fixtures/live-handle'
import { documentFixture } from './fixtures/documents'
import { PaneService } from '../src/renderer/src/services/panes'
import { connectionOptions } from './fixtures/workbench'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'varia-suspend-'))
  tempDirs.push(dir)
  return dir
}

const jobA = '11111111-1111-1111-1111-111111111111'
const jobB = '22222222-2222-2222-2222-222222222222'
const jobC = '33333333-3333-3333-3333-333333333333'
const jobD = '44444444-4444-4444-4444-444444444444'

function sampleSnapshot(overrides: Partial<SuspendSnapshot> = {}): SuspendSnapshot {
  return buildSuspendSnapshot({
    id: overrides.id ?? crypto.randomUUID(),
    serverTargetId: overrides.serverTargetId ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    createdAt: overrides.createdAt ?? '2026-12-13T01:00:00.000Z',
    label: overrides.label ?? 'Monthly patching',
    disabledJobs: (overrides.originallyEnabledJobIds ?? [jobA, jobB]).map(id => ({ id, name: overrides.jobNames?.[id] ?? `Job ${id.slice(0, 4)}` })),
    alreadyDisabledJobs: (overrides.alreadyDisabledJobIds ?? [jobC]).map(id => ({ id, name: overrides.jobNames?.[id] ?? `Disabled ${id.slice(0, 4)}` }))
  })
}

describe('Maintenance Suspend & Restore schema and diff logic', () => {
  it('validates strict non-secret snapshot schema and rejects credentials/unknown fields or overlapping job IDs', () => {
    const valid = sampleSnapshot()
    expect(suspendSnapshotSchema.safeParse(valid).success).toBe(true)

    // Strict schema rejects any accidental secret/credential fields.
    expect(suspendSnapshotSchema.safeParse({ ...valid, password: 'secret' }).success).toBe(false)
    expect(suspendSnapshotSchema.safeParse({ ...valid, connectionString: 'Server=x;Pwd=y' }).success).toBe(false)
    expect(suspendSnapshotSchema.safeParse({ ...valid, username: 'sa' }).success).toBe(false)

    // Disjointness: a job cannot appear in both lists.
    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      originallyEnabledJobIds: [jobA],
      alreadyDisabledJobIds: [jobA]
    }).success).toBe(false)

    // Empty originallyEnabledJobIds is rejected.
    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      originallyEnabledJobIds: []
    }).success).toBe(false)

    // Control characters in label are rejected.
    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      label: 'Bad\u0007label'
    }).success).toBe(false)
  })

  it('partitions enabled vs already-disabled jobs and diffs live state accurately on Restore', () => {
    const plan = planSuspendJobs([
      { id: jobA.toUpperCase(), name: 'ETL Load', enabled: true },
      { id: jobB, name: 'Backup', enabled: true },
      { id: jobC, name: 'Old Job', enabled: false },
      { id: jobA, name: 'ETL Load dup', enabled: true }
    ])
    expect(plan.originallyEnabled.map(j => j.id)).toEqual([jobA, jobB])
    expect(plan.alreadyDisabled.map(j => j.id)).toEqual([jobC])

    const snapshot = buildSuspendSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'target-prod-1',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: 'Deploy 4.2',
      disabledJobs: [
        { id: jobA, name: 'ETL Load' },
        { id: jobB, name: 'Backup' },
        { id: jobD, name: 'Deleted Job' }
      ],
      alreadyDisabledJobs: [{ id: jobC, name: 'Old Job' }]
    })

    // Live state: jobA still disabled (renamed to 'ETL Load v2'), jobB already re-enabled, jobD deleted, jobC still disabled.
    const diff = diffSuspendSnapshot(snapshot, [
      { id: jobA, name: 'ETL Load v2', enabled: false },
      { id: jobB, name: 'Backup', enabled: true },
      { id: jobC, name: 'Old Job', enabled: false }
    ])

    expect(diff.toRestore).toEqual([{ id: jobA, name: 'ETL Load v2' }])
    expect(diff.alreadyEnabled).toEqual([{ id: jobB, name: 'Backup' }])
    expect(diff.deleted).toEqual([{ id: jobD, name: 'Deleted Job', deleted: true }])
    expect(diff.stayingDisabled).toEqual([{ id: jobC, name: 'Old Job' }])
    expect(formatRestoreDiffSummary(diff)).toBe('1 to restore · 1 already enabled · 1 deleted · 1 staying disabled')

    // Partial restore removes settled jobs and retains only unrestored ones.
    const partial = remainingSnapshotAfterRestore(snapshot, new Set([jobB, jobD]))
    expect(partial?.originallyEnabledJobIds).toEqual([jobA])
    expect(partial?.alreadyDisabledJobIds).toEqual([jobC])

    // Full restore clears snapshot completely.
    expect(remainingSnapshotAfterRestore(snapshot, new Set([jobA, jobB, jobD]))).toBeUndefined()
  })

  it('derives durable serverTargetId preferring targetId UUID and falling back to normalized server name', () => {
    expect(durableServerTargetId({ targetId: 't-123', server: 'PROD01' })).toBe('t-123')
    expect(durableServerTargetId({ server: 'PROD01.CORP\\INST' })).toBe('sqlserver:prod01.corp\\inst')
  })
})

describe('SuspendSnapshotStore main-process persistence', () => {
  it('persists atomically, bounds to 20 newest snapshots, removes by id, and stores zero secrets', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    const store = new SuspendSnapshotStore(filePath)

    expect((await store.load()).snapshots).toEqual([])

    // Save 24 snapshots -> bounded strictly to 20 newest.
    const ids: string[] = []
    for (let i = 0; i < 24; i++) {
      const id = crypto.randomUUID()
      ids.push(id)
      const createdAt = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString()
      const saved = await store.save(sampleSnapshot({ id, createdAt, label: `Window ${i}` }))
      expect(saved.snapshots.length).toBeLessThanOrEqual(suspendSnapshotLimits.maxSnapshots)
    }

    const loaded = await new SuspendSnapshotStore(filePath).load()
    expect(loaded.snapshots).toHaveLength(20)
    // Newest first (Window 23 down to Window 4).
    expect(loaded.snapshots[0]!.label).toBe('Window 23')
    expect(loaded.snapshots[19]!.label).toBe('Window 4')

    const rawText = await readFile(filePath, 'utf8')
    expect(rawText).not.toMatch(/password|secret|token|connectionString/i)

    // Remove newest snapshot by id.
    const remaining = await store.remove(ids[23]!)
    expect(remaining).toHaveLength(19)
    expect(remaining[0]!.label).toBe('Window 22')
  })

  it('quarantines corrupt JSON instead of crashing or silently losing the file', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    await writeFile(filePath, '{ not valid json', 'utf8')

    const store = new SuspendSnapshotStore(filePath)
    const loaded = await store.load()
    expect(loaded.snapshots).toEqual([])
    expect(loaded.warning).toContain('not valid JSON')

    const files = await readdir(dir)
    expect(files.some(name => name.startsWith('agent-suspend-snapshots.json.invalid-'))).toBe(true)
  })

  it('M5: stays strictly in memory and never touches disk when smokeProfile triggers profilePathsRefused', async () => {
    const readJsonFile = vi.fn(async () => ({ kind: 'missing' as const }))
    const writeBytesAtomic = vi.fn(async () => {})
    const quarantine = vi.fn(async () => {})
    const store = new SuspendSnapshotStore('C:\\fake\\agent-suspend-snapshots.json', {
      io: { readJsonFile, writeBytesAtomic, quarantine },
      smokeProfile: 'C:\\temp\\smoke-profile'
    })

    expect((await store.load()).snapshots).toEqual([])
    const snap = sampleSnapshot()
    const saved = await store.save(snap)
    expect(saved.snapshots).toHaveLength(1)
    const remaining = await store.remove(snap.id)
    expect(remaining).toEqual([])
    expect(readJsonFile).not.toHaveBeenCalled()
    expect(writeBytesAtomic).not.toHaveBeenCalled()
    expect(quarantine).not.toHaveBeenCalled()
  })

  it('L10: SuspendSnapshotService notifies onWarning when load returns a quarantine warning', async () => {
    const onWarning = vi.fn()
    const service = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [], warning: 'Agent suspend snapshots were invalid (not valid JSON) and were reset; the original file was kept.' } }))
    }, { onWarning })
    await service.ensureLoaded()
    expect(onWarning).toHaveBeenCalledWith('Agent suspend snapshots were invalid (not valid JSON) and were reset; the original file was kept.')
    service.dispose()
  })

  it('refuses writes after an OS-level read failure so unreadable files are never overwritten', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    const store = new SuspendSnapshotStore(filePath, {
      readJsonFile: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) },
      quarantine: vi.fn(async () => {}),
      writeBytesAtomic: vi.fn(async () => {})
    })
    await expect(store.load()).rejects.toThrow(suspendSnapshotSentences.unreadable)
    await expect(store.save(sampleSnapshot())).rejects.toThrow(suspendSnapshotSentences.unreadable)
  })
})

describe('JobActivityService Maintenance Suspend & Restore end-to-end', () => {
  const jobCols = liveProbes[agentJobsProbe].tables![0]!.columns

  function makeTable(rows: readonly (readonly string[])[]) {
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
            for (let c = 0; c < width; c++) text[r * width + c] = rows[first + r]![colStart + c] ?? ''
          }
          return { first, count: actual, colStart, colEnd, text, flags }
        },
        peekWindow: () => undefined,
        prefetch: () => {},
        measure: async () => ({ rows: 0, widths: new Uint16Array(0) })
      }
    }
  }

  it('disables ONLY originally-enabled jobs on suspend and enables ONLY still-disabled originally-enabled jobs on restore', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const conn: LiveConnection = {
      id: 'conn-prod',
      targetId,
      server: 'prod01.corp',
      database: 'master',
      serverVersion: '16.0',
      generation: 1,
      engineEdition: 3,
      environment: 'Production',
      options: { ...connectionOptions, server: 'prod01.corp', environment: 'Production' },
      lifecycle: { state: 'connected', handle: { id: 'conn-prod', generation: 1 } }
    }
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()

    const calls: { readonly action: string; readonly jobId?: string; readonly name?: string }[] = []
    const api = {
      describeObject: vi.fn(),
      executeObjectAction: vi.fn(async (params: { action: string; target: { name?: string }; agentIdentity?: { jobId: string } }) => {
        calls.push({ action: params.action, jobId: params.agentIdentity?.jobId, name: params.target.name })
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: params.action }], messages: [], elapsedMs: 1 } }
      })
    }

    const suspendSnapshots = new SuspendSnapshotService({})
    const service = new JobActivityService({
      api: api as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      targetIdOf: () => targetId,
      suspendSnapshots,
      now: () => new Date('2026-12-13T02:00:00.000Z')
    })

    const docId = service.open('conn-prod')
    expect(service.isProduction(docId)).toBe(true)
    expect(service.serverTargetId(docId)).toBe(targetId)

    // Suspend 2 enabled jobs + 1 already-disabled job.
    const suspendResult = await service.suspendSelected(docId, {
      label: 'Weekend maintenance',
      jobs: [
        { id: jobA, name: 'ETL Load', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobB, name: 'Report Gen', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobC, name: 'Deprecated Job', enabled: false, status: 'Idle', lastRun: '' }
      ]
    })

    expect(suspendResult.disabledCount).toBe(2)
    expect(suspendResult.alreadyDisabledCount).toBe(1)
    expect(calls).toEqual([
      { action: 'disable', jobId: jobA, name: 'ETL Load' },
      { action: 'disable', jobId: jobB, name: 'Report Gen' }
    ])
    // Snapshot persisted with both lists disjoint.
    expect(suspendSnapshots.forServer(targetId)).toHaveLength(1)
    expect(suspendSnapshots.suspendedJobCount(targetId)).toBe(2)

    // Now simulate live server state: jobA still disabled, jobB already re-enabled, jobC still disabled.
    const liveTable = makeTable([
      ['ETL Load', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', 'muted'],
      ['Report Gen', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'Reports', 'Yes', 'Yes', 'sa', jobB, '2025-01-01', ''],
      ['Deprecated Job', 'No', 'Idle', '', 'Succeeded', '', '', '', 'Legacy', 'Yes', 'No', 'sa', jobC, '2025-01-01', 'muted']
    ])
    live.handles[0]!.tables.set(`${agentJobsProbe}:0`, liveTable as never)

    const liveRead = await service.readAllLiveJobs(docId)
    expect(liveRead?.jobs).toHaveLength(3)
    const snap = suspendSnapshots.forServer(targetId)[0]!
    const diff = diffSuspendSnapshot(snap, liveRead!.jobs)
    expect(diff.toRestore).toEqual([{ id: jobA, name: 'ETL Load' }])
    expect(diff.alreadyEnabled).toEqual([{ id: jobB, name: 'Report Gen' }])
    expect(diff.stayingDisabled).toEqual([{ id: jobC, name: 'Deprecated Job' }])

    calls.length = 0
    const restored = await service.restoreSnapshot(docId, snap, diff)
    expect(restored.restoredCount).toBe(1)
    expect(restored.failedCount).toBe(0)
    // ONLY jobA was enabled — jobB (already enabled) and jobC (already disabled) were NEVER touched!
    expect(calls).toEqual([{ action: 'enable', jobId: jobA, name: 'ETL Load' }])
    // Snapshot automatically cleared once all originally-enabled jobs are settled.
    expect(suspendSnapshots.forServer(targetId)).toHaveLength(0)

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('C1, M6, M8: deterministic unfiltered wait, truncated restore retention, rejected-promise accounting, and targetId preserved across disconnect', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const conn: LiveConnection = {
      id: 'conn-prod',
      targetId,
      server: 'prod02.corp',
      database: 'master',
      serverVersion: '16.0',
      generation: 1,
      engineEdition: 3,
      environment: 'Production',
      options: { ...connectionOptions, server: 'prod02.corp', environment: 'Production' },
      lifecycle: { state: 'connected', handle: { id: 'conn-prod', generation: 1 } }
    }
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const suspendSnapshots = new SuspendSnapshotService({})

    let actionStep = 0
    const api = {
      describeObject: vi.fn(),
      executeObjectAction: vi.fn(async () => {
        actionStep++
        if (actionStep === 1) return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
        if (actionStep === 2) return { ok: false as const, error: 'Connection dropped', code: 'CONNECTION_LOST' as const }
        throw new Error('Transport boom')
      })
    }

    const service = new JobActivityService({
      api: api as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      targetIdOf: () => targetId,
      suspendSnapshots,
      now: () => new Date('2026-12-13T03:00:00.000Z')
    })

    const docId = service.open('conn-prod')

    // M6: 1 done, 1 CONNECTION_LOST (uncertain + failed, NOT counted in disabledCount), 1 rejected promise (failed).
    const suspended = await service.suspendSelected(docId, {
      label: 'Partial failure test',
      jobs: [
        { id: jobA, name: 'Job A', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobB, name: 'Job B', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobD, name: 'Job D', enabled: true, status: 'Idle', lastRun: '' }
      ]
    })
    expect(suspended.disabledCount).toBe(1)
    expect(suspended.uncertainCount).toBe(1)
    expect(suspended.failedCount).toBe(2)
    expect(suspended.skippedCount).toBe(0)
    // Snapshot retains jobA (confirmed) + jobB (uncertain) so Restore can check both; jobD (transport error before/failed) is not recorded.
    expect(suspended.snapshot?.originallyEnabledJobIds).toEqual([jobA, jobB])

    // C1 part 1: deterministic unfiltered wait after clearing active filters (no fixed sleep).
    service.setText(docId, 'Job A')
    let resolved = false
    const waitPromise = service.clearFiltersAndWaitUnfiltered(docId).then(ok => { resolved = ok; return ok })
    await Promise.resolve()
    // Resorted tick does NOT satisfy the unfiltered wait!
    live.handles[0]!.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000, resorted: true }] })
    await Promise.resolve()
    expect(resolved).toBe(false)
    // Fresh non-resorted tick resolves deterministically!
    live.handles[0]!.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000 }] })
    expect(await waitPromise).toBe(true)

    // M7 / C1 abort: aborting an in-flight unfiltered wait resolves false cleanly without leaking waiters.
    service.setText(docId, 'Job B')
    const abortController = new AbortController()
    const abortedWait = service.clearFiltersAndWaitUnfiltered(docId, abortController.signal)
    abortController.abort()
    expect(await abortedWait).toBe(false)

    // C1 part 2: truncated live table must NEVER mark unlisted jobs (diff.deleted) as settled/dropped!
    api.executeObjectAction.mockResolvedValue({ ok: true as const, value: { steps: [{ status: 'done' as const, title: 'enable' }], messages: [], elapsedMs: 1 } })
    const snap = suspendSnapshots.forServer(targetId)[0]!
    const truncatedDiff = diffSuspendSnapshot(snap, [{ id: jobA, name: 'Job A', enabled: false }])
    expect(truncatedDiff.toRestore.map(j => j.id)).toEqual([jobA])
    expect(truncatedDiff.deleted.map(j => j.id)).toEqual([jobB])
    const restoredTruncated = await service.restoreSnapshot(docId, snap, truncatedDiff, { truncated: true })
    expect(restoredTruncated.restoredCount).toBe(1)
    // jobB was unlisted because the table was truncated, so it MUST remain in the snapshot!
    expect(restoredTruncated.remainingSnapshot?.originallyEnabledJobIds).toEqual([jobB])
    expect(suspendSnapshots.forServer(targetId)[0]?.originallyEnabledJobIds).toEqual([jobB])

    // M8: disconnecting the document clears connectionId but preserves durable targetId so offline chip stays visible!
    documents.update(docId, { connectionId: undefined })
    expect(service.get(docId)?.connectionId).toBeUndefined()
    expect(service.serverTargetId(docId)).toBe(targetId)
    expect(suspendSnapshots.forServer(service.serverTargetId(docId))).toHaveLength(1)

    service.dispose()
    suspendSnapshots.dispose()
  })
})
