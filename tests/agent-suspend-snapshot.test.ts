import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSuspendSnapshot, diffSuspendSnapshot, durableServerTargetId, formatRestoreDiffSummary,
  planSuspendJobs, remainingSnapshotAfterRestore, sanitizeSuspendLabel, snapshotMatchesServer,
  suspendSnapshotLimits, suspendSnapshotSchema, validateSuspendLabel,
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
import { connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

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

const sysadminProfile = {
  platform: 'windows' as const,
  engineEdition: 3,
  msdbAccess: true,
  sysadmin: true,
  userRole: false,
  readerRole: false,
  operatorRole: false,
  purgeHistory: true,
  serverServices: true,
  sessions: true,
  alterAnyCredential: true,
  clustered: false,
  databaseMail: true
}

const userRoleProfile = {
  ...sysadminProfile,
  sysadmin: false,
  userRole: true,
  purgeHistory: false,
  alterAnyCredential: false
}

function sampleSnapshot(overrides: Partial<SuspendSnapshot> = {}): SuspendSnapshot {
  return buildSuspendSnapshot({
    id: overrides.id ?? crypto.randomUUID(),
    serverTargetId: overrides.serverTargetId ?? 'sqlserver:prod01.corp',
    ...(overrides.serverLabel ? { serverLabel: overrides.serverLabel } : {}),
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

    expect(suspendSnapshotSchema.safeParse({ ...valid, password: 'secret' }).success).toBe(false)
    expect(suspendSnapshotSchema.safeParse({ ...valid, connectionString: 'Server=x;Pwd=y' }).success).toBe(false)
    expect(suspendSnapshotSchema.safeParse({ ...valid, username: 'sa' }).success).toBe(false)

    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      originallyEnabledJobIds: [jobA],
      alreadyDisabledJobIds: [jobA]
    }).success).toBe(false)

    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      originallyEnabledJobIds: []
    }).success).toBe(false)

    expect(suspendSnapshotSchema.safeParse({
      ...valid,
      label: 'Bad\u0007label'
    }).success).toBe(false)
  })

  it('strips ALL hidden/bidi characters from labels via global regex without throwing', () => {
    expect(sanitizeSuspendLabel('Patch\u200b window\u200b')).toBe('Patch window')
    expect(sanitizeSuspendLabel('\u202ePatch\u202c')).toBe('Patch')
    expect(validateSuspendLabel('Patch\u200b window\u200b')).toEqual({ ok: true, label: 'Patch window' })
    expect(validateSuspendLabel('\u202ePatch\u202c')).toEqual({ ok: true, label: 'Patch' })
    expect(validateSuspendLabel('\u200b\u202e\u202c   ').ok).toBe(false)

    const built = buildSuspendSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'sqlserver:prod01',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: '\u202ePatch\u200b window\u200b\u202c',
      disabledJobs: [{ id: jobA, name: 'Job\u200b A\u200b' }],
      alreadyDisabledJobs: []
    })
    expect(built.label).toBe('Patch window')
    expect(built.jobNames?.[jobA]).toBe('Job A')
  })

  it('bounds alreadyDisabledJobIds to the bulk cap (100) so large disabled selections never blow up snapshot size', () => {
    const manyDisabled = Array.from({ length: 500 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`,
      name: `Already Disabled Job ${i}`
    }))
    const built = buildSuspendSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'sqlserver:prod01',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: 'Big selection',
      disabledJobs: [{ id: jobA, name: 'Active Job' }],
      alreadyDisabledJobs: manyDisabled
    })
    expect(built.alreadyDisabledJobIds).toHaveLength(suspendSnapshotLimits.maxJobsPerList)
    expect(suspendSnapshotLimits.maxJobsPerList).toBe(100)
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
      serverTargetId: 'sqlserver:prod-1',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: 'Deploy 4.2',
      disabledJobs: [
        { id: jobA, name: 'ETL Load' },
        { id: jobB, name: 'Backup' },
        { id: jobD, name: 'Deleted Job' }
      ],
      alreadyDisabledJobs: [{ id: jobC, name: 'Old Job' }]
    })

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

    const partial = remainingSnapshotAfterRestore(snapshot, new Set([jobB, jobD]))
    expect(partial?.originallyEnabledJobIds).toEqual([jobA])
    expect(partial?.alreadyDisabledJobIds).toEqual([jobC])

    expect(remainingSnapshotAfterRestore(snapshot, new Set([jobA, jobB, jobD]))).toBeUndefined()
  })

  it('derives durable serverTargetId from normalized server name (surviving new targetId UUIDs) and supports legacy targetId matching', () => {
    expect(durableServerTargetId({ targetId: 't-123', server: 'PROD01' })).toBe('sqlserver:prod01')
    expect(durableServerTargetId({ targetId: 't-999', server: 'tcp:PROD01,1433' })).toBe('sqlserver:prod01')
    expect(durableServerTargetId({ targetId: 't-998', server: 'tcp:PROD01, 1433' })).toBe('sqlserver:prod01')
    expect(durableServerTargetId({ server: 'PROD01.CORP\\INST' })).toBe('sqlserver:prod01.corp\\inst')
    expect(durableServerTargetId({ targetId: 't-fallback', server: '' })).toBe('t-fallback')
    // Trimmed after 128-char slice so trailing whitespace never slips through.
    const paddedLong = 'a'.repeat(117) + '   suffix'
    expect(durableServerTargetId({ server: paddedLong }).endsWith(' ')).toBe(false)

    // Legacy snapshot keyed by UUID still matches when targetId matches.
    const legacy = sampleSnapshot({ serverTargetId: 'legacy-uuid-1' })
    expect(snapshotMatchesServer(legacy, { server: 'prod01', targetId: 'legacy-uuid-1' })).toBe(true)
    expect(snapshotMatchesServer(legacy, { server: 'prod01', targetId: 'other-uuid' })).toBe(false)
  })
})

describe('SuspendSnapshotStore main-process persistence', () => {
  it('persists atomically in compact JSON, refuses the 21st active snapshot without evicting the oldest, and removes by id', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    const store = new SuspendSnapshotStore(filePath)

    expect((await store.load()).snapshots).toEqual([])

    const oldestId = crypto.randomUUID()
    await store.save(sampleSnapshot({
      id: oldestId,
      serverTargetId: 'sqlserver:prod-server',
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
      label: 'Prod critical window'
    }))

    // Fill remaining 19 slots on dev-server (total 20 active snapshots).
    const devIds: string[] = []
    for (let i = 1; i < suspendSnapshotLimits.maxSnapshots; i++) {
      const id = crypto.randomUUID()
      devIds.push(id)
      const createdAt = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString()
      const saved = await store.save(sampleSnapshot({ id, serverTargetId: 'sqlserver:dev-server', createdAt, label: `Dev window ${i}` }))
      expect(saved.snapshots.length).toBe(i + 1)
    }

    // 21st save MUST BE REFUSED — NEVER evict the oldest active prod-server snapshot!
    await expect(store.save(sampleSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'sqlserver:dev-server',
      createdAt: new Date(Date.UTC(2026, 11, 1, 1, 0, 0)).toISOString(),
      label: 'Overflow 21st'
    }))).rejects.toThrow(suspendSnapshotSentences.capReached)

    // Updating an existing snapshot in place (same id, e.g. trimming pending or partial restore) STILL succeeds at 20!
    const trimmed = await store.save(sampleSnapshot({
      id: oldestId,
      serverTargetId: 'sqlserver:prod-server',
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0)).toISOString(),
      label: 'Prod critical window',
      originallyEnabledJobIds: [jobA]
    }))
    expect(trimmed.snapshots).toHaveLength(20)

    const loaded = await new SuspendSnapshotStore(filePath).load()
    expect(loaded.snapshots).toHaveLength(20)
    expect(loaded.snapshots.some(item => item.id === oldestId && item.serverTargetId === 'sqlserver:prod-server')).toBe(true)

    const rawText = await readFile(filePath, 'utf8')
    expect(rawText).not.toMatch(/password|secret|token|connectionString/i)
    // Compact JSON: single line with no pretty-print indentation.
    expect(rawText.includes('\n  ')).toBe(false)

    // Removing one snapshot frees a slot so a new one can be saved.
    const remaining = await store.remove(devIds[0]!)
    expect(remaining).toHaveLength(19)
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

  it('stays strictly in memory and never touches disk when smokeProfile triggers profilePathsRefused', async () => {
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

  it('notifies onWarning when load returns a quarantine warning', async () => {
    const onWarning = vi.fn()
    const service = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [], warning: 'Agent suspend snapshots were invalid (not valid JSON) and were reset; the original file was kept.' } }))
    }, { onWarning })
    await service.ensureLoaded()
    expect(onWarning).toHaveBeenCalledWith('Agent suspend snapshots were invalid (not valid JSON) and were reset; the original file was kept.')
    service.dispose()
  })

  it('refuses writes while unreadable without overwriting, and recovers when a subsequent read succeeds (e.g. AV/OneDrive lock released)', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    let locked = true
    const writeBytesAtomic = vi.fn(async () => {})
    const store = new SuspendSnapshotStore(filePath, {
      readJsonFile: async () => {
        if (locked) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return { kind: 'missing' as const }
      },
      quarantine: vi.fn(async () => {}),
      writeBytesAtomic
    })
    await expect(store.load()).rejects.toThrow(suspendSnapshotSentences.unreadable)
    await expect(store.save(sampleSnapshot())).rejects.toThrow(suspendSnapshotSentences.unreadable)
    expect(writeBytesAtomic).not.toHaveBeenCalled()

    // Once the transient OS lock clears, save retries the read and succeeds.
    locked = false
    const saved = await store.save(sampleSnapshot())
    expect(saved.snapshots).toHaveLength(1)
    expect(writeBytesAtomic).toHaveBeenCalledTimes(1)
  })

  it('rejects saves that would exceed the 512 KiB file size cap (e.g. 128-char CJK job names)', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'agent-suspend-snapshots.json')
    const store = new SuspendSnapshotStore(filePath)
    const cjkName = '保守ジョブ名称'.repeat(18) // 126 CJK chars (~378 UTF-8 bytes each)
    let hitTooLarge = false
    for (let s = 0; s < 20; s++) {
      const jobs = Array.from({ length: 100 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(s * 1000 + i + 1).padStart(12, '0')}`,
        name: `${cjkName}${i}`
      }))
      const snap = buildSuspendSnapshot({
        id: crypto.randomUUID(),
        serverTargetId: 'sqlserver:cjk-prod',
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, s, 0)).toISOString(),
        label: `CJK Window ${s}`,
        disabledJobs: jobs,
        alreadyDisabledJobs: []
      })
      try {
        await store.save(snap)
      } catch (error) {
        expect(error instanceof Error ? error.message : String(error)).toContain('512 KiB')
        hitTooLarge = true
        break
      }
    }
    expect(hitTooLarge).toBe(true)
  })
})

describe('JobActivityService Maintenance Suspend & Restore end-to-end', () => {
  const jobCols = liveProbes[agentJobsProbe].tables![0]!.columns

  function makeTable(rows: readonly (readonly string[])[], revision = 1) {
    return {
      probe: agentJobsProbe,
      index: 0,
      mode: 'snapshot' as const,
      revision,
      descriptor: {
        generation: 1,
        resultId: revision,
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

  function makeConn(id: string, targetId: string, server = 'prod01.corp'): LiveConnection {
    return {
      id,
      targetId,
      server,
      database: 'master',
      serverVersion: '16.0',
      generation: 1,
      engineEdition: 3,
      environment: 'Production',
      options: { ...connectionOptions, server, environment: 'Production' },
      lifecycle: { state: 'connected', handle: { id, generation: 1 } }
    }
  }

  it('writes pending snapshot BEFORE disabling, refuses with ZERO executeObjectAction calls when save rejects, and trims/removes afterwards', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeConn('conn-prod', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'prod01.corp')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const order: string[] = []
    const api = {
      describeObject: vi.fn(),
      agentProfile: vi.fn(async () => ({ ok: true as const, value: { profile: sysadminProfile, elapsedMs: 1 } })),
      executeObjectAction: vi.fn(async (params: { action: string; agentIdentity?: { jobId: string } }): Promise<{ ok: true; value: { steps: { status: 'done'; title: string }[]; messages: never[]; elapsedMs: number } } | { ok: false; error: string }> => {
        order.push(`action:${params.action}:${params.agentIdentity?.jobId}`)
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: params.action }], messages: [], elapsedMs: 1 } }
      })
    }

    // Case 1: save rejects up front -> ZERO executeObjectAction calls!
    const failingStore = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [] } })),
      saveAgentSuspendSnapshot: vi.fn(async () => ({ ok: false as const, error: suspendSnapshotSentences.tooLarge })),
      removeAgentSuspendSnapshot: vi.fn(async () => ({ ok: true as const, value: [] }))
    })
    const svc1 = new JobActivityService({
      api: api as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      targetIdOf: () => conn.targetId,
      suspendSnapshots: failingStore
    })
    const doc1 = svc1.open('conn-prod')
    const failedOutcome = await svc1.suspendSelected(doc1, {
      label: 'Patch\u200b window\u200b',
      jobs: [{ id: jobA, name: 'ETL Load', enabled: true, status: 'Idle', lastRun: '' }]
    })
    expect(failedOutcome.error).toContain('512 KiB')
    expect(failedOutcome.disabledCount).toBe(0)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    svc1.dispose()
    failingStore.dispose()

    // Case 2: save succeeds BEFORE first disable; verify ordering!
    let stored: readonly SuspendSnapshot[] = []
    const trackingStore = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [...stored] } })),
      saveAgentSuspendSnapshot: vi.fn(async snap => {
        order.push(`save:${snap.originallyEnabledJobIds.length}`)
        stored = [snap, ...stored.filter(item => item.id !== snap.id)]
        return { ok: true as const, value: { snapshot: snap, snapshots: [...stored], pruned: 0 } }
      }),
      removeAgentSuspendSnapshot: vi.fn(async id => {
        order.push(`remove:${id}`)
        stored = stored.filter(item => item.id !== id)
        return { ok: true as const, value: [...stored] }
      })
    })
    const svc2 = new JobActivityService({
      api: api as never,
      documents,
      panes,
      live,
      connections: connectionsStore,
      targetIdOf: () => conn.targetId,
      suspendSnapshots: trackingStore
    })
    const doc2 = svc2.open('conn-prod')
    const okOutcome = await svc2.suspendSelected(doc2, {
      label: '\u202ePatch\u202c',
      jobs: [
        { id: jobA, name: 'ETL Load', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobB, name: 'Backup', enabled: true, status: 'Idle', lastRun: '' }
      ]
    })
    expect(okOutcome.error).toBeUndefined()
    expect(okOutcome.snapshot?.label).toBe('Patch')
    expect(order[0]).toBe('save:2')
    expect(order[1]).toBe(`action:disable:${jobA}`)
    expect(order[2]).toBe(`action:disable:${jobB}`)

    // Case 3: if all disables fail, pending snapshot is removed cleanly!
    api.executeObjectAction.mockResolvedValue({ ok: false as const, error: 'SQL error' })
    const allFail = await svc2.suspendSelected(doc2, {
      label: 'All fail window',
      jobs: [{ id: jobD, name: 'Fail Job', enabled: true, status: 'Idle', lastRun: '' }]
    })
    expect(allFail.error).toContain('No jobs were disabled')
    expect(trackingStore.getSnapshot().snapshots).toHaveLength(1) // only the prior successful snapshot remains

    svc2.dispose()
    trackingStore.dispose()
  })

  it('refuses 21st Suspend up front with ZERO disables while preserving the oldest active snapshot', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeConn('conn-dev', 'dev-target-1', 'dev01.corp')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const api = { describeObject: vi.fn(), executeObjectAction: vi.fn() }
    const suspendSnapshots = new SuspendSnapshotService({})

    // Pre-fill 20 active snapshots (oldest on prod-server).
    const oldestProdId = crypto.randomUUID()
    await suspendSnapshots.save(sampleSnapshot({
      id: oldestProdId,
      serverTargetId: 'sqlserver:prod-server',
      createdAt: '2026-12-01T00:00:00.000Z',
      label: 'Prod active'
    }))
    for (let i = 1; i < 20; i++) {
      await suspendSnapshots.save(sampleSnapshot({
        serverTargetId: 'sqlserver:dev01.corp',
        createdAt: new Date(Date.UTC(2026, 11, 2, 0, i, 0)).toISOString(),
        label: `Dev ${i}`
      }))
    }

    const service = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: () => conn.targetId, suspendSnapshots
    })
    const docId = service.open('conn-dev')
    const res = await service.suspendSelected(docId, {
      label: '21st suspend',
      jobs: [{ id: jobA, name: 'Job A', enabled: true, status: 'Idle', lastRun: '' }]
    })
    expect(res.error).toBe(suspendSnapshotSentences.capReached)
    expect(api.executeObjectAction).not.toHaveBeenCalled()
    expect(suspendSnapshots.getSnapshot().snapshots.some(s => s.id === oldestProdId)).toBe(true)

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('reconnects with a brand-new targetId after Remove from Explorer and still finds and restores the snapshot', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn1 = makeConn('conn-1', '11111111-1111-4111-8111-111111111111', 'PROD01.CORP')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn1])
    const live = fakeLive()
    const calls: { readonly action: string; readonly jobId?: string }[] = []
    const api = {
      describeObject: vi.fn(),
      agentProfile: vi.fn(async () => ({ ok: true as const, value: { profile: sysadminProfile, elapsedMs: 1 } })),
      executeObjectAction: vi.fn(async (params: { action: string; agentIdentity?: { jobId: string } }) => {
        calls.push({ action: params.action, jobId: params.agentIdentity?.jobId })
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: params.action }], messages: [], elapsedMs: 1 } }
      })
    }
    const suspendSnapshots = new SuspendSnapshotService({})
    const jobChanged = vi.fn()
    const service = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: cid => connectionsStore.getSnapshot().find(c => c.id === cid)?.targetId, suspendSnapshots, jobChanged
    })

    const doc1 = service.open('conn-1')
    const suspended = await service.suspendSelected(doc1, {
      label: 'Weekend maintenance',
      jobs: [
        { id: jobA, name: 'ETL Load', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobC, name: 'Already Off', enabled: false, status: 'Idle', lastRun: '' }
      ]
    })
    expect(suspended.disabledCount).toBe(1)
    service.closed(doc1)

    // Simulate Remove from Explorer + pruneUnreferenced -> reconnect gets a BRAND-NEW targetId UUID and tcp:,1433 spelling!
    const conn2 = makeConn('conn-2', '99999999-9999-4999-8999-999999999999', 'tcp:prod01.corp,1433')
    ;(connectionsStore as unknown as { publish(v: readonly LiveConnection[]): void }).publish([conn2])

    const doc2 = service.open('conn-2')
    const matching = suspendSnapshots.forServer(service.serverMatch(doc2))
    expect(matching).toHaveLength(1)
    expect(matching[0]!.label).toBe('Weekend maintenance')

    live.handles[1]!.tables.set(`${agentJobsProbe}:0`, makeTable([
      ['ETL Load', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', 'muted'],
      ['Already Off', 'No', 'Idle', '', 'Succeeded', '', '', '', 'Legacy', 'Yes', 'No', 'sa', jobC, '2025-01-01', 'muted']
    ]) as never)

    const liveRead = await service.readAllLiveJobs(doc2)
    expect(liveRead?.fullVisibility).toBe(true)
    const diff = diffSuspendSnapshot(matching[0]!, liveRead!.jobs)
    calls.length = 0
    const restored = await service.restoreSnapshot(doc2, matching[0]!, diff, { truncated: false, fullVisibility: liveRead!.fullVisibility })
    expect(restored.restoredCount).toBe(1)
    expect(calls).toEqual([{ action: 'enable', jobId: jobA }])
    expect(jobChanged.mock.calls).toEqual([['conn-1', jobA, 'ETL Load'], ['conn-2', jobA, 'ETL Load']])
    expect(suspendSnapshots.forServer(service.serverMatch(doc2))).toHaveLength(0)

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('re-reads fresh live enabled state before disable and treats unknown enabled as disabled', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeConn('conn-prod', 't-fresh', 'prod01.corp')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const disabledIds: string[] = []
    const api = {
      describeObject: vi.fn(),
      executeObjectAction: vi.fn(async (params: { agentIdentity?: { jobId: string } }) => {
        if (params.agentIdentity?.jobId) disabledIds.push(params.agentIdentity.jobId)
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
      })
    }
    const suspendSnapshots = new SuspendSnapshotService({})
    const service = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: () => conn.targetId, suspendSnapshots
    })
    const docId = service.open('conn-prod')

    // Live table shows jobB was disabled by someone else while the dialog was open!
    live.handles[0]!.tables.set(`${agentJobsProbe}:0`, makeTable([
      ['Job A', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', ''],
      ['Job B', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobB, '2025-01-01', 'muted']
    ]) as never)

    // Dialog passed stale enabled: true for jobB, and enabled: undefined for jobD (not in table).
    const res = await service.suspendSelected(docId, {
      label: 'Fresh state check',
      jobs: [
        { id: jobA, name: 'Job A', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobB, name: 'Job B', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobD, name: 'Job D', status: 'Idle', lastRun: '' } // enabled is undefined -> MUST default to disabled!
      ]
    })
    expect(disabledIds).toEqual([jobA])
    expect(res.disabledCount).toBe(1)
    expect(res.alreadyDisabledCount).toBe(2)
    expect(res.snapshot?.originallyEnabledJobIds).toEqual([jobA])
    expect(res.snapshot?.alreadyDisabledJobIds).toEqual([jobB, jobD])

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('triggers handle.refresh() before planning Suspend, skips a job newly disabled by that refresh, handles transient getWindow release errors, and reports pending-snapshot remove failures', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeConn('conn-prod', 't-refresh', 'prod01.corp')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const disabledIds: string[] = []
    const api = {
      describeObject: vi.fn(),
      agentProfile: vi.fn(async () => ({ ok: true as const, value: { profile: sysadminProfile, elapsedMs: 1 } })),
      executeObjectAction: vi.fn(async (params: { agentIdentity?: { jobId: string } }) => {
        if (params.agentIdentity?.jobId) disabledIds.push(params.agentIdentity.jobId)
        return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
      })
    }
    const suspendSnapshots = new SuspendSnapshotService({})
    const service = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: () => conn.targetId, suspendSnapshots
    })
    const docId = service.open('conn-prod')
    const handle = live.handles[0]!
    handle.set({ status: 'live' })
    // Initially both jobA and jobB appear enabled in table 0.
    handle.tables.set(`${agentJobsProbe}:0`, makeTable([
      ['Job A', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', ''],
      ['Job B', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobB, '2025-01-01', '']
    ], 1) as never)

    // When handle.refresh() fires before planning, simulate the server returning jobB newly disabled by another DBA!
    const origRefresh = handle.refresh
    handle.refresh = () => {
      origRefresh()
      if (handle.refreshes === 1) {
        queueMicrotask(() => {
          handle.tables.set(`${agentJobsProbe}:0`, makeTable([
            ['Job A', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', ''],
            ['Job B', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobB, '2025-01-01', 'muted']
          ], 2) as never)
          handle.deliver({ type: 'live.tick', seq: 10, sampledAt: 10, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000 }] })
        })
      }
    }

    const res = await service.suspendSelected(docId, {
      label: 'Refresh check',
      jobs: [
        { id: jobA, name: 'Job A', enabled: true, status: 'Idle', lastRun: '' },
        { id: jobB, name: 'Job B', enabled: true, status: 'Idle', lastRun: '' }
      ]
    })
    expect(handle.refreshes).toBeGreaterThanOrEqual(1)
    expect(disabledIds).toEqual([jobA])
    expect(res.disabledCount).toBe(1)
    expect(res.alreadyDisabledCount).toBe(1)
    expect(res.snapshot?.originallyEnabledJobIds).toEqual([jobA])
    expect(res.snapshot?.alreadyDisabledJobIds).toEqual([jobB])

    // Mid-run transient RESULT_RELEASED from getWindow must NOT throw or wedge bulk.running!
    const releasingTable = makeTable([['Job A', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', '']], 3)
    releasingTable.handle.getWindow = async () => { throw Object.assign(new Error('released'), { code: 'RESULT_RELEASED' }) }
    handle.tables.set(`${agentJobsProbe}:0`, releasingTable as never)
    handle.set({ status: 'connecting' }) // skip waiting on refresh for second call
    const transientRes = await service.suspendSelected(docId, {
      label: 'Transient release check',
      jobs: [{ id: jobA, name: 'Job A', enabled: true, status: 'Idle', lastRun: '' }]
    })
    expect(transientRes.error).toBeUndefined()
    expect(transientRes.disabledCount).toBe(1)
    expect(service.get(docId)?.bulk?.running).toBe(false)
    service.dispose()

    // When 0 jobs are disabled AND remove() fails, surface the error and return the pending snapshot still on disk.
    const removeFailStore = new SuspendSnapshotService({
      loadAgentSuspendSnapshots: vi.fn(async () => ({ ok: true as const, value: { snapshots: [] } })),
      saveAgentSuspendSnapshot: vi.fn(async snap => ({ ok: true as const, value: { snapshot: snap, snapshots: [snap], pruned: 0 } })),
      removeAgentSuspendSnapshot: vi.fn(async () => ({ ok: false as const, error: 'Disk locked on remove' }))
    })
    api.executeObjectAction.mockResolvedValue({ ok: false as const, error: 'SQL error' } as never)
    const svcRemoveFail = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: () => conn.targetId, suspendSnapshots: removeFailStore, preSuspendRefreshTimeoutMs: 0
    })
    const docRf = svcRemoveFail.open('conn-prod')
    const rfOutcome = await svcRemoveFail.suspendSelected(docRf, {
      label: 'Remove fails',
      jobs: [{ id: jobD, name: 'Job D', enabled: true, status: 'Idle', lastRun: '' }]
    })
    expect(rfOutcome.snapshot?.label).toBe('Remove fails')
    expect(rfOutcome.error).toContain('could not be removed: Disk locked on remove')

    svcRemoveFail.dispose()
    removeFailStore.dispose()
    suspendSnapshots.dispose()
  })

  it('gates clearFiltersAndWaitUnfiltered on argsState.appliedSeq >= seq (rejecting in-flight stale filtered samples) and protects deletions under SQLAgentUserRole', async () => {
    const { documents } = documentFixture()
    const panes = new PaneService()
    const conn = makeConn('conn-prod', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'prod02.corp')
    const connectionsStore = new SnapshotStore<readonly LiveConnection[]>([conn])
    const live = fakeLive()
    const suspendSnapshots = new SuspendSnapshotService({})

    let actionStep = 0
    const api = {
      describeObject: vi.fn(),
      // Login is SQLAgentUserRole -> sees only its own jobs, NOT all server jobs!
      agentProfile: vi.fn(async () => ({ ok: true as const, value: { profile: userRoleProfile, elapsedMs: 1 } })),
      executeObjectAction: vi.fn(async () => {
        actionStep++
        if (actionStep === 1) return { ok: true as const, value: { steps: [{ status: 'done' as const, title: 'disable' }], messages: [], elapsedMs: 1 } }
        if (actionStep === 2) return { ok: false as const, error: 'Connection dropped', code: 'CONNECTION_LOST' as const }
        throw new Error('Transport boom')
      })
    }

    const service = new JobActivityService({
      api: api as never, documents, panes, live, connections: connectionsStore, targetIdOf: () => conn.targetId, suspendSnapshots,
      now: () => new Date('2026-12-13T03:00:00.000Z')
    })

    const docId = service.open('conn-prod')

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
    expect(suspended.snapshot?.originallyEnabledJobIds).toEqual([jobA, jobB])

    // Should Fix #7: stale in-flight filtered sample arriving AFTER clearFilters must NOT resolve the waiter!
    const handle = live.handles[0]!
    service.setText(docId, 'Job A')
    handle.applyArgs(agentJobsProbe) // appliedSeq = 1 (filtered)
    handle.holdArgsApplied = true // hold backend ack of the upcoming clear!

    let resolved = false
    const waitPromise = service.clearFiltersAndWaitUnfiltered(docId).then(ok => { resolved = ok; return ok })
    await Promise.resolve()

    // Non-resorted in-flight sample taken under the OLD filter arrives (appliedSeq is still 1 < required seq 2)!
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000 }] })
    await Promise.resolve()
    expect(resolved).toBe(false)

    // Resorted sample after apply STILL does not resolve until non-resorted fresh sample arrives.
    handle.applyArgs(agentJobsProbe)
    handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000, resorted: true }] })
    await Promise.resolve()
    expect(resolved).toBe(false)

    // Fresh non-resorted sample with appliedSeq >= seq resolves deterministically!
    handle.deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000 }] })
    expect(await waitPromise).toBe(true)

    // Abort resolves false cleanly.
    service.setText(docId, 'Job B')
    const abortController = new AbortController()
    const abortedWait = service.clearFiltersAndWaitUnfiltered(docId, abortController.signal)
    abortController.abort()
    expect(await abortedWait).toBe(false)

    // Should Fix #8: SQLAgentUserRole cannot see other owners' jobs -> jobB missing from an UNTRUNCATED list
    // MUST remain in the snapshot rather than being dropped as deleted!
    api.executeObjectAction.mockResolvedValue({ ok: true as const, value: { steps: [{ status: 'done' as const, title: 'enable' }], messages: [], elapsedMs: 1 } })
    handle.tables.set(`${agentJobsProbe}:0`, makeTable([
      ['Job A', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'user1', jobA, '2025-01-01', 'muted']
    ]) as never)
    const liveRead = await service.readAllLiveJobs(docId)
    expect(liveRead?.truncated).toBe(false)
    expect(liveRead?.fullVisibility).toBe(false)

    const snap = suspendSnapshots.forServer(service.serverMatch(docId))[0]!
    const diff = diffSuspendSnapshot(snap, liveRead!.jobs)
    expect(diff.toRestore.map(j => j.id)).toEqual([jobA])
    expect(diff.deleted.map(j => j.id)).toEqual([jobB])

    const restoredUserRole = await service.restoreSnapshot(docId, snap, diff, { truncated: false })
    expect(restoredUserRole.restoredCount).toBe(1)
    expect(restoredUserRole.remainingSnapshot?.originallyEnabledJobIds).toEqual([jobB])
    expect(suspendSnapshots.forServer(service.serverMatch(docId))[0]?.originallyEnabledJobIds).toEqual([jobB])

    // Disconnecting the document preserves durable identity so offline chip stays visible.
    documents.update(docId, { connectionId: undefined })
    expect(service.get(docId)?.connectionId).toBeUndefined()
    expect(suspendSnapshots.forServer(service.serverMatch(docId))).toHaveLength(1)

    service.dispose()
    suspendSnapshots.dispose()
  })

  it('registers agent.manageSuspendSnapshots palette command to list and dismiss orphaned snapshots across disconnected servers', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.api.push(readyBackend())
      await Promise.resolve()
      const orphaned = sampleSnapshot({
        serverTargetId: 'sqlserver:retired-box',
        serverLabel: 'RETIRED-BOX',
        label: 'Old patch'
      })
      await fixture.suspendSnapshots.save(orphaned)
      expect(fixture.commands.isEnabled('agent.manageSuspendSnapshots')).toBe(true)

      await fixture.commands.execute('agent.manageSuspendSnapshots', undefined, 'palette')
      const pickSnap = fixture.quickInput.getSnapshot()
      expect(pickSnap.visible).toBe(true)
      expect(pickSnap.rows[0]?.item.label).toContain('Old patch')
      expect(pickSnap.rows[0]?.item.description).toContain('Disconnected')

      // Accept snapshot -> opens action menu (only Dismiss since disconnected) -> accept Dismiss -> removed!
      fixture.quickInput.accept(0)
      const pickAction = fixture.quickInput.getSnapshot()
      expect(pickAction.rows.map(r => r.item.id)).toEqual(['dismiss'])
      fixture.quickInput.accept(0)
      await vi.waitFor(() => {
        expect(fixture.suspendSnapshots.getSnapshot().snapshots).toHaveLength(0)
      })
    } finally {
      fixture.dispose()
    }
  })
})
