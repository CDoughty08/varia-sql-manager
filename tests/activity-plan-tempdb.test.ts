import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { liveProbes } from '../src/shared/live/catalog'
import { planLimits } from '../src/shared/plans'
import { activityBufferPoolSnapshotRequestSchema, activitySessionPlanRequestSchema } from '../src/shared/activity/schema'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import TempDbMemoryPane, { bufferPoolConfirmDetail, bufferPoolStatus, memoryEmptyNote, memoryTableIndex, memoryClerksStatus, tempdbSessionsStatus, tempdbSpaceStatus } from '../src/renderer/src/activity/panes/TempDbMemoryPane'
import { bufferPoolTable, planTabTitle, type SessionRef } from '../src/renderer/src/activity/session-actions'
import type { LiveHandle, LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const connUuid = '11111111-1111-4111-8111-111111111111'
const reqUuid = '22222222-2222-4222-8222-222222222222'
const sqlConnUuid = '33333333-3333-4333-8333-333333333333'

const sampleSession: SessionRef = {
  sessionId: 52,
  loginTime: '2026-11-09T08:00:00.000',
  hostProcessId: 4242,
  sqlRequestId: 0,
  startTime: '2026-11-09T08:02:00.000',
  sqlConnectionId: sqlConnUuid,
  database: 'Sales',
  login: 'app_user',
  hostName: 'APP01'
}

function monitorFixture(settings = {}) {
  const fixture = workbenchFixture({ settings })
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  return fixture
}

function stubLiveHandle(): { handle: LiveHandle; snapshot: LiveSnapshot } {
  const snapshot: LiveSnapshot = {
    status: 'live',
    connectionId: connUuid,
    probes: {
      'activity.memory': { state: 'fresh' }
    }
  } as unknown as LiveSnapshot
  const handle = {
    id: 'stub-live-handle',
    source: 'activity',
    ownerKey: 'tab:stub',
    table: () => undefined,
    ring: () => undefined,
    subscribe: () => () => {},
    getSnapshot: () => snapshot
  } as unknown as LiveHandle
  return { handle, snapshot }
}

describe('activity.sessionPlan and activity.bufferPoolSnapshot schemas', () => {
  it('accept valid plan peek and buffer pool requests and reject out-of-range or unknown fields', () => {
    expect(activitySessionPlanRequestSchema.safeParse({
      connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 52, loginTime: '2026-11-09T08:00:00.000',
      sqlRequestId: 0, sqlConnectionId: sqlConnUuid, startTime: '2026-11-09T08:02:00.000'
    }).success).toBe(true)
    expect(activitySessionPlanRequestSchema.safeParse({
      connectionId: connUuid, requestId: reqUuid, mode: 'cached', sessionId: 32_767, loginTime: '2026-11-09T08:00:00.000'
    }).success).toBe(true)
    for (const bad of [
      { connectionId: 'nope', requestId: reqUuid, mode: 'live', sessionId: 52, loginTime: '2026-11-09T08:00:00.000' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'estimated', sessionId: 52, loginTime: '2026-11-09T08:00:00.000' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 0, loginTime: '2026-11-09T08:00:00.000' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 32_768, loginTime: '2026-11-09T08:00:00.000' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 52, loginTime: 'not-a-timestamp' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 52, loginTime: '2026-11-09T08:00:00.000', sqlConnectionId: 'not-a-uuid' },
      { connectionId: connUuid, requestId: reqUuid, mode: 'live', sessionId: 52, loginTime: '2026-11-09T08:00:00.000', extra: true }
    ]) expect(activitySessionPlanRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)

    expect(activityBufferPoolSnapshotRequestSchema.safeParse({ connectionId: connUuid, requestId: reqUuid }).success).toBe(true)
    for (const bad of [
      { connectionId: 'nope', requestId: reqUuid },
      { connectionId: connUuid, requestId: 'nope' },
      { connectionId: connUuid, requestId: reqUuid, polling: true }
    ]) expect(activityBufferPoolSnapshotRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })
})

describe('Activity Monitor live/cached plan peek and TempDB & Memory', () => {
  it('pauses activity.memory while hidden and resumes it only while the TempDB & Memory pane is shown', () => {
    const { activity, connect, liveViews } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)

    const initialMemory = liveViews.last.spec.probes.find(probe => probe.probe === 'activity.memory')
    expect(initialMemory).toEqual({ probe: 'activity.memory', intervalMs: 5_000, paused: true })

    activity.setPane(id, 'secondary', 'tempdbMemory')
    const resumed = liveViews.last.calls.findLast(call => call.method === 'setProbe' && call.probe === 'activity.memory')
    expect(resumed).toEqual({ method: 'setProbe', probe: 'activity.memory', patch: { paused: false } })

    // Switching to the manual Buffer Pool sub-view pauses activity.memory; switching back resumes it.
    activity.setTempDbMemoryView(id, 'bufferPool')
    const pausedForBufferPool = liveViews.last.calls.findLast(call => call.method === 'setProbe' && call.probe === 'activity.memory')
    expect(pausedForBufferPool).toEqual({ method: 'setProbe', probe: 'activity.memory', patch: { paused: true } })

    activity.setTempDbMemoryView(id, 'tempdbSpace')
    const resumedFromBufferPool = liveViews.last.calls.findLast(call => call.method === 'setProbe' && call.probe === 'activity.memory')
    expect(resumedFromBufferPool).toEqual({ method: 'setProbe', probe: 'activity.memory', patch: { paused: false } })

    activity.setPane(id, 'secondary', 'waits')
    const repaused = liveViews.last.calls.findLast(call => call.method === 'setProbe' && call.probe === 'activity.memory')
    expect(repaused).toEqual({ method: 'setProbe', probe: 'activity.memory', patch: { paused: true } })
  })

  it('opens a Pixi Execution Plan tab with connection and database context for live and cached plan peeks', async () => {
    const { activity, api, connect, documents, notifications } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)

    const planXml = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence /></ShowPlanXML>'
    vi.mocked(api.activitySessionPlan).mockResolvedValueOnce({
      ok: true,
      value: {
        sessionId: 52, mode: 'live', state: 'present', planXml, xmlBytes: planXml.length,
        database: 'Sales', elapsedMs: 14
      }
    })

    await activity.viewSessionPlan(id, sampleSession, 'live')
    expect(api.activitySessionPlan).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: connUuid,
      mode: 'live',
      sessionId: 52,
      loginTime: sampleSession.loginTime,
      sqlRequestId: 0,
      sqlConnectionId: sqlConnUuid,
      startTime: sampleSession.startTime
    }))
    expect(documents.active).toMatchObject({
      kind: 'sqlplan',
      name: planTabTitle('live', 52, 0),
      connectionId: connUuid,
      database: 'Sales'
    })
    expect(documents.getText(documents.active!.id)).toBe(planXml)

    vi.mocked(api.activitySessionPlan).mockResolvedValueOnce({
      ok: true,
      value: {
        sessionId: 52, mode: 'cached', state: 'present', planXml, xmlBytes: planXml.length,
        source: 'textQueryPlan', requestId: 2, elapsedMs: 9
      }
    })
    await activity.viewSessionPlan(id, { ...sampleSession, sqlRequestId: 2 }, 'cached')
    expect(documents.active).toMatchObject({
      kind: 'sqlplan',
      name: planTabTitle('cached', 52, 2),
      connectionId: connUuid,
      database: 'Sales'
    })
    expect(notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('routes unavailable, SPID-changed, ended, tooLarge, and failed plan peeks to notifications without opening a tab', async () => {
    const { activity, api, connect, documents, notifications } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)
    const beforeCount = documents.getSnapshot().documents.length
    const seen: string[] = []
    const unsubscribe = notifications.subscribe(() => {
      for (const toast of notifications.getSnapshot().visible) {
        if (!seen.includes(toast.message)) seen.push(toast.message)
      }
    })

    try {
      for (const [state, note] of [
        ['ended', 'Session 52 has already ended.'],
        ['changed', 'Session 52 was reused by another connection.'],
        ['noRequest', 'Session 52 has no active request.'],
        ['unavailable', 'Live query statistics require lightweight profiling (TF 7412 on SQL Server 2016/2017).'],
        ['tooLarge', 'Execution plan exceeded the 16 MiB cap.']
      ] as const) {
        notifications.clear()
        vi.mocked(api.activitySessionPlan).mockResolvedValueOnce({
          ok: true,
          value: { sessionId: 52, mode: 'live', state, note, elapsedMs: 5 }
        })
        await activity.viewSessionPlan(id, sampleSession, 'live')
      }

      notifications.clear()
      vi.mocked(api.activitySessionPlan).mockResolvedValueOnce({
        ok: false, error: 'VIEW SERVER STATE permission was denied.', code: 'PERMISSION_DENIED'
      })
      await activity.viewSessionPlan(id, sampleSession, 'cached')
    } finally {
      unsubscribe()
    }

    expect(documents.getSnapshot().documents).toHaveLength(beforeCount)
    expect(seen.some(message => message.includes('TF 7412'))).toBe(true)
    expect(seen.some(message => message.includes('16 MiB cap'))).toBe(true)
    expect(seen.some(message => message.includes('reused'))).toBe(true)
    expect(seen.some(message => message.includes('VIEW SERVER STATE'))).toBe(true)
  })

  it('never polls activity.bufferPoolSnapshot automatically and enforces confirm -> capture -> cancel -> retry flow', async () => {
    const { activity, api, connect } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)

    // Switching to TempDB & Memory and Buffer Pool view must NEVER trigger bufferPoolSnapshot automatically.
    activity.setPane(id, 'secondary', 'tempdbMemory')
    activity.setTempDbMemoryView(id, 'bufferPool')
    activity.refresh(id)
    expect(api.activityBufferPoolSnapshot).not.toHaveBeenCalled()
    expect(activity.get(id)?.bufferPool.status).toBe('idle')

    // Confirm and cancel back to idle.
    activity.askBufferPoolSnapshot(id)
    expect(activity.get(id)).toMatchObject({ bufferPoolAsk: true, bufferPool: { status: 'idle' } })
    activity.cancelBufferPoolConfirm(id)
    expect(activity.get(id)?.bufferPoolAsk).toBeUndefined()
    activity.askBufferPoolSnapshot(id)

    // Capture a snapshot via deferred promise so we can assert loading and cancel.
    let resolvePending!: (value: Awaited<ReturnType<typeof api.activityBufferPoolSnapshot>>) => void
    vi.mocked(api.activityBufferPoolSnapshot).mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve }))
    const pending = activity.captureBufferPoolSnapshot(id)
    expect(activity.get(id)?.bufferPool.status).toBe('loading')
    expect(activity.get(id)?.bufferPoolAsk).toBeUndefined()
    activity.cancelBufferPoolSnapshot(id)
    expect(api.cancelActivity).toHaveBeenCalledTimes(1)
    expect(activity.get(id)?.bufferPool.status).toBe('idle')
    resolvePending({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
    await pending

    // Successful manual capture populates the snapshot table.
    vi.mocked(api.activityBufferPoolSnapshot).mockResolvedValueOnce({
      ok: true,
      value: {
        databases: [
          { databaseId: 5, database: 'Sales', pageCount: 16_384, cachedMb: 128, dirtyMb: 4, cleanMb: 124, freeSpaceMb: 2.5, sharePercent: 80 },
          { databaseId: 2, database: 'tempdb', pageCount: 4_096, cachedMb: 32, dirtyMb: 1, cleanMb: 31, freeSpaceMb: 0.5, sharePercent: 20 }
        ],
        totalPages: 20_480,
        totalCachedMb: 160,
        totalDirtyMb: 5,
        totalFreeSpaceMb: 3,
        truncated: false,
        capturedAt: '2026-12-12T12:00:00.000Z',
        elapsedMs: 42
      }
    })
    await activity.captureBufferPoolSnapshot(id)
    const ready = activity.get(id)?.bufferPool
    expect(ready?.status).toBe('ready')
    expect(ready?.result?.databases).toHaveLength(2)
    expect(bufferPoolTable(ready!.result!.databases).rows).toHaveLength(2)

    // Subsequent failure preserves the previous snapshot so "Show Last Snapshot" works.
    vi.mocked(api.activityBufferPoolSnapshot).mockResolvedValueOnce({ ok: false, error: 'Query timed out.', code: 'TIMEOUT' })
    await activity.captureBufferPoolSnapshot(id)
    expect(activity.get(id)?.bufferPool).toMatchObject({ status: 'failed', error: 'Query timed out.' })
    expect(activity.get(id)?.bufferPool.result?.databases).toHaveLength(2)
    activity.cancelBufferPoolSnapshot(id)
    expect(activity.get(id)?.bufferPool.status).toBe('ready')
  })

  it('cancels and ignores late plan peek and buffer pool responses after disconnect or retry', async () => {
    const { activity, api, connect, connections, documents, notifications } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)
    const beforeDocs = documents.getSnapshot().documents.length

    let resolvePlan!: (value: Awaited<ReturnType<typeof api.activitySessionPlan>>) => void
    let resolvePool!: (value: Awaited<ReturnType<typeof api.activityBufferPoolSnapshot>>) => void
    vi.mocked(api.activitySessionPlan).mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve }))
    vi.mocked(api.activityBufferPoolSnapshot).mockImplementationOnce(() => new Promise(resolve => { resolvePool = resolve }))

    const pendingPlan = activity.viewSessionPlan(id, sampleSession, 'live')
    const pendingPool = activity.captureBufferPoolSnapshot(id)
    expect(activity.get(id)?.planBusy).toEqual({ sessionId: 52, mode: 'live' })
    expect(activity.get(id)?.bufferPool.status).toBe('loading')

    // Losing the connection immediately cancels both in-flight requests and clears busy/loading states.
    connections.markLostBefore(2)
    expect(api.cancelActivity).toHaveBeenCalledTimes(2)
    expect(activity.get(id)?.planBusy).toBeUndefined()
    expect(activity.get(id)?.bufferPool.status).toBe('idle')

    // Late resolutions from the disconnected backend are completely ignored.
    const planXml = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence /></ShowPlanXML>'
    resolvePlan({ ok: true, value: { sessionId: 52, mode: 'live', state: 'present', planXml, xmlBytes: planXml.length, elapsedMs: 5 } })
    resolvePool({
      ok: true,
      value: { databases: [], totalPages: 100, totalCachedMb: 1, totalDirtyMb: 0, totalFreeSpaceMb: 0, truncated: false, elapsedMs: 5 }
    })
    await Promise.all([pendingPlan, pendingPool])
    expect(documents.getSnapshot().documents).toHaveLength(beforeDocs)
    expect(activity.get(id)?.bufferPool.result).toBeUndefined()
    expect(notifications.getSnapshot().visible).toHaveLength(0)
  })

  it('notifies cleanly when a plan peek exceeds the 8 MiB graph limit (8-16 MiB XML source fallback)', async () => {
    const { activity, api, connect, documents, notifications } = monitorFixture()
    connect(connectionInfo(connUuid))
    const id = activity.open(connUuid)
    const bigXml = '<ShowPlanXML>' + 'x'.repeat(planLimits.characters + 10) + '</ShowPlanXML>'
    vi.mocked(api.activitySessionPlan).mockResolvedValueOnce({
      ok: true,
      value: { sessionId: 52, mode: 'cached', state: 'present', planXml: bigXml, xmlBytes: bigXml.length, database: 'Sales', elapsedMs: 30 }
    })
    await activity.viewSessionPlan(id, sampleSession, 'cached')
    expect(documents.active?.kind).toBe('sqlplan')
    // Large documents stream into the Monaco model in 16 KiB chunks (isFilling=true until complete).
    expect(documents.isFilling(documents.active!.id) || documents.getText(documents.active!.id).length === bigXml.length).toBe(true)
    expect(notifications.getSnapshot().visible.some(t => t.severity === 'info' && t.message.includes('8 MiB graph limit'))).toBe(true)
  })
})

describe('TempDbMemoryPane layout and status formatting', () => {
  it('maps the activity.memory probe tables cleanly and formats status lines', () => {
    const tables = liveProbes['activity.memory'].tables ?? []
    expect([memoryTableIndex('tempdbSpace'), memoryTableIndex('tempdbSessions'), memoryTableIndex('memoryClerks')].map(index => tables[index].id))
      .toEqual(['tempdbSpace', 'tempdbSessions', 'memoryClerks'])

    expect(tempdbSpaceStatus({ rows: undefined, live: false, waiting: 'loading', refused: true })).toContain('cannot be read')
    expect(tempdbSpaceStatus({ rows: 4, live: true, waiting: 'loading', refused: false })).toBe('4 TempDB data files')
    expect(tempdbSessionsStatus({ rows: 200, truncated: 'rowLimit', live: true, waiting: 'loading', refused: false })).toBe('200 sessions using TempDB · the top 200 sessions')
    expect(memoryClerksStatus({ rows: 30, truncated: 'rowLimit', live: true, waiting: 'loading', refused: false })).toBe('Top 30 memory clerks · capped at 30 clerks')
    expect(memoryEmptyNote('tempdbSessions', { rows: 0, live: true, waiting: 'loading', refused: false }, undefined)).toContain('holding TempDB space')
    expect(bufferPoolStatus({ status: 'idle', generation: 0 })).toContain('captured only when you ask')
    expect(bufferPoolStatus({ status: 'loading', generation: 1 })).toContain('OPTION (MAXDOP 1)')
    expect(bufferPoolStatus({ status: 'failed', error: 'Busy', generation: 1 })).toBe('Busy')
    expect(bufferPoolStatus({
      status: 'ready', generation: 1,
      result: { databases: [{ databaseId: 5, database: 'Sales', pageCount: 128, cachedMb: 1, dirtyMb: 0, cleanMb: 1, freeSpaceMb: 0, sharePercent: 0.5 }], totalPages: 25600, totalCachedMb: 200, totalDirtyMb: 0, totalFreeSpaceMb: 0, truncated: true, elapsedMs: 12, capturedAt: new Date(2026, 10, 9, 14, 5, 9).toISOString() }
    })).toMatch(/ · at 14:05:09 · .*totals cover the entire buffer pool/)
    expect(bufferPoolConfirmDetail()).toContain('60 s timeout')
    expect(bufferPoolConfirmDetail(400)).toContain('400 MB')
    expect(bufferPoolConfirmDetail(400)).toContain('< 1 s')
    expect(bufferPoolConfirmDetail(320 * 1024)).toContain('320.0 GiB')
    expect(bufferPoolConfirmDetail(320 * 1024)).toContain('may exceed the 60 s timeout')
    expect(planTabTitle('live', 52, 0)).toBe('Live Plan - SPID 52.sqlplan')
    expect(planTabTitle('live', 52, 3)).toBe('Live Plan - SPID 52 (Req 3).sqlplan')
    expect(planTabTitle('cached', 52)).toBe('Cached Plan - SPID 52.sqlplan')
  })

  it('renders toolbar chips and every manual Buffer Pool state cleanly', async () => {
    const fixture = monitorFixture()
    fixture.connect(connectionInfo(connUuid))
    const id = fixture.activity.open(connUuid)
    fixture.activity.setPane(id, 'secondary', 'tempdbMemory')
    const { handle, snapshot } = stubLiveHandle()

    const renderPane = () => renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(TempDbMemoryPane, { state: fixture.activity.get(id)!, handle, snapshot })
    }))

    fixture.activity.setTempDbMemoryView(id, 'bufferPool')
    const idleHtml = renderPane()
    expect(idleHtml).toContain('TempDB Files')
    expect(idleHtml).toContain('TempDB Sessions')
    expect(idleHtml).toContain('Memory Clerks')
    expect(idleHtml).toContain('Buffer Pool')
    expect(idleHtml).toContain('data-activity-buffer-pool="idle"')
    expect(idleHtml).toContain('Capture Buffer Pool Snapshot…')
    expect(idleHtml).toContain('Capture a snapshot to see cached pages by database.')

    fixture.activity.askBufferPoolSnapshot(id)
    // The question is a dialog over the monitor (activity-page.test.ts), so the pane stays as it was, with one button in the toolbar.
    expect(renderPane()).toBe(idleHtml)
    expect([...idleHtml.matchAll(/<button[^>]*>(?:<svg.*?<\/svg>)?(?:<span>)?([^<]*Snapshot[^<]*)/g)].map(match => match[1])).toEqual(['Capture Buffer Pool Snapshot…'])

    let resolvePending!: (value: Awaited<ReturnType<typeof fixture.api.activityBufferPoolSnapshot>>) => void
    vi.mocked(fixture.api.activityBufferPoolSnapshot).mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve }))
    const pending = fixture.activity.captureBufferPoolSnapshot(id)
    const loadingHtml = renderPane()
    expect(loadingHtml).toContain('data-activity-buffer-pool="loading"')
    expect(loadingHtml).toContain('Cancel Snapshot')
    resolvePending({ ok: false, error: 'Snapshot timed out.', code: 'TIMEOUT' })
    await pending

    const failedHtml = renderPane()
    expect(failedHtml).toContain('data-activity-buffer-pool="failed"')
    expect(failedHtml).toContain('Snapshot timed out.')
    expect(failedHtml).toContain('Try Again')
  })
})
