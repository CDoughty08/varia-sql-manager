import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethodPolicies, ssisHostMethods, ssisHostSensitiveResponseMethods } from '../src/shared/ssis-host/methods'
import { SsisHostConnection } from '../src/main/ssis-host/connection'
import { SsisHostExecutionClient, type SsisHostExecutionTransport } from '../src/main/ssis-host/execution-client'
import { SsisDataViewerBufferStore, SsisExecutionService, registerSsisStudioExecutionIpc } from '../src/main/ssis-studio/execution'
import { buildDataViewerId, type SsisExecutionEvent } from '../src/shared/ssis-studio/execution'
import { buildDataViewerMarks, computeViewerDisplayOrder, DataViewerSource } from '../src/renderer/src/ssis-studio/DataViewerGrid'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'

function fakeSsisHostProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    pid: number
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: () => boolean
  }
  proc.pid = 42424
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.kill = () => {
    proc.exitCode = 0
    proc.emit('close', 0, null)
    return true
  }
  queueMicrotask(() => proc.emit('spawn'))
  return proc
}

describe('PR 7B — Interactive Live Data Viewers', () => {
  it('zeroes BOTH active and late abandoned FrameKind.EVENT bodies for ssisHost.exec.run without altering ssisHostSensitiveResponseMethods', async () => {
    expect(ssisHostMethodPolicies['ssisHost.exec.run'].sensitiveEvents).toBe(true)
    expect([...ssisHostSensitiveResponseMethods].sort()).toEqual([
      'ssisHost.dpapi.unprotect',
      'ssisHost.extensions.applyAndValidate',
      'ssisHost.extensions.inspect',
      'ssisHost.winforms.clipboard',
      'ssisHost.winforms.open'
    ])

    const proc = fakeSsisHostProcess()
    const parser = new FrameParser({ maxBody: 4 * 1024 * 1024, direction: 'toBackend' })
    const sentRequests: number[] = []
    proc.stdin.on('data', (chunk: Buffer) => {
      for (const frame of parser.push(chunk)) {
        if (frame.kind === FrameKind.HELLO) {
          proc.stdout.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
            version: PROTOCOL_VERSION,
            generation: 1,
            pid: proc.pid,
            runtime: '.NET Framework 4.8',
            platform: 'Windows',
            arch: 'x64',
            maxFrameBytes: 4 * 1024 * 1024,
            methods: [...ssisHostMethods]
          })))
        } else if (frame.kind === FrameKind.REQUEST) {
          sentRequests.push(frame.id)
        }
      }
    })

    const conn = new SsisHostConnection(
      { command: 'mock', args: [], cwd: '.', env: {}, packaged: false },
      1,
      { spawn: () => proc as never }
    )
    await conn.ready

    // Spy on FrameParser.push to capture the exact Uint8Array body buffers delivered into route().
    const observedBodies: Uint8Array[] = []
    const origPush = (conn as unknown as { parser: FrameParser }).parser.push.bind((conn as unknown as { parser: FrameParser }).parser)
    ;(conn as unknown as { parser: FrameParser }).parser.push = (chunk: Uint8Array) => {
      const frames = origPush(chunk)
      for (const f of frames) {
        if (!f.oversize && f.kind === FrameKind.EVENT) observedBodies.push(f.body)
      }
      return frames
    }

    let eventCount = 0
    const req = conn.send('ssisHost.exec.run', { trusted: true, runId: 'r1', scope: 'package', packageXmlBase64: 'QQ==' }, {
      deadlineMs: 0,
      onEvent: () => {
        eventCount++
        // Return false on the second event to trigger contained() -> abandon(id) so we can send a late event!
        return eventCount < 2
      }
    })

    // 1. Active EVENT frame for ssisHost.exec.run -> must be zeroed in route() finally!
    const ev1 = encodeFrame(FrameKind.EVENT, req.id, 0, encodeControl({
      type: 'execution.viewerBatch',
      runId: 'r1',
      viewerId: 'dv1',
      secretRow: 'SensitiveSSN-999-88-7777'
    }))
    proc.stdout.write(ev1)

    // 2. Second EVENT triggers abandon(req.id) (contained violation).
    const ev2 = encodeFrame(FrameKind.EVENT, req.id, 0, encodeControl({
      type: 'execution.viewerBatch',
      runId: 'r1',
      viewerId: 'dv1',
      secretRow: 'SecondSensitive-123'
    }))
    proc.stdout.write(ev2)

    await expect(req.done).rejects.toThrow()

    // 3. Late-arriving EVENT after req.id was abandoned -> sensitiveEventIds MUST still zero frame.body!
    const evLate = encodeFrame(FrameKind.EVENT, req.id, 0, encodeControl({
      type: 'execution.viewerBatch',
      runId: 'r1',
      viewerId: 'dv1',
      secretRow: 'LateAbandonedSecret-555'
    }))
    proc.stdout.write(evLate)

    await new Promise(resolve => setTimeout(resolve, 15))
    expect(observedBodies.length).toBe(3)
    expect(conn.lateFrames).toBe(1)
    for (const body of observedBodies) {
      expect(body.every(b => b === 0)).toBe(true)
    }

    await conn.close()
  })

  it('routes project-deployment packages with attached Data Viewers via PR 7G buildValidationProjectStream and reassembles wideRow chunks', async () => {
    const fakeIspac = Buffer.from('PK\x03\x04mock-ispac-stream', 'utf8')
    const fakeSha256 = createHash('sha256').update(fakeIspac).digest('hex')
    const stagedKinds: string[] = []
    const receivedRunParams: unknown[] = []
    const streamedEvents: SsisExecutionEvent[] = []
    const controlCalls: unknown[] = []

    const mockHost: SsisHostExecutionTransport = {
      supported: true,
      probe: async () => ({
        supported: true,
        arch: 'x64',
        runtime: '.NET Framework 4.8',
        dpapiAvailable: true,
        staReady: true,
        bands: [{ band: '17.0', sqlVersion: '2025', installed: true }]
      }),
      stageSnapshot: async (bytes, opts) => {
        stagedKinds.push(opts.kind)
        return { stageId: 'stage-proj-1', generation: 1, bytes: bytes.byteLength, sha256: fakeSha256 }
      },
      runExecution: async (params, opts) => {
        receivedRunParams.push(params)
        opts?.onSent?.(1, 1)
        opts?.onEvent?.({
          type: 'execution.viewerMeta',
          runId: params.runId,
          viewerId: 'dv-1',
          taskId: 'DFT_1',
          pathId: 'Path_1',
          pathName: 'Main Output',
          iterationIndex: 1,
          columns: [
            { name: 'OrderId', lineageId: '1', dataType: 'DT_I4' },
            { name: 'Customer', lineageId: '2', dataType: 'DT_WSTR' },
            { name: 'Notes', lineageId: '3', dataType: 'DT_WSTR' }
          ],
          optimizedOutCount: 1,
          columnsTruncated: false,
          paused: false
        }, 256)
        // Normal batch + 2-chunk wideRow reassembly test.
        opts?.onEvent?.({
          type: 'execution.viewerBatch',
          runId: params.runId,
          viewerId: 'dv-1',
          seq: 1,
          iterationIndex: 1,
          bufferIndex: 1,
          rows: [['10', 'Northwind', 'Fast']],
          totalRowsSeen: 1,
          rowsSampled: 1,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: false
        }, 256)
        opts?.onEvent?.({
          type: 'execution.viewerBatch',
          runId: params.runId,
          viewerId: 'dv-1',
          seq: 2,
          iterationIndex: 1,
          bufferIndex: 2,
          rows: [],
          wideRow: { rowIndex: 1, colOffset: 0, totalCols: 3, cells: ['20', 'Contoso'], done: false },
          totalRowsSeen: 2,
          rowsSampled: 2,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: false
        }, 256)
        opts?.onEvent?.({
          type: 'execution.viewerBatch',
          runId: params.runId,
          viewerId: 'dv-1',
          seq: 3,
          iterationIndex: 1,
          bufferIndex: 2,
          rows: [],
          wideRow: { rowIndex: 1, colOffset: 2, totalCols: 3, cells: ['ReassembledWideCell'], done: true },
          totalRowsSeen: 2,
          rowsSampled: 2,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: true
        }, 256)
        return {
          ok: true,
          status: 'succeeded',
          elapsedMs: 42,
          ssisHostPid: 9999,
          errorCount: 0,
          warningCount: 0,
          droppedEvents: 0,
          skippedExecutableIds: [],
          message: 'Succeeded'
        }
      },
      resumeExecution: async ({ runId }) => ({ runId, resumed: true, found: true }),
      stopExecution: async ({ runId }) => ({ runId, stopped: true, found: true }),
      controlDataViewer: async params => {
        controlCalls.push(params)
        return { ...params, applied: true, found: true, state: params.action === 'pause' ? 'paused' : 'streaming' }
      },
      cancel: () => {},
      stop: async () => {}
    }

    let service!: SsisExecutionService
    const client = new SsisHostExecutionClient({
      host: mockHost,
      onEvent: ev => {
        streamedEvents.push(ev)
        service.recordExecutionEvent(ev)
      }
    })

    const invokeBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.diagnostics.buildValidationProjectStream') {
        return {
          packageEntryName: 'Orders.dtsx',
          totalBytes: fakeIspac.byteLength,
          sha256: fakeSha256,
          chunked: false,
          ispacBase64: fakeIspac.toString('base64')
        }
      }
      throw new Error(`Unexpected backend method ${method}`)
    })

    service = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-proj-1',
          projectId: 'proj-1',
          canonicalRoot: '/repo',
          canonicalPath: '/repo/Proj/Orders.dtsx',
          relativePath: 'Orders.dtsx',
          targetServerVersion: 'SQLServer2025'
        }),
        resolveConnectionProject: () => ({
          solutionSessionId: 'sol-1',
          projectId: 'proj-1',
          projectName: 'SalesProj',
          projectKey: 'proj-key-1',
          canonicalRoot: '/repo',
          canonicalPath: '/repo/Proj/SalesProj.dtproj',
          isStandalone: false,
          packages: [],
          targetServerVersion: 'SQLServer2025'
        }),
        invokeBackend: invokeBackend as never
      },
      trust: { isTrusted: async () => true },
      client
    })

    const started = await service.start({
      packageId: 'pkg-proj-1',
      scope: 'package',
      dataViewers: [{ viewerId: 'dv-1', taskId: 'DFT_1', pathId: 'Path_1', pathName: 'Main Output' }]
    })
    expect(started.supported).toBe(true)
    if (!started.supported) return

    await new Promise(resolve => setTimeout(resolve, 30))

    expect(invokeBackend).toHaveBeenCalledWith('ssisStudio.diagnostics.buildValidationProjectStream', expect.objectContaining({
      rootPath: '/repo',
      projectPath: '/repo/Proj/SalesProj.dtproj',
      packagePath: '/repo/Proj/Orders.dtsx'
    }))
    expect(stagedKinds).toEqual(['project'])
    expect(receivedRunParams[0]).toMatchObject({
      kind: 'project',
      stageId: 'stage-proj-1',
      packageEntryName: 'Orders.dtsx'
    })

    const batches = streamedEvents.filter(e => e.type === 'viewerBatch')
    expect(batches).toHaveLength(2)
    expect(batches[0]!.rows).toEqual([['10', 'Northwind', 'Fast']])
    expect(batches[1]!.rows).toEqual([['20', 'Contoso', 'ReassembledWideCell']])

    // Buffered inside Main SsisDataViewerBufferStore.
    const stored = service.viewerBuffers.getBuffer(started.runId, 'dv-1')
    expect(stored?.rows).toEqual([
      ['10', 'Northwind', 'Fast'],
      ['20', 'Contoso', 'ReassembledWideCell']
    ])

    // Scrubbing clears Main-held viewer buffers.
    expect(service.scrubDataViewers({ packageId: 'pkg-proj-1' })).toEqual({ scrubbed: 1 })
    expect(service.viewerBuffers.bufferCount).toBe(0)
    expect(service.viewerBuffers.totalBufferedBytes).toBe(0)
  })

  it('exports > 64 columns via dedicated varia:ssis-studio-viewer-export using text-writer (CSV, JSON, transposed + headerColumn)', async () => {
    const writtenFiles = new Map<string, Uint8Array>()
    const service = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => { throw new Error('unused') },
        invokeBackend: async () => { throw new Error('unused') }
      },
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => [],
        start: async () => { throw new Error('unused') },
        resume: async () => ({ runId: 'r', resumed: false, found: false }),
        stop: async () => ({ runId: 'r', stopped: false, found: false }),
        reset: async () => {}
      },
      chooseExportFile: async (suggested, fmt) => ({
        path: `/tmp/${suggested}.${fmt ?? 'csv'}`,
        format: fmt ?? 'csv'
      }),
      writeExportFile: async (path, data) => {
        // Copy bytes before exportDataViewer zeroes the transient Uint8Array in finally!
        writtenFiles.set(path, new Uint8Array(data))
      }
    })

    // Populate 80 columns (exceeding localSaveRequestSchema's 64-column limit!).
    const cols = Array.from({ length: 80 }, (_, i) => ({
      name: i === 0 ? 'Key' : i === 1 ? 'Amount' : `Col_${i}`,
      lineageId: String(i + 1),
      dataType: i === 1 ? 'DT_NUMERIC' : 'DT_WSTR'
    }))
    service.recordExecutionEvent({
      type: 'viewerMeta',
      runId: 'run-exp',
      packageId: 'pkg-1',
      viewerId: 'dv-wide',
      taskId: 'DFT',
      pathId: 'P1',
      pathName: 'WidePath',
      iterationIndex: 1,
      columns: cols,
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    service.recordExecutionEvent({
      type: 'viewerBatch',
      runId: 'run-exp',
      packageId: 'pkg-1',
      viewerId: 'dv-wide',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [
        Array.from({ length: 80 }, (_, i) => (i === 0 ? 'RowA' : i === 1 ? '42.50' : `A_${i}`)),
        Array.from({ length: 80 }, (_, i) => (i === 0 ? 'RowB' : i === 1 ? '99.25' : i === 2 ? null : `B_${i}`))
      ],
      totalRowsSeen: 2,
      rowsSampled: 2,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: true
    })

    // Register IPC handlers and invoke varia:ssis-studio-viewer-export directly.
    const handlers = new Map<string, (ev: unknown, arg: unknown) => Promise<unknown>>()
    registerSsisStudioExecutionIpc({
      ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never) } },
      trusted: () => true,
      execution: service
    })

    const exportHandler = handlers.get('varia:ssis-studio-viewer-export')!
    expect(exportHandler).toBeDefined()

    // 1. JSON export of 80 columns in reversed rowOrder (validating typed numeric JSON + > 64 cols).
    const jsonRes = await exportHandler({}, {
      runId: 'run-exp',
      viewerId: 'dv-wide',
      format: 'json',
      rowOrder: [1, 0],
      suggestedName: 'wide_json'
    }) as { ok: true; value: { fileName: string; rows: number; format: string } }
    expect(jsonRes.ok).toBe(true)
    expect(jsonRes.value.rows).toBe(2)
    const jsonText = new TextDecoder().decode(writtenFiles.get('/tmp/wide_json.json'))
    const parsedJson = JSON.parse(jsonText) as Record<string, unknown>[]
    expect(parsedJson).toHaveLength(2)
    expect(parsedJson[0]!.Key).toBe('RowB')
    expect(parsedJson[0]!.Amount).toBe(99.25)
    expect(parsedJson[0]!.Col_2).toBeNull()
    expect(parsedJson[0]!.Col_79).toBe('B_79')

    // 2. Transposed CSV export with headerColumn: 0 ("RowA", "RowB").
    const csvRes = await exportHandler({}, {
      runId: 'run-exp',
      viewerId: 'dv-wide',
      format: 'csv',
      transposed: true,
      headerColumn: 0,
      suggestedName: 'wide_transposed'
    }) as { ok: true; value: { transposed: boolean; rows: number } }
    expect(csvRes.ok).toBe(true)
    expect(csvRes.value.transposed).toBe(true)
    const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(writtenFiles.get('/tmp/wide_transposed.csv'))
    expect(csvText.startsWith('\uFEFFColumn,RowA,RowB\r\n')).toBe(true)
    expect(csvText).toContain('Col_79,A_79,B_79\r\n')

    // 3. Reset scrubs all Main-held viewer buffers.
    await service.reset()
    expect(service.viewerBuffers.bufferCount).toBe(0)
  })

  it('supports DataViewerSource, sort/filter, widened GridMarks Find, and SsisStudioService viewer lifecycle scrubbing', () => {
    const columns = [
      { name: 'Id', lineageId: '1', dataType: 'DT_I4' },
      { name: 'Region', lineageId: '2', dataType: 'DT_WSTR' },
      { name: 'Revenue', lineageId: '3', dataType: 'DT_NUMERIC' }
    ]
    const rows = [
      ['10', 'West', '250.50'],
      ['2', 'East', '1000.00'],
      ['3', 'West', null]
    ]

    // Numeric sort on Id ascending -> [2, 3, 10]
    const sorted = computeViewerDisplayOrder(columns, rows, new Map(), [{ column: 0, descending: false }])
    expect(sorted).toEqual([1, 2, 0])

    // Filter Region == 'West' + sort Revenue descending
    const filtered = computeViewerDisplayOrder(
      columns,
      rows,
      new Map([[1, { values: ['West'] }]]),
      [{ column: 2, descending: true }]
    )
    expect(filtered).toEqual([0, 2])

    // DataViewerSource + buildDataViewerMarks (widened GridMarks.handle: GridSource)
    const source = new DataViewerSource(columns, rows, sorted)
    const win = source.peekWindow(0, 3)
    expect(win.count).toBe(3)
    expect(win.text[0]).toBe('2')

    const found = buildDataViewerMarks(source, 'west', 1)
    expect(found.matches).toHaveLength(2)
    expect(found.marks?.handle).toBe(source)
    expect(found.marks?.current).toEqual({ row: 2, column: 1 })

    // SsisStudioService viewer attachment, live streaming, and scrubbing
    const scrubSpy = vi.fn(async () => ({ ok: true as const, value: { scrubbed: 1 } }))
    const studio = new SsisStudioService({
      confirmClose: async () => ({ ok: true, value: 'save' }),
      ssisStudio: {
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: () => () => {},
        scrubDataViewers: scrubSpy
      } as never
    })

    const attached = studio.toggleAttachedDataViewer('pkg-1', {
      viewerId: 'dv-1',
      taskId: 'DFT_1',
      pathId: 'Path_1',
      pathName: 'Main Path'
    })
    expect(attached).toBe(true)
    expect(studio.getSnapshot().attachedViewersByPackage['pkg-1']).toHaveLength(1)

    studio.applyExecutionEvent({
      type: 'viewerMeta',
      runId: 'r-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      taskId: 'DFT_1',
      pathId: 'Path_1',
      pathName: 'Main Path',
      iterationIndex: 1,
      columns,
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    studio.applyExecutionEvent({
      type: 'viewerBatch',
      runId: 'r-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows,
      totalRowsSeen: 3,
      rowsSampled: 3,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: true
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-1']?.rows).toHaveLength(3)

    studio.scrubDataViewers('pkg-1')
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()
    expect(scrubSpy).toHaveBeenCalledWith({ packageId: 'pkg-1' })

    const store = new SsisDataViewerBufferStore()
    expect(store.bufferCount).toBe(0)
    studio.dispose()
  })

  it('derives collision-free <= 64-char viewerIds for long-prefix paths, guards wideRow drops/evictions, and detaches paused viewers on close', async () => {
    // 1. Finding #1: two long-prefix paths in the same GUID task must never collide after truncation.
    const taskId = '{33333333-3333-3333-3333-333333333333}'
    const pathA = 'Package\\Batch Loop\\Load Enterprise Retail Orders Daily.Paths[Derived Column Output A]'
    const pathB = 'Package\\Batch Loop\\Load Enterprise Retail Orders Daily.Paths[Derived Column Output B]'
    const idA = buildDataViewerId(taskId, pathA)
    const idB = buildDataViewerId(taskId, pathB)
    expect(idA).not.toBe(idB)
    expect(idA.length).toBeLessThanOrEqual(64)
    expect(idB.length).toBeLessThanOrEqual(64)
    expect(idA).toMatch(/^dv_[A-Za-z0-9_-]+$/)
    expect(idB).toMatch(/^dv_[A-Za-z0-9_-]+$/)
    expect(buildDataViewerId(taskId, pathA)).toBe(idA)

    // 2. Finding #2: dropped middle wideRow chunk is discarded (never emits bogus NULLs),
    //    and stale incomplete wideRow is evicted on newer rowIndex or non-wide batch.
    const capturedBatches: SsisExecutionEvent[] = []
    const hostTransport: SsisHostExecutionTransport = {
      supported: true,
      probe: async () => ({
        supported: true,
        arch: 'x64',
        runtime: '.NET Framework 4.8',
        dpapiAvailable: true,
        staReady: true,
        bands: [{ band: '17.0', sqlVersion: '2025', installed: true }]
      }),
      stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
      abortStage: async () => {},
      runExecution: async (params, options) => {
        const runId = params.runId
        // Emit stale incomplete wideRow rowIndex=0 (never receives done:true)
        options?.onEvent?.({
          type: 'execution.viewerBatch',
          runId,
          viewerId: 'dv-drop',
          seq: 1,
          iterationIndex: 1,
          bufferIndex: 1,
          rows: [],
          wideRow: { rowIndex: 0, colOffset: 0, totalCols: 3, cells: ['stale0'], done: false },
          totalRowsSeen: 1,
          rowsSampled: 1,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: false
        }, 1)
        // Now emit rowIndex=1 with colOffset 0 and colOffset 2 (missing middle col 1!) + done: true
        options?.onEvent?.({
          type: 'execution.viewerBatch',
          runId,
          viewerId: 'dv-drop',
          seq: 2,
          iterationIndex: 1,
          bufferIndex: 1,
          rows: [],
          wideRow: { rowIndex: 1, colOffset: 0, totalCols: 3, cells: ['a'], done: false },
          totalRowsSeen: 2,
          rowsSampled: 2,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: false
        }, 1)
        options?.onEvent?.({
          type: 'execution.viewerBatch',
          runId,
          viewerId: 'dv-drop',
          seq: 3,
          iterationIndex: 1,
          bufferIndex: 1,
          rows: [],
          wideRow: { rowIndex: 1, colOffset: 2, totalCols: 3, cells: ['c'], done: true },
          totalRowsSeen: 2,
          rowsSampled: 2,
          truncatedCells: 0,
          rowsCapped: false,
          bytesCapped: false,
          paused: false,
          endOfRowset: true
        }, 1)
        return { ok: true, status: 'succeeded', elapsedMs: 5, ssisHostPid: 1234, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'OK' }
      },
      resumeExecution: async () => ({ runId: 'r', resumed: false, found: false }),
      stopExecution: async () => ({ runId: 'r', stopped: true, found: true }),
      controlDataViewer: async () => ({ runId: 'r', viewerId: 'dv', action: 'detach', applied: true, found: true, state: 'detached' }),
      cancel: () => {},
      stop: async () => {},
      restart: async () => {}
    }

    const client = new SsisHostExecutionClient({
      host: hostTransport,
      onEvent: ev => { if (ev.type === 'viewerBatch') capturedBatches.push(ev) }
    })
    const started = await client.start({
      trusted: true,
      packageId: 'pkg-w',
      packageName: 'Wide.dtsx',
      scope: 'package',
      targetBand: '17.0',
      packageXml: '<DTS:Executable />',
      dataViewers: [{ viewerId: 'dv-drop', taskId: 'DFT', pathId: 'P1', pathName: 'P1' }]
    })
    expect(started.supported).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(capturedBatches).toHaveLength(1)
    // Incomplete wide row (missing col 1) MUST be discarded -> 0 emitted rows (never ['a', null, 'c'])!
    expect((capturedBatches[0] as Extract<SsisExecutionEvent, { type: 'viewerBatch' }>).rows).toEqual([])

    // 3. Finding #3: closing Data Viewers while a viewer is paused sends detach BEFORE scrubbing.
    const controlSpy = vi.fn(async (input: { runId: string; viewerId: string; action: string }) => ({
      ok: true as const,
      value: { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: true, found: true, state: 'detached' }
    }))
    const scrubSpy = vi.fn(async () => ({ ok: true as const, value: { removed: 1 } }))
    const studio = new SsisStudioService({
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: () => () => {},
        controlDataViewer: controlSpy,
        scrubDataViewers: scrubSpy
      } as never
    })
    studio.applyExecutionEvent({
      type: 'started',
      runId: 'run-paused',
      packageId: 'pkg-1',
      packageName: 'Orders.dtsx',
      targetBand: '17.0',
      scope: 'package',
      ssisHostPid: 1234,
      skippedExecutableIds: []
    })
    studio.applyExecutionEvent({
      type: 'viewerMeta',
      runId: 'run-paused',
      packageId: 'pkg-1',
      viewerId: idA,
      taskId,
      pathId: pathA,
      pathName: 'Output A',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: true
    })
    studio.detachActiveDataViewers('pkg-1')
    studio.scrubDataViewers('pkg-1')
    expect(controlSpy).toHaveBeenCalledWith({ runId: 'run-paused', viewerId: idA, action: 'detach' })
    expect(scrubSpy).toHaveBeenCalledWith({ packageId: 'pkg-1' })
    studio.dispose()
  })
})
