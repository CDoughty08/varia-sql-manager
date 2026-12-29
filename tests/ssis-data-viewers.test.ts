import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION } from '../src/shared/ipc/wire/protocol'
import * as textWriter from '../src/shared/results/text-writer'
import { ssisHostMethodPolicies, ssisHostMethods, ssisHostSensitiveResponseMethods } from '../src/shared/ssis-host/methods'
import { SsisHostConnection } from '../src/main/ssis-host/connection'
import { SsisHostExecutionClient, type SsisHostExecutionTransport } from '../src/main/ssis-host/execution-client'
import { SsisDataViewerBufferStore, SsisExecutionService, registerSsisStudioExecutionIpc, type SsisExecutionServiceDeps } from '../src/main/ssis-studio/execution'
import { buildDataViewerId, ssisDataViewerAllowSchema, ssisDataViewerLimits, ssisExecutionLimits, type SsisDataViewerColumn, type SsisExecutionEvent, type SsisExecutionLogEntry } from '../src/shared/ssis-studio/execution'
import { sqlTypeLabel } from '../src/renderer/src/grid/measure'
import { selectAll } from '../src/renderer/src/grid/selection'
import { buildDataViewerMarks, computeViewerDisplayOrder, dataViewerDescriptor, dataViewerWidest, DataViewerSource, runDataViewerCopy } from '../src/renderer/src/ssis-studio/DataViewerGrid'
import {
  clearReopenedViewerTombstones,
  filterTombstonedLiveViewers,
  pruneStaleRunViewerTombstones,
  recordClosedViewerTombstones,
  viewerSampleNote,
  viewerStatusBadge
} from '../src/renderer/src/ssis-studio/DataViewerPanel'
import { canvasStatusLabels, runStatusChip } from '../src/renderer/src/ssis-studio/run-status-labels'
import { boundedLog, SsisExecutionEventReducer } from '../src/renderer/src/ssis-studio/services/execution-reducer'
import { initialSsisStudioSnapshot } from '../src/renderer/src/ssis-studio/services/types'
import { buildExecutionOutputGroups } from '../src/renderer/src/ssis-studio/ExecutionOutputLog'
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

const viewer = { runId: 'run', packageId: 'pkg', viewerId: 'viewer' }

function viewerSample(
  columns: SsisDataViewerColumn[],
  rows: (string | null)[][],
  options: Pick<SsisExecutionServiceDeps, 'writeExportFile' | 'chooseExportFile'>
) {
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
    chooseExportFile: async (_, format) => ({ path: 'sample', format: format ?? 'csv' }),
    ...options
  })
  service.recordExecutionEvent({
    ...viewer, type: 'viewerMeta', taskId: 'task', pathId: 'path', pathName: 'path', iterationIndex: 0,
    columns, optimizedOutCount: 0, columnsTruncated: false, paused: false
  })
  for (let i = 0; i < rows.length; i += 32) service.recordExecutionEvent({
    ...viewer, type: 'viewerBatch', seq: i / 32 + 1, iterationIndex: 0, bufferIndex: i / 32,
    rows: rows.slice(i, i + 32), totalRowsSeen: rows.length, rowsSampled: rows.length, truncatedCells: 0,
    rowsCapped: false, bytesCapped: false, paused: false, endOfRowset: i + 32 >= rows.length
  })
  return service
}

describe('Data Viewer sorting and output', () => {
  const id = { name: 'ID', dataType: 'DT_I8', lineageId: '1' }
  const text = { name: 'Text', dataType: 'DT_WSTR', lineageId: '2' }

  it('shows the SSIS types in the header and keeps numbers numeric, whichever runner sent them', () => {
    const sent: [Partial<SsisDataViewerColumn> & { dataType: string }, string, string][] = [
      [{ dataType: 'DT_I4' }, 'i4', 'decimal'],
      [{ dataType: 'DT_WSTR', length: 50 }, 'wstr(50)', 'nvarchar'],
      [{ dataType: 'DT_WSTR(50)', length: 50 }, 'wstr(50)', 'nvarchar'],
      [{ dataType: 'DT_STR(20, 1252)', length: 20 }, 'str(20)', 'nvarchar'],
      [{ dataType: 'DT_TEXT(1252)' }, 'text', 'nvarchar'],
      [{ dataType: 'DT_NUMERIC', precision: 18, scale: 2 }, 'numeric(18,2)', 'decimal'],
      [{ dataType: 'DT_NUMERIC(18, 2)' }, 'numeric(18,2)', 'decimal'],
      [{ dataType: 'DT_DECIMAL(4)' }, 'decimal(4)', 'decimal'],
      [{ dataType: 'DT_BOOL' }, 'bool', 'bit'],
      [{ dataType: 'DT_DBTIMESTAMP2(7)', scale: 7 }, 'dbtimestamp2', 'nvarchar']
    ]
    const descriptor = dataViewerDescriptor(sent.map(([column], i) => ({ name: `C${i}`, lineageId: String(i), ...column })), 0)
    expect(descriptor.columns.map(sqlTypeLabel)).toEqual(sent.map(([, label]) => label))
    expect(descriptor.columns.map(column => column.dataType)).toEqual(sent.map(([, , type]) => type))
    // The grid's first widths come from the types, as the first rows of a flow are often its shortest.
    expect(dataViewerWidest(descriptor.columns).map(text => text?.length)).toEqual([12, 30, 30, 20, undefined, 20, 20, undefined, undefined, undefined])
    const amount = { name: 'Amount', dataType: 'DT_NUMERIC(18, 2)', lineageId: '3' }
    expect(computeViewerDisplayOrder([amount], [['10.50'], ['9.75'], ['100.00']], new Map(), [{ column: 0, descending: false }])).toEqual([1, 0, 2])
  })

  it('orders signed and unsigned 64-bit boundaries exactly and exports the displayed order', async () => {
    const keys = [{ column: 0, descending: false }]
    const rows = [
      ['9007199254740993'], ['9007199254740992'], ['9223372036854775807'], ['9223372036854775806'],
      ['-9223372036854775807'], ['-9223372036854775808'], [null], ['X10'], ['X2']
    ]
    const rowOrder = computeViewerDisplayOrder([id], rows, new Map(), keys)
    expect(rowOrder).toEqual([6, 5, 4, 1, 0, 3, 2, 8, 7])
    const unsigned = [['18446744073709551614'], ['18446744073709551615'], ['0'], [null]]
    expect(computeViewerDisplayOrder([{ ...id, dataType: 'DT_UI8' }], unsigned, new Map(), [{ column: 0, descending: true }]))
      .toEqual([1, 0, 2, 3])
    let output = ''
    const service = viewerSample([id], rows, { writeExportFile: async (_, bytes) => { output += Buffer.from(bytes).toString() } })
    await service.exportDataViewer({ ...viewer, format: 'tsv', rowOrder })
    expect(output).toBe('\uFEFFID\r\nNULL\r\n-9223372036854775808\r\n-9223372036854775807\r\n9007199254740992\r\n9007199254740993\r\n9223372036854775806\r\n9223372036854775807\r\nX2\r\nX10\r\n')
  })

  it('reads each filtered numeric key once and keeps secondary ordering and stable ties', () => {
    let reads = 0
    const rows = [['2', 'A'], ['2', 'B'], ['+2', 'B'], ['1,000', 'A'], ['4', 'skip'], ['1', 'A']]
    for (const row of rows) {
      const value = row[0]
      Object.defineProperty(row, 0, { get() { reads++; return value } })
    }
    expect(computeViewerDisplayOrder([id, text], rows, new Map([[1, { values: ['A', 'B'] }]]),
      [{ column: 0, descending: false }, { column: 1, descending: true }])).toEqual([5, 1, 2, 0, 3])
    expect(reads).toBe(5)
  })

  it.each([false, true])('reads each secondary key once only for rows tied on earlier keys (sparse=%s)', sparse => {
    const rows = [
      ['2', null, '9007199254740992', '1'], ['1', '2', '0', '0'], ['2', null, '9007199254740993', '0'],
      ['2', '1', '0', '0'], ['0', '2', '0', '0']
    ]
    const reads = [0, 0, 0]
    for (const row of rows) for (let column = 1; column < 4; column++) {
      const value = row[column]
      Object.defineProperty(row, column, { get() { reads[column - 1]++; return value } })
    }
    if (sparse) rows.splice(2, 0, ...Array.from({ length: 6 }, () => ['skip', '0', '0', '0']))
    const order = computeViewerDisplayOrder([text, id, id, id], rows, new Map([[0, { values: ['0', '1', '2'] }]]),
      [0, 1, 2, 3].map(column => ({ column, descending: column === 2 })))
    expect(order).toEqual(sparse ? [10, 1, 8, 0, 9] : [4, 1, 2, 0, 3])
    expect(reads).toEqual([3, 2, 0])
  })

  it('skips unused keys and returns original row indexes after a sparse sort', () => {
    const rows = new Array<string[]>(50_000).fill(['0', 'skip'])
    let reads = 0
    for (const [i, value] of [[12, '9007199254740993'], [40002, '9007199254740992'], [49999, '9007199254740992']] as const) {
      rows[i] = [value, String(i)]
      Object.defineProperty(rows[i], 0, { get() { reads++; return value } })
    }
    const sort = (values: string[]) => computeViewerDisplayOrder([id, text], rows, new Map([[1, { values }]]),
      [{ column: 0, descending: false }])
    expect(sort(['absent'])).toEqual([])
    expect(sort(['40002'])).toEqual([40002])
    expect(reads).toBe(0)
    expect(sort(['12', '40002', '49999'])).toEqual([40002, 49999, 12])
    expect(reads).toBe(3)
  })

  it('reuses a small transposed page and keeps oversized and repeated rows projected', async () => {
    async function exportRows(columns: SsisDataViewerColumn[], rows: string[][], rowOrder: number[]) {
      const chunks: Buffer[] = []
      const service = viewerSample(columns, rows, { writeExportFile: async (_, chunk) => { chunks.push(Buffer.from(chunk)) } })
      const stored = service.viewerBuffers.getBuffer(viewer.runId, viewer.viewerId)!
      let headerReads = 0
      for (const row of stored.rows) {
        const value = row[0]
        Object.defineProperty(row, 0, { get() { headerReads++; return value } })
      }
      const result = await service.exportDataViewer({ ...viewer, format: 'tsv', transposed: true, headerColumn: 0, rowOrder })
      const bytes = Buffer.concat(chunks)
      expect(result?.bytes).toBe(bytes.byteLength)
      return { headerReads, output: bytes.toString() }
    }
    const wide = Array.from({ length: 512 }, (_, i) => ({ ...text, name: 'C' + i }))
    const small = [wide.map(c => c.name + 'a'), wide.map(c => c.name + 'b')]
    const result = await exportRows(wide, small, [1, 0])
    expect(result.headerReads).toBe(2)
    expect(result.output).toBe('\uFEFFColumn\tC0b\tC0a\r\n' + wide.map(c => c.name + '\t' + c.name + 'b\t' + c.name + 'a\r\n').join(''))
    const repeated = await exportRows([text], [['a']], [0, 0])
    expect(repeated.headerReads).toBe(4)
    expect(repeated.output).toBe('\uFEFFColumn\ta\ta_2\r\nText\ta\ta\r\n')
    const large = await exportRows(wide, [wide.map(() => 'x'.repeat(4000))], [0])
    expect(large.headerReads).toBe(2)
    expect(large.output.endsWith('C511\t' + 'x'.repeat(4000) + '\r\n')).toBe(true)
  })

  it('reuses a single column array when transposing a filtered slice of a large buffer', async () => {
    const columns = Array.from({ length: 512 }, (_, i) => ({ ...text, name: 'C' + i }))
    const rows = Array.from({ length: 1_000 }, () => columns.map(() => 'x'))
    rows[853] = columns.map(column => column.name + '📎')
    let output = ''
    const service = viewerSample(columns, rows, { writeExportFile: async (_, bytes) => { output += Buffer.from(bytes).toString() } })
    const arrays = new Set<ReturnType<textWriter.PageAt>['columns']>()
    const original = textWriter.exportText
    const spy = vi.spyOn(textWriter, 'exportText').mockImplementation(({ pageAt, ...request }, afterPage) =>
      original({ ...request, pageAt(...args) {
        const page = pageAt(...args)
        arrays.add(page.columns)
        return page
      } }, afterPage))
    try {
      await service.exportDataViewer({ ...viewer, format: 'tsv', transposed: true, headerColumn: 511, rowOrder: [853] })
      expect(output).toBe('\uFEFFColumn\tC511📎\r\n' + columns.map(c => c.name + '\t' + c.name + '📎\r\n').join(''))
      expect(arrays.size).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('reads each cell once for a multi-page transposed export with default headers', async () => {
    const columns = Array.from({ length: 32 }, (_, i) => ({ ...text, name: 'C' + i }))
    const rows = Array.from({ length: 1_024 }, () => columns.map(() => '1'))
    const service = viewerSample(columns, rows, { writeExportFile: async () => {} })
    const stored = service.viewerBuffers.getBuffer(viewer.runId, viewer.viewerId)!
    let reads = 0
    for (const row of stored.rows) {
      for (let i = 0; i < columns.length; i++) Object.defineProperty(row, i, { get() { reads++; return '1' } })
    }
    const result = await service.exportDataViewer({ ...viewer, format: 'tsv', transposed: true })
    expect(result?.rows).toBe(rows.length)
    expect(reads).toBe(rows.length * columns.length)
  })

  it('reuses one transposed clipboard row without scanning the whole schema for each field', async () => {
    let columnReads = 0
    const fields = Array.from({ length: 512 }, (_, i) => ({ ...text, name: 'C' + i }))
    const columns = new Proxy(fields, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) columnReads++
        return Reflect.get(target, key, receiver)
      }
    })
    const row = fields.map((_, i) => i === 509 ? null : 'value' + i)
    const source = new DataViewerSource(columns, [row])
    const cells = vi.spyOn(source, 'cellAt')
    const anchor = { row: 0, column: 508 }, focus = { row: 0, column: 511 }
    let copy = ''
    await runDataViewerCopy({
      source, selection: { entry: 'sample', active: anchor, blocks: [{ kind: 'cells', anchor, focus }] },
      transposed: true, headerColumn: 510, headers: true, format: 'tsv',
      multiline: 'flatten', platform: 'win32', beginCopy: () => ({ generation: 1, writes: 0 }), latestCopy: () => true,
      writeClipboardText: async input => { copy = input; return { ok: true } }, setCopyNotice: () => {}
    })
    expect(copy).toBe('Column\tvalue510\r\nC508\tvalue508\r\nC509\tNULL\r\nC510\tvalue510\r\nC511\tvalue511')
    expect(cells.mock.calls.map(([, column]) => column).sort()).toEqual([508, 509, 510, 511])
    expect(columnReads).toBeLessThanOrEqual(fields.length * 2)
  })

  it.each([undefined, 1])('projects transposed pages across row 512 for copy and export with header %s', async headerColumn => {
    const columns = [id, text, { ...text, name: 'More', lineageId: '3' }]
    const rows = Array.from({ length: 519 }, (_, i) => [String(i), 'key' + i, i === 512 ? null : '📎' + i])
    const rowOrder = rows.map((_, i) => rows.length - i - 1)
    const expected = [
      ['Column', ...rowOrder.map((i, n) => headerColumn === undefined ? 'Row ' + (n + 1) : rows[i][headerColumn])],
      ...columns.map((col, c) => [col.name, ...rowOrder.map(i => rows[i][c] ?? 'NULL')])
    ].map(line => line.join('\t')).join('\r\n')
    const source = new DataViewerSource(columns, rows, rowOrder)
    const reads = vi.spyOn(source, 'cellAt')
    let copy = ''
    await runDataViewerCopy({
      source, selection: selectAll('sample'), transposed: true, headerColumn, headers: true, format: 'tsv',
      multiline: 'flatten', platform: 'win32', beginCopy: () => ({ generation: 1, writes: 0 }), latestCopy: () => true,
      writeClipboardText: async input => { copy = input; return { ok: true } }, setCopyNotice: () => {}
    })
    expect(copy).toBe(expected)
    const maxReads = rows.length * (columns.length + (headerColumn === undefined ? 0 : 1))
    expect(reads.mock.calls.length).toBeLessThanOrEqual(maxReads)

    let output = '', exportReads = 0
    const service = viewerSample(columns, rows, { writeExportFile: async (_, bytes) => { output += Buffer.from(bytes).toString() } })
    const stored = service.viewerBuffers.getBuffer(viewer.runId, viewer.viewerId)!
    for (const row of stored.rows) {
      const value = row[0]
      Object.defineProperty(row, 0, { get() { exportReads++; return value } })
    }
    await service.exportDataViewer({ ...viewer, rowOrder, format: 'tsv', transposed: true, headerColumn })
    expect(output).toBe('\uFEFF' + expected + '\r\n')
    expect(exportReads).toBe(rows.length)
  })

  it('streams expanded JSON in order and clears borrowed bytes after a slow or failed write', async () => {
    const columns = Array.from({ length: 32 }, (_, i) => ({ ...text, name: String(i).padEnd(128, 'x') }))
    const rows = Array.from({ length: 600 }, () => columns.map(() => null))
    const record = JSON.stringify(Object.fromEntries(columns.map(c => [c.name, null])))
    const expected = '[\n' + rows.map(() => record).join(',\n') + '\n]\n'
    const chunks: Uint8Array[] = []
    const captured: Buffer[] = []
    let waiting = false
    const service = viewerSample(columns, rows, {
      writeExportFile: async (_, bytes) => {
        expect(waiting).toBe(false)
        waiting = true
        expect(bytes.length).toBeLessThanOrEqual(1024 * 1024)
        chunks.push(bytes)
        await new Promise<void>(resolve => setImmediate(resolve))
        captured.push(Buffer.from(bytes))
        waiting = false
      }
    })
    const result = await service.exportDataViewer({ ...viewer, format: 'json' })
    expect(result?.bytes).toBe(Buffer.byteLength(expected))
    expect(chunks).toHaveLength(3)
    expect(Buffer.concat(captured).toString()).toBe(expected)
    expect(chunks.every(c => !c.some(Boolean))).toBe(true)
    let failed: Uint8Array | undefined
    const broken = viewerSample(columns, rows, { writeExportFile: async (_, bytes) => { failed = bytes; throw new Error('write failed') } })
    await expect(broken.exportDataViewer({ ...viewer, format: 'json' })).rejects.toThrow('write failed')
    expect(failed?.some(Boolean)).toBe(false)
  })

  it('commits all chunks atomically and cleans up on cancellation or failure partway through', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'varia-viewer-'))
    try {
      const path = join(dir, 'sample.tsv')
      await writeFile(path, 'original')
      const rows = Array.from({ length: 513 }, (_, i) => [('data' + i).padEnd(2300, 'a')])
      let cancelled = true
      const service = viewerSample([text], rows, { chooseExportFile: async () => cancelled ? null : { path, format: 'tsv' } })
      await expect(service.exportDataViewer(viewer)).resolves.toBeNull()
      expect(await readdir(dir)).toEqual(['sample.tsv'])
      cancelled = false
      const last = service.viewerBuffers.getBuffer(viewer.runId, viewer.viewerId)!.rows[512]
      Object.defineProperty(last, 0, { configurable: true, get() { throw new Error('second page') } })
      await expect(service.exportDataViewer(viewer)).rejects.toThrow('second page')
      expect(await readFile(path, 'utf8')).toBe('original')
      expect(await readdir(dir)).toEqual(['sample.tsv'])
      Object.defineProperty(last, 0, { value: rows[512][0] })
      await service.exportDataViewer(viewer)
      expect(await readFile(path, 'utf8')).toBe('\uFEFFText\r\n' + rows.flat().join('\r\n') + '\r\n')
      expect(await readdir(dir)).toEqual(['sample.tsv'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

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
      dataType: i === 1 ? 'DT_NUMERIC' : i === 3 ? 'DT_NUMERIC(18, 2)' : 'DT_WSTR'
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
        Array.from({ length: 80 }, (_, i) => (i === 0 ? 'RowB' : i === 1 ? '99.25' : i === 2 ? null : i === 3 ? '10.50' : `B_${i}`))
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
    expect(parsedJson[0]!.Col_3).toBe(10.5)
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
    const capturedBatches: SsisExecutionEvent[] = [], omitted: SsisExecutionEvent[] = []
    let omittedOnReplace = 0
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
        // The row it replaces is counted at once, not only as the run ends.
        omittedOnReplace = omitted.length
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
      onEvent: ev => {
        if (ev.type === 'viewerBatch') capturedBatches.push(ev)
        if (ev.type === 'viewerOmitted') omitted.push(ev)
      }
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
    // Both wide rows are reported as left out: the superseded one and the one with a hole.
    expect(omitted.map(ev => ev.type === 'viewerOmitted' && ev.omittedRows)).toEqual([1, 2])
    expect(omittedOnReplace).toBe(1)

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

  it('reports the rows of rejected and dropped batches instead of losing them silently', async () => {
    const limit = ssisDataViewerLimits.maxBatchRows
    const counters = { totalRowsSeen: 0, rowsSampled: 0, truncatedCells: 0, rowsCapped: false, bytesCapped: false, paused: false, endOfRowset: false }
    const narrow = (from: number, count: number) => Array.from({ length: count }, (_, i) => [String(from + i)])
    const events: SsisExecutionEvent[] = []
    const client = new SsisHostExecutionClient({
      host: {
        supported: true,
        probe: async () => ({ supported: true, arch: 'x64', runtime: '.NET', dpapiAvailable: true, staReady: true, bands: [{ band: '17.0', sqlVersion: '2025', installed: true }] }),
        stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
        runExecution: async ({ runId }, options) => {
          const batch = (seq: number, rows: string[][]) => options?.onEvent?.({ ...counters, type: 'execution.viewerBatch', runId, viewerId: 'dv', seq, iterationIndex: 1, bufferIndex: seq, rows }, 1)
          options?.onEvent?.({ type: 'execution.viewerMeta', runId, viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1', iterationIndex: 1, columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }], optimizedOutCount: 0, columnsTruncated: false, paused: false }, 1)
          batch(1, narrow(1, limit))
          batch(2, narrow(1, limit + 1))
          // The host dropped 7 more on its side, which only its final count shows.
          options?.onEvent?.({ type: 'execution.viewerStatus', runId, viewerId: 'dv', state: 'completed', iterationIndex: 1, totalRowsSeen: 2 * limit + 8, rowsSampled: 2 * limit + 8 }, 1)
          return { ok: true, status: 'succeeded', elapsedMs: 5, ssisHostPid: 1234, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'OK' }
        },
        resumeExecution: async () => ({ runId: 'r', resumed: false, found: false }),
        stopExecution: async () => ({ runId: 'r', stopped: true, found: true }),
        controlDataViewer: async () => ({ runId: 'r', viewerId: 'dv', action: 'detach', applied: true, found: true, state: 'detached' }),
        cancel: () => {},
        stop: async () => {}
      },
      onEvent: ev => events.push(ev)
    })
    await client.start({ trusted: true, packageId: 'pkg', packageName: 'Narrow.dtsx', scope: 'package', targetBand: '17.0', packageXml: '<DTS:Executable />', dataViewers: [{ viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1' }] })
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe('completed'))
    expect(events.flatMap(ev => ev.type === 'viewerOmitted' ? [ev.omittedRows] : [])).toEqual([limit + 1, limit + 8])

    const studio = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    for (const ev of events) studio.applyExecutionEvent(ev)
    const viewer = () => studio.getSnapshot().liveViewersByPackage['pkg']!['dv']!
    const live = viewer()
    expect(live).toMatchObject({ omittedRows: limit + 8, state: 'completed' })
    expect(live.rows).toHaveLength(limit)
    // Batches that fit, and further rounds of a loop, keep the count of the rows left out before them.
    const meta = events.find(ev => ev.type === 'viewerMeta')!, batch = events.find(ev => ev.type === 'viewerBatch')!
    for (const ev of [batch, { ...meta, iterationIndex: 2 }, { ...batch, iterationIndex: 2 }] as SsisExecutionEvent[]) {
      studio.applyExecutionEvent(ev)
      expect(viewer().omittedRows, ev.type).toBe(limit + 8)
    }
    studio.dispose()

    expect(viewerSampleNote(live)).toBe('4,104 rows could not be shown and are missing here and from exports.')
    // The rows left out are among the first ones, so the note counts them as read.
    const capped = { ...live, rows: live.rows.slice(0, 10), omittedRows: 0, rowsCapped: true, totalRowsSeen: 60_000 }
    expect(viewerSampleNote(capped)).toBe('Showing the first 10 of 60,000 rows.')
    expect(viewerSampleNote({ ...capped, omittedRows: 5 })).toMatch(/Showing the first 15 of 60,000 rows\.$/)
    expect(viewerSampleNote({ ...capped, bytesCapped: true })).toBe('Showing the first 10 of 60,000 rows, all that fit in the 32 MiB viewer limit.')
    expect(viewerSampleNote({ ...capped, totalRowsSeen: 10 })).toBeUndefined()
    expect(viewerSampleNote({ ...capped, totalRowsSeen: 10, state: 'streaming' })).toBe('Showing the first 10 rows.')
  })

  it('counts a wide row once when its last part is malformed', async () => {
    const events: SsisExecutionEvent[] = [], omitted = () => events.flatMap(ev => ev.type === 'viewerOmitted' ? [ev.omittedRows] : []), seen: number[][] = []
    const client = new SsisHostExecutionClient({
      host: {
        supported: true,
        probe: async () => ({ supported: true, arch: 'x64', runtime: '.NET', dpapiAvailable: true, staReady: true, bands: [{ band: '17.0', sqlVersion: '2025', installed: true }] }),
        stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
        runExecution: async ({ runId }, options) => {
          const batch = (seq: number, sampled: number, more: object) => {
            options?.onEvent?.({ type: 'execution.viewerBatch', runId, viewerId: 'dv', seq, iterationIndex: 1, bufferIndex: 1, totalRowsSeen: sampled, rowsSampled: sampled, truncatedCells: 0, rowsCapped: false, bytesCapped: false, paused: false, endOfRowset: false, rows: [], ...more }, 1)
            seen.push(omitted())
          }
          options?.onEvent?.({ type: 'execution.viewerMeta', runId, viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1', iterationIndex: 1, columns: ['A', 'B'].map(name => ({ name, lineageId: name, dataType: 'DT_WSTR' })), optimizedOutCount: 0, columnsTruncated: false, paused: false }, 1)
          batch(1, 1, { wideRow: { rowIndex: 0, colOffset: 0, totalCols: 2, cells: ['a'], done: false } })
          batch(2, 1, { wideRow: { rowIndex: 0, colOffset: 1, totalCols: 2, cells: [5], done: true } })
          batch(3, 2, { rows: [['c', 'd']] })
          options?.onEvent?.({ type: 'execution.viewerStatus', runId, viewerId: 'dv', state: 'completed', iterationIndex: 1, totalRowsSeen: 2, rowsSampled: 2 }, 1)
          return { ok: true, status: 'succeeded', elapsedMs: 5, ssisHostPid: 1234, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'OK' }
        },
        resumeExecution: async () => ({ runId: 'r', resumed: false, found: false }),
        stopExecution: async () => ({ runId: 'r', stopped: true, found: true }),
        controlDataViewer: async () => ({ runId: 'r', viewerId: 'dv', action: 'detach', applied: true, found: true, state: 'detached' }),
        cancel: () => {},
        stop: async () => {}
      },
      onEvent: ev => events.push(ev)
    })
    await client.start({ trusted: true, packageId: 'pkg', packageName: 'Wide.dtsx', scope: 'package', targetBand: '17.0', packageXml: '<DTS:Executable />', dataViewers: [{ viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1' }] })
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe('completed'))
    expect(seen).toEqual([[], [1], [1]])
    expect(omitted()).toEqual([1])
    expect(events.flatMap(ev => ev.type === 'viewerBatch' ? ev.rows : [])).toEqual([['c', 'd']])
  })

  it.each(['succeeded', 'cancelled', 'failed', 'lost'] as const)('reports the rows the host dropped as their path ends in a run that is %s', async outcome => {
    const events: SsisExecutionEvent[] = []
    let omittedWhileRunning: number[] = []
    const counters = { truncatedCells: 0, rowsCapped: false, bytesCapped: false, paused: false, endOfRowset: false }
    const client = new SsisHostExecutionClient({
      host: {
        supported: true,
        probe: async () => ({ supported: true, arch: 'x64', runtime: '.NET', dpapiAvailable: true, staReady: true, bands: [{ band: '17.0', sqlVersion: '2025', installed: true }] }),
        stageSnapshot: async () => ({ stageId: 'unused', generation: 1, bytes: 0, sha256: '00' }),
        runExecution: async ({ runId }, options) => {
          const meta = (iterationIndex: number) => options?.onEvent?.({ type: 'execution.viewerMeta', runId, viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1', iterationIndex, columns: [{ name: 'Id', lineageId: '1', dataType: 'i4' }], optimizedOutCount: 0, columnsTruncated: false, paused: false }, 1)
          const batch = (seq: number, sampled: number, rows: number) => options?.onEvent?.({ ...counters, type: 'execution.viewerBatch', runId, viewerId: 'dv', seq, iterationIndex: 1, bufferIndex: seq, totalRowsSeen: sampled, rowsSampled: sampled, rows: Array.from({ length: rows }, () => ['1']) }, 1)
          meta(1)
          batch(1, 10, 10)
          batch(3, 25, 5)
          if (outcome === 'lost') throw new Error('The host ended.')
          // A failure in a loop starts a viewer afresh for the next iteration, counting from 0 again.
          meta(1)
          batch(1, 4, 4)
          options?.onEvent?.({ type: 'execution.viewerStatus', runId, viewerId: 'dv', state: outcome === 'succeeded' ? 'completed' : 'released', iterationIndex: 1, totalRowsSeen: 11, rowsSampled: 11 }, 1)
          omittedWhileRunning = events.flatMap(ev => ev.type === 'viewerOmitted' ? [ev.omittedRows] : [])
          return { ok: outcome === 'succeeded', status: outcome, elapsedMs: 5, ssisHostPid: 1234, errorCount: 0, warningCount: 0, droppedEvents: 0, skippedExecutableIds: [], message: 'Ended.' }
        },
        resumeExecution: async () => ({ runId: 'r', resumed: false, found: false }),
        stopExecution: async () => ({ runId: 'r', stopped: true, found: true }),
        cancel: () => {},
        stop: async () => {}
      },
      onEvent: ev => events.push(ev)
    })
    await client.start({ trusted: true, packageId: 'pkg', packageName: 'Drop.dtsx', scope: 'package', targetBand: '17.0', packageXml: '<DTS:Executable />', dataViewers: [{ viewerId: 'dv', taskId: 'DFT', pathId: 'P1', pathName: 'P1' }] })
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe('completed'))
    // 10 of the first 25, and 7 of the next 11 where there was a second session.
    expect(events.flatMap(ev => ev.type === 'viewerOmitted' ? [ev.omittedRows] : [])).toEqual([outcome === 'lost' ? 10 : 17])
    // Said as the path ends: the rest of the run can go on for long after that.
    expect(omittedWhileRunning).toEqual(outcome === 'lost' ? [] : [17])
    const studio = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    for (const ev of events) studio.applyExecutionEvent(ev)
    const live = studio.getSnapshot().liveViewersByPackage['pkg']!['dv']!
    studio.dispose()
    if (outcome === 'cancelled' || outcome === 'failed') expect(viewerStatusBadge(live.state, live.paused, outcome)).toEqual(runStatusChip(outcome))
    expect(viewerSampleNote(live)).toContain('could not be shown')
  })

  it('keeps errors and warnings in a full log before the lines of a long loop', () => {
    const entry = (level: 'info' | 'error' | 'warning', sequence: number, source = 'Loop') => ({ level, source, message: String(sequence), timestampMs: sequence }) as unknown as SsisExecutionLogEntry
    const messages = (entries: readonly SsisExecutionLogEntry[]) => entries.map(item => Number(item.message))
    const log = [entry('error', 0), entry('warning', 1), ...Array.from({ length: 200 }, (_, i) => entry('info', i + 2))]
    expect(boundedLog(log, 202)).toBe(log)
    const kept = messages(boundedLog(log, 100))
    expect(kept).toHaveLength(100)
    expect(kept.slice(0, 3)).toEqual([0, 1, 104])
    expect(kept.at(-1)).toBe(201)
    // Only problems left to drop: the oldest go but for the very first, and the newest lines stay whatever they are.
    const failing = [...Array.from({ length: 200 }, (_, i) => entry('error', i)), entry('info', 200)]
    expect(messages(boundedLog(failing, 100))).toEqual([0, ...Array.from({ length: 99 }, (_, i) => i + 102)])
    // The newest quarter stays while errors fill the rest, so the output goes on.
    const full = Array.from({ length: ssisExecutionLimits.maxLogEntries }, (_, i) => entry('error', i)), quarter = ssisExecutionLimits.maxLogEntries / 4
    const lines = Array.from({ length: quarter + 100 }, (_, i) => entry('info', i, 'Copy Rows'))
    expect(boundedLog([...full, ...lines]).slice(-quarter)).toEqual(lines.slice(-quarter))
    // The one line of a container that is still running stays, whatever the tasks in it write.
    for (const level of ['info', 'error'] as const) {
      const started = [entry('info', 0, 'Package'), entry('info', 1, 'Outer Loop'), ...Array.from({ length: 200 }, (_, i) => entry(level, i + 2))]
      const shown = messages(boundedLog(started, 100))
      expect(shown).toHaveLength(100)
      expect(shown.slice(0, 4)).toEqual([0, 1, 2, 105])
    }
  })

  it('lists the package, its containers and their tasks in the order they started, also once a trimmed run is stopped', () => {
    let seq = 0
    const line = (source: string, message: string): SsisExecutionLogEntry => ({ seq: ++seq, timestamp: '2026-12-06T03:00:01.000Z', level: 'info', source, message })
    const order = (entries: readonly SsisExecutionLogEntry[]) => buildExecutionOutputGroups({ entries, filter: 'all', search: '', status: 'cancelled', packageName: 'LongLoop' }).groups.map(group => group.label)
    const names = ['LongLoop', 'Outer Loop', 'Prep', 'Init', 'Score']
    let log: readonly SsisExecutionLogEntry[] = names.map(name => line(name, `Started '${name}'.`))
    // An odd number of lines a round, so that either task may have the last word when the log is cut.
    for (let round = 0; round < 60; round++) {
      log = boundedLog([...log, ...Array.from({ length: 7 }, (_, i) => line(names[3 + (round + i) % 2]!, 'Finished'))], 40)
      expect(order(log)).toEqual(names)
    }
    log = boundedLog([...log, ...[...names].reverse().map(name => line(name, `Finished '${name}' (canceled).`))], 40)
    expect(log).toHaveLength(40)
    expect(order(log)).toEqual(names)
  })

  it('keeps the first error and the running containers of a run whose log is full, and counts what it left out', () => {
    const studio = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    const run = { runId: 'r', packageId: 'pkg' }, limit = ssisExecutionLimits.maxLogEntries
    const log = (from: number, count: number, level: 'info' | 'error', source: string) => studio.applyExecutionEvent({ type: 'log', ...run, entries: Array.from({ length: count }, (_, i) => ({ seq: from + i, timestamp: '2026-12-06T03:00:01.000Z', level, source, message: `${source} ${from + i}` })) })
    studio.applyExecutionEvent({ type: 'started', ...run, packageName: 'LongLoop.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
    log(1, 1, 'info', 'Outer Loop')
    log(2, 1, 'error', 'Task')
    for (let sent = 0; sent < limit * 2; sent += 500) log(3 + sent, 500, 'info', 'Task')
    const state = studio.getSnapshot().executionsByPackage['pkg']!
    studio.clearExecutionOutput('pkg')
    const cleared = studio.getSnapshot().executionsByPackage['pkg']!
    studio.dispose()
    expect(cleared).toMatchObject({ logs: [], trimmedCount: 0, errorCount: 0 })
    expect(state.logs).toHaveLength(limit)
    expect(state.logs.slice(0, 2).map(entry => entry.message)).toEqual(['Outer Loop 1', 'Task 2'])
    expect(state.logs.at(-1)!.message).toBe(`Task ${limit * 2 + 2}`)
    expect(state.trimmedCount).toBe(limit + 2)
    expect(state.errorCount).toBe(1)
  })

  it('shows a viewer the run let go of as ended even when its last batch arrives after that', () => {
    const studio = new SsisStudioService({ ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: () => () => {} } as never } as never)
    const batch = (seq: number) => studio.applyExecutionEvent({ ...viewer, type: 'viewerBatch', seq, iterationIndex: 1, bufferIndex: seq, rows: [[String(seq)]], totalRowsSeen: seq, rowsSampled: seq, truncatedCells: 0, rowsCapped: false, bytesCapped: false, paused: false, endOfRowset: false })
    studio.applyExecutionEvent({ ...viewer, type: 'viewerMeta', taskId: 'task', pathId: 'path', pathName: 'path', iterationIndex: 1, columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }], optimizedOutCount: 0, columnsTruncated: false, paused: false })
    batch(1)
    studio.applyExecutionEvent({ ...viewer, type: 'viewerStatus', state: 'released', iterationIndex: 1, totalRowsSeen: 1, rowsSampled: 1 })
    batch(2)
    const live = studio.getSnapshot().liveViewersByPackage[viewer.packageId]![viewer.viewerId]!
    studio.dispose()
    expect(live.rows).toEqual([['1'], ['2']])
    expect(live.state).toBe('released')
  })

  it('names a viewer\'s state as the Run Bar names the run once the run is over', () => {
    expect(viewerStatusBadge('completed', false).label).toBe('Finished')
    expect(viewerStatusBadge('completed', false, 'succeeded')).toEqual(runStatusChip('succeeded'))
    expect(viewerStatusBadge('streaming', false, 'cancelled').label).toBe('Canceled')
    expect(viewerStatusBadge('detached', false, 'succeeded').label).toBe('Detached')
    // A failure or Stop lets go of the viewer; only the user detaches one.
    expect(viewerStatusBadge('released', false).label).toBe('Ended')
    expect(viewerStatusBadge('released', false, 'failed')).toEqual(runStatusChip('failed'))
    expect(viewerStatusBadge('released', false, 'cancelled').label).toBe('Canceled')
    expect(canvasStatusLabels.cancelled).toBe(runStatusChip('cancelled').label)
    expect(canvasStatusLabels.failed).toBe(runStatusChip('failed').label)
  })

  it('has both engines start a new batch at the row limit main accepts', () => {
    for (const file of ['backend/Varia.Ssis.Engine/DataFlow/DataViewerChannelTap.cs', 'backend/Varia.SsisHost/Execution/DataViewerSession.cs']) {
      const declared = /const int MaxBatchRows = ([\d_]+);/.exec(readFileSync(file, 'utf8'))?.[1]
      expect(Number(declared?.replaceAll('_', '')), file).toBe(ssisDataViewerLimits.maxBatchRows)
    }
  })

  it('keeps log, nodeStatus, and completed events flowing after a package-wide viewer scrub while dropping viewer batches', () => {
    const trackLocalLongRun = vi.fn()
    const releaseLocalLongRun = vi.fn()
    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun,
      releaseLocalLongRun
    })
    let snap = initialSsisStudioSnapshot('linux')

    snap = reducer.reduceExecutionEventBatch(snap, [{
      type: 'started',
      runId: 'run-loop',
      packageId: 'pkg-loop',
      packageName: 'LongLoop.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 42,
      skippedExecutableIds: []
    }])
    expect(snap.executionsByPackage['pkg-loop']?.status).toBe('running')

    // Package-wide viewer scrub (no viewerId) must only tombstone viewer events, never the run itself.
    reducer.rememberViewerTombstone('run-loop', undefined, 'pkg-loop')
    expect(reducer.tombstonedViewerRunPackages.has('run-loop\0pkg-loop')).toBe(true)
    expect(reducer.tombstonedRunPackages.has('run-loop\0pkg-loop')).toBe(false)
    expect(reducer.isViewerTombstoned('run-loop', 'dv-any', 'pkg-loop')).toBe(true)

    snap = reducer.reduceExecutionEventBatch(snap, [
      {
        type: 'viewerMeta',
        runId: 'run-loop',
        packageId: 'pkg-loop',
        viewerId: 'dv-1',
        taskId: 'dft-1',
        pathId: 'path-1',
        pathName: 'Main Path',
        iterationIndex: 1,
        columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
        optimizedOutCount: 0,
        columnsTruncated: false,
        paused: false
      },
      {
        type: 'viewerBatch',
        runId: 'run-loop',
        packageId: 'pkg-loop',
        viewerId: 'dv-1',
        seq: 1,
        iterationIndex: 1,
        bufferIndex: 1,
        rows: [['100']],
        totalRowsSeen: 1,
        rowsSampled: 1,
        truncatedCells: 0,
        rowsCapped: false,
        bytesCapped: false,
        paused: false,
        endOfRowset: false
      },
      {
        type: 'nodeStatus',
        runId: 'run-loop',
        packageId: 'pkg-loop',
        updates: [{ executableId: 'task-1', name: 'Loop Body', status: 'running' }]
      },
      {
        type: 'log',
        runId: 'run-loop',
        packageId: 'pkg-loop',
        entries: [{ seq: 1, timestamp: '2026-12-06T03:00:01.000Z', level: 'info', source: 'Loop Body', message: 'Iteration 5' }]
      }
    ])

    expect(snap.liveViewersByPackage['pkg-loop']).toBeUndefined()
    expect(snap.executionsByPackage['pkg-loop']?.nodeStatuses['task-1']).toBe('running')
    expect(snap.executionsByPackage['pkg-loop']?.logs.map(e => e.message)).toEqual(['Iteration 5'])
    // The Timeline reads the same events, so it goes on with the run and ends with it.
    expect(snap.perfByPackage['pkg-loop']).toMatchObject({ runId: 'run-loop', status: 'running' })
    expect(snap.perfByPackage['pkg-loop']?.spans.map(span => [span.nodeId, span.status])).toEqual([['task-1', 'running']])

    snap = reducer.reduceExecutionEventBatch(snap, [{
      type: 'completed',
      runId: 'run-loop',
      packageId: 'pkg-loop',
      status: 'cancelled',
      elapsedMs: 1530,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Canceled by user'
    }])

    expect(snap.executionsByPackage['pkg-loop']?.status).toBe('cancelled')
    expect(snap.executionsByPackage['pkg-loop']?.nodeStatuses['task-1']).toBe('cancelled')
    expect(snap.executionsByPackage['pkg-loop']?.elapsedMs).toBe(1530)
    expect(snap.perfByPackage['pkg-loop']).toMatchObject({ runId: 'run-loop', status: 'cancelled' })
    expect(snap.perfByPackage['pkg-loop']?.spans.map(span => span.status)).not.toContain('running')
    expect(reducer.livePerfRunsByPackage.has('pkg-loop')).toBe(false)
    expect(releaseLocalLongRun).toHaveBeenCalledWith('run-loop')
  })

  it('keeps reporting status and cancellation across package tab close/reopen and Data Viewers off/on toggles', async () => {
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const stopExecution = vi.fn(async ({ runId }: { runId: string }) => ({ ok: true as const, value: { runId, stopped: true, found: true } }))
    const scrubSpy = vi.fn(async () => ({ ok: true as const, value: { scrubbed: 1 } }))
    const controlSpy = vi.fn(async (input: { runId: string; viewerId: string; action: string }) => ({
      ok: true as const,
      value: { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: true, found: true, state: 'detached' }
    }))
    const startExecution = vi.fn(async () => ({
      ok: true as const,
      value: { supported: true as const, runId: 'run-1', packageName: 'LongLoop.dtsx', scope: 'package' as const, targetBand: '16.0' }
    }))
    const workspace = {
      kind: 'solution' as const,
      solutionId: 'sol-1',
      name: 'ContosoEtl',
      trusted: true,
      projects: [{
        id: 'proj-1',
        name: 'SalesEtl',
        state: 'loaded' as const,
        trusted: true,
        packages: [{ id: 'pkg-1', name: 'LongLoop.dtsx', relativePath: 'LongLoop.dtsx', protectionLevel: 'DontSaveSensitive' }],
        connectionManagers: []
      }]
    }
    const studio = new SsisStudioService({
      platform: 'linux',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        getWorkspace: async () => ({ ok: true, value: workspace }),
        listRecent: async () => ({ ok: true, value: [] }),
        listVault: async () => ({ ok: true, value: { available: true, entries: [] } }),
        startExecution,
        stopExecution,
        controlDataViewer: controlSpy,
        scrubDataViewers: scrubSpy,
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => {
          execListener = cb
          return () => { execListener = undefined }
        }
      } as never
    })
    await vi.waitFor(() => expect(studio.getSnapshot().workspace.kind).toBe('solution'))

    const longRunDispose = vi.fn()
    const longRunsSub = studio.useLongRuns({ begin: () => ({ dispose: longRunDispose }) })

    studio.openPackage({ id: 'pkg-1', name: 'LongLoop.dtsx', projectId: 'proj-1' })
    await studio.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'LongLoop.dtsx')
    execListener?.({
      type: 'started',
      runId: 'run-1',
      packageId: 'pkg-1',
      packageName: 'LongLoop.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 101,
      skippedExecutableIds: []
    })
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Path 1',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    execListener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [['1']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-1']?.rows).toHaveLength(1)

    // 1. Toggle Data Viewers OFF during run: detaches/scrubs viewers, drops late batches, keeps run telemetry flowing.
    studio.detachActiveDataViewers('pkg-1')
    studio.scrubDataViewers('pkg-1')
    execListener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 2,
      iterationIndex: 1,
      bufferIndex: 2,
      rows: [['late-dv1']],
      totalRowsSeen: 2,
      rowsSampled: 2,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-2',
      taskId: 'dft-2',
      pathId: 'path-2',
      pathName: 'Path 2',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    // 2. Toggle Data Viewers BACK ON during the same active run: detached dv-1 stays dropped, future dv-2 streams in.
    studio.clearViewerPackageTombstone('pkg-1')
    execListener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 3,
      iterationIndex: 1,
      bufferIndex: 3,
      rows: [['still-dropped-dv1']],
      totalRowsSeen: 3,
      rowsSampled: 3,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-2',
      taskId: 'dft-2',
      pathId: 'path-2',
      pathName: 'Path 2',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    execListener?.({
      type: 'viewerBatch',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-2',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [['live-dv2']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-1']).toBeUndefined()
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-2']?.rows).toEqual([['live-dv2']])

    // 3. Close package tab while running, emit log & nodeStatus while closed, reopen tab, then Stop -> Canceled.
    studio.closePackage('pkg-1')
    expect(studio.getSnapshot().openPackages).toHaveLength(0)
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    execListener?.({
      type: 'log',
      runId: 'run-1',
      packageId: 'pkg-1',
      entries: [{ seq: 10, timestamp: '2026-12-06T03:00:05.000Z', level: 'info', source: 'Loop', message: 'Still ticking while closed' }]
    })
    execListener?.({
      type: 'nodeStatus',
      runId: 'run-1',
      packageId: 'pkg-1',
      updates: [{ executableId: 'loop-1', name: 'Loop', status: 'running' }]
    })
    studio.flushPendingExecutionEvents()
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.logs.map(e => e.message)).toContain('Still ticking while closed')
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.nodeStatuses['loop-1']).toBe('running')

    studio.openPackage({ id: 'pkg-1', name: 'LongLoop.dtsx', projectId: 'proj-1' })
    await studio.stopLocalExecution('run-1')
    expect(stopExecution).toHaveBeenCalledWith({ runId: 'run-1' })

    execListener?.({
      type: 'completed',
      runId: 'run-1',
      packageId: 'pkg-1',
      status: 'cancelled',
      elapsedMs: 2100,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Execution canceled.'
    })
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('cancelled')
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.nodeStatuses['loop-1']).toBe('cancelled')
    expect(longRunDispose).toHaveBeenCalledTimes(1)

    // clearViewerPackageTombstone must NOT un-tombstone a finished run's late viewer events.
    studio.clearViewerPackageTombstone('pkg-1')
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-late-after-cancel',
      taskId: 'dft-3',
      pathId: 'path-3',
      pathName: 'Path 3',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    // 4. Starting a new run accepts new viewers while keeping prior run's late viewer events dropped.
    startExecution.mockResolvedValueOnce({
      ok: true as const,
      value: { supported: true as const, runId: 'run-2', packageName: 'LongLoop.dtsx', scope: 'package' as const, targetBand: '16.0' }
    })
    await studio.startLocalExecution({ packageId: 'pkg-1', scope: 'package' }, 'LongLoop.dtsx')
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-1',
      packageId: 'pkg-1',
      viewerId: 'dv-old-run',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Old',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    execListener?.({
      type: 'viewerMeta',
      runId: 'run-2',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Fresh Run',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-old-run']).toBeUndefined()
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']?.['dv-1']?.pathName).toBe('Fresh Run')

    // 5. Solution close / deactivate (stopActiveExecutions) STILL tombstones the whole run.
    await studio.deactivate()
    execListener?.({
      type: 'log',
      runId: 'run-2',
      packageId: 'pkg-1',
      entries: [{ seq: 99, timestamp: '2026-12-06T03:00:10.000Z', level: 'info', source: 'Loop', message: 'Late after deactivate' }]
    })
    execListener?.({
      type: 'viewerBatch',
      runId: 'run-2',
      packageId: 'pkg-1',
      viewerId: 'dv-1',
      seq: 99,
      iterationIndex: 1,
      bufferIndex: 99,
      rows: [['late-after-deactivate']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    execListener?.({
      type: 'completed',
      runId: 'run-2',
      packageId: 'pkg-1',
      status: 'cancelled',
      elapsedMs: 300,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Late completion'
    })
    studio.flushPendingExecutionEvents()
    // All events for run-2 were dropped by tombstonedRunPackages: logs stayed empty, status never updated, viewer stayed scrubbed.
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.logs).toEqual([])
    expect(studio.getSnapshot().executionsByPackage['pkg-1']?.status).toBe('starting')
    expect(studio.getSnapshot().liveViewersByPackage['pkg-1']).toBeUndefined()

    longRunsSub.dispose()
    studio.dispose()
  })

  it('syncs active-run viewer un-tombstoning to Main so future viewers export after OFF->ON toggle while scrubbed viewers stay tombstoned', async () => {
    let activeRuns: readonly { readonly runId: string; readonly packageId: string; readonly packageName: string; readonly scope: 'package'; readonly status: 'running'; readonly targetBand: '16.0'; readonly startedAt: string }[] = [{
      runId: 'run-sync',
      packageId: 'pkg-sync',
      packageName: 'Sync.dtsx',
      scope: 'package',
      status: 'running',
      targetBand: '16.0',
      startedAt: '2026-12-06T03:00:00.000Z'
    }]
    const writtenFiles = new Map<string, string>()
    const execService = new SsisExecutionService({
      session: {} as unknown as SsisExecutionServiceDeps['session'],
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => activeRuns,
        getActiveForPackage: () => activeRuns[0] ?? null
      } as unknown as SsisExecutionServiceDeps['client'],
      chooseExportFile: async (_suggested, fmt) => ({ path: '/tmp/dv2.csv', format: fmt ?? 'csv' }),
      writeExportFile: async (path, data) => { writtenFiles.set(path, Buffer.from(data).toString('utf8')) }
    })

    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    registerSsisStudioExecutionIpc({
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as never) } },
      trusted: () => true,
      execution: execService
    })
    const invoke = <T>(channel: string, arg?: unknown) => handlers.get(channel)!({}, arg) as Promise<T>

    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const emit = (event: SsisExecutionEvent) => {
      execService.recordExecutionEvent(event)
      execListener?.(event)
    }

    const studio = new SsisStudioService({
      platform: 'linux',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        scrubDataViewers: (input?: unknown) => invoke('varia:ssis-studio-viewer-scrub', input),
        clearViewerPackageTombstone: (input: unknown) => invoke('varia:ssis-studio-viewer-allow', input),
        exportDataViewer: (input: unknown) => invoke('varia:ssis-studio-viewer-export', input),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => {
          execListener = cb
          return () => { execListener = undefined }
        }
      } as never
    })

    emit({
      type: 'started',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      packageName: 'Sync.dtsx',
      scope: 'package',
      targetBand: '16.0',
      ssisHostPid: 55,
      skippedExecutableIds: []
    })
    emit({
      type: 'viewerMeta',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Path 1',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    emit({
      type: 'viewerBatch',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-1',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [['secret-1']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    expect(execService.viewerBuffers.getBuffer('run-sync', 'dv-1')?.rows).toEqual([['secret-1']])

    // Close Data Viewers -> scrubs dv-1 and tombstones run-sync in both Renderer and Main.
    studio.scrubDataViewers('pkg-sync')
    await Promise.resolve()
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sync']).toBeUndefined()
    expect(execService.viewerBuffers.getBuffer('run-sync', 'dv-1')).toBeUndefined()

    // Reopen Data Viewers while run-sync is still active -> clears run-wide tombstone in both Renderer and Main.
    studio.clearViewerPackageTombstone('pkg-sync')
    await Promise.resolve()

    // Already-scrubbed dv-1 stays permanently tombstoned in both Renderer and Main (P0-13).
    emit({
      type: 'viewerBatch',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-1',
      seq: 2,
      iterationIndex: 1,
      bufferIndex: 2,
      rows: [['resurrected-secret']],
      totalRowsSeen: 2,
      rowsSampled: 2,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sync']?.['dv-1']).toBeUndefined()
    expect(execService.viewerBuffers.getBuffer('run-sync', 'dv-1')).toBeUndefined()
    await expect(studio.exportDataViewer({ runId: 'run-sync', viewerId: 'dv-1', format: 'csv' })).rejects.toThrow(/No buffered Data Viewer data/)

    // Future viewer dv-2 buffers in both Renderer and Main, and Export succeeds.
    emit({
      type: 'viewerMeta',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-2',
      taskId: 'dft-2',
      pathId: 'path-2',
      pathName: 'Path 2',
      iterationIndex: 1,
      columns: [{ name: 'Code', lineageId: '2', dataType: 'DT_WSTR' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    emit({
      type: 'viewerBatch',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-2',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [['OK-42']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: true
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sync']?.['dv-2']?.rows).toEqual([['OK-42']])
    expect(execService.viewerBuffers.getBuffer('run-sync', 'dv-2')?.rows).toEqual([['OK-42']])
    const exported = await studio.exportDataViewer({ runId: 'run-sync', viewerId: 'dv-2', format: 'csv', includeHeaders: true })
    expect(exported?.rows).toBe(1)
    expect(writtenFiles.get('/tmp/dv2.csv')).toContain('OK-42')

    // Once the run finishes and is scrubbed, Main refuses to un-tombstone it.
    studio.scrubDataViewers('pkg-sync')
    await Promise.resolve()
    activeRuns = []
    emit({
      type: 'completed',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      status: 'succeeded',
      elapsedMs: 500,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      message: 'Done'
    })
    expect(execService.clearViewerPackageTombstone({ packageId: 'pkg-sync', runId: 'run-sync' })).toEqual({ cleared: false })
    emit({
      type: 'viewerMeta',
      runId: 'run-sync',
      packageId: 'pkg-sync',
      viewerId: 'dv-3',
      taskId: 'dft-3',
      pathId: 'path-3',
      pathName: 'Late',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '3', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(execService.viewerBuffers.getBuffer('run-sync', 'dv-3')).toBeUndefined()
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sync']).toBeUndefined()

    studio.dispose()
  })

  it('bounds all tombstone sets with FIFO eviction without evicting on duplicate adds', () => {
    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    for (let i = 0; i < 500; i++) {
      reducer.rememberViewerTombstone(`vrun-${i}`, undefined, `pkg-${i}`)
      reducer.rememberRunPackageTombstone(`rrun-${i}`, `pkg-${i}`)
    }
    // Re-adding an existing key at capacity must not evict the oldest entry.
    reducer.rememberViewerTombstone('vrun-499', undefined, 'pkg-499')
    reducer.rememberRunPackageTombstone('rrun-499', 'pkg-499')
    expect(reducer.tombstonedViewerRunPackages.has('vrun-0\0pkg-0')).toBe(true)
    expect(reducer.tombstonedRunPackages.has('rrun-0\0pkg-0')).toBe(true)

    // Adding a 501st distinct key evicts only the oldest entry and keeps size capped at 500.
    reducer.rememberViewerTombstone('vrun-500', undefined, 'pkg-500')
    reducer.rememberRunPackageTombstone('rrun-500', 'pkg-500')
    expect(reducer.tombstonedViewerRunPackages.size).toBe(500)
    expect(reducer.tombstonedViewerRunPackages.has('vrun-0\0pkg-0')).toBe(false)
    expect(reducer.tombstonedViewerRunPackages.has('vrun-500\0pkg-500')).toBe(true)
    expect(reducer.tombstonedRunPackages.size).toBe(500)
    expect(reducer.tombstonedRunPackages.has('rrun-0\0pkg-0')).toBe(false)
    expect(reducer.tombstonedRunPackages.has('rrun-500\0pkg-500')).toBe(true)
  })

  it('drops orphaned column-less viewerBatch events after reopening mid-stream and blocks varia:ssis-studio-viewer-allow across Main teardown, stop, reset, deleted package, and untrusted IPC', async () => {
    // 1. Strict schema validation for varia:ssis-studio-viewer-allow
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: 'pkg-1' }).success).toBe(true)
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: 'pkg-1', runId: 'run-1' }).success).toBe(true)
    expect(ssisDataViewerAllowSchema.safeParse({}).success).toBe(false)
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: '' }).success).toBe(false)
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: 'x'.repeat(257) }).success).toBe(false)
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: 'pkg-1', runId: 'r'.repeat(ssisExecutionLimits.maxRunIdChars + 1) }).success).toBe(false)
    expect(ssisDataViewerAllowSchema.safeParse({ packageId: 'pkg-1', extra: true }).success).toBe(false)

    // 2. Untrusted IPC sender rejected
    let packageExists = true
    const activeRuns = [{
      runId: 'run-sec',
      packageId: 'pkg-sec',
      packageName: 'Sec.dtsx',
      scope: 'package' as const,
      status: 'running' as const,
      targetBand: '16.0',
      startedAt: '2026-12-06T03:00:00.000Z'
    }]
    const stopSpy = vi.fn(async (runId: string) => ({ runId, stopped: true, found: true }))
    const resetSpy = vi.fn(async () => {})
    const execService = new SsisExecutionService({
      session: {
        resolvePackageTarget: (id: string) => {
          if (!packageExists || id !== 'pkg-sec') throw new Error('Package removed')
          return { packageId: id, canonicalRoot: '/repo', canonicalPath: '/repo/Sec.dtsx', relativePath: 'Sec.dtsx', targetServerVersion: 'SQLServer2022' }
        },
        invokeBackend: async () => { throw new Error('unused') }
      } as unknown as SsisExecutionServiceDeps['session'],
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => activeRuns,
        getActiveForPackage: () => activeRuns[0] ?? null,
        stop: stopSpy,
        reset: resetSpy
      } as unknown as SsisExecutionServiceDeps['client']
    })

    let isTrustedSender = false
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    registerSsisStudioExecutionIpc({
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as never) } },
      trusted: () => isTrustedSender,
      execution: execService
    })
    const allowHandler = handlers.get('varia:ssis-studio-viewer-allow')!
    const scrubHandler = handlers.get('varia:ssis-studio-viewer-scrub')!
    expect(await allowHandler({}, { packageId: 'pkg-sec' })).toEqual({ ok: false, error: 'Untrusted IPC sender.' })
    isTrustedSender = true
    expect(await allowHandler({}, { packageId: 'pkg-sec', extra: 1 })).toMatchObject({ ok: false })

    // 3. Reopening mid-stream after viewerMeta was dropped must drop orphaned column-less viewerBatch in Main & Renderer,
    //    then accept a fresh viewerMeta + viewerBatch on the next iteration.
    let execListener: ((event: SsisExecutionEvent) => void) | undefined
    const studio = new SsisStudioService({
      platform: 'linux',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        scrubDataViewers: (input?: unknown) => scrubHandler({}, input),
        clearViewerPackageTombstone: (input: unknown) => allowHandler({}, input),
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => {
          execListener = cb
          return () => { execListener = undefined }
        }
      } as never
    })
    const emit = (event: SsisExecutionEvent) => {
      execService.recordExecutionEvent(event)
      execListener?.(event)
    }

    emit({ type: 'started', runId: 'run-sec', packageId: 'pkg-sec', packageName: 'Sec.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
    studio.scrubDataViewers('pkg-sec')
    await Promise.resolve()

    // While closed, dv-mid's viewerMeta arrives and is dropped.
    emit({
      type: 'viewerMeta',
      runId: 'run-sec',
      packageId: 'pkg-sec',
      viewerId: 'dv-mid',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Mid',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })

    // User reopens Data Viewers mid-stream before next batch -> orphaned viewerBatch MUST be dropped (0 columns).
    studio.clearViewerPackageTombstone('pkg-sec')
    await Promise.resolve()
    emit({
      type: 'viewerBatch',
      runId: 'run-sec',
      packageId: 'pkg-sec',
      viewerId: 'dv-mid',
      seq: 2,
      iterationIndex: 1,
      bufferIndex: 2,
      rows: [['orphaned-secret']],
      totalRowsSeen: 2,
      rowsSampled: 2,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    })
    expect(execService.viewerBuffers.getBuffer('run-sec', 'dv-mid')).toBeUndefined()
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sec']).toBeUndefined()

    // Next iteration sends fresh viewerMeta + viewerBatch -> accepted cleanly.
    emit({
      type: 'viewerMeta',
      runId: 'run-sec',
      packageId: 'pkg-sec',
      viewerId: 'dv-mid',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Mid',
      iterationIndex: 2,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    emit({
      type: 'viewerBatch',
      runId: 'run-sec',
      packageId: 'pkg-sec',
      viewerId: 'dv-mid',
      seq: 3,
      iterationIndex: 2,
      bufferIndex: 3,
      rows: [['iter2-ok']],
      totalRowsSeen: 3,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: true
    })
    expect(execService.viewerBuffers.getBuffer('run-sec', 'dv-mid')?.rows).toEqual([['iter2-ok']])
    expect(studio.getSnapshot().liveViewersByPackage['pkg-sec']?.['dv-mid']?.rows).toEqual([['iter2-ok']])

    // 4. Deleted package fails closed even if run is still in activeRuns.
    await scrubHandler({}, { packageId: 'pkg-sec' })
    packageExists = false
    expect(await allowHandler({}, { packageId: 'pkg-sec', runId: 'run-sec' })).toEqual({ ok: true, value: { cleared: false } })
    packageExists = true

    // 5. Stopping run cannot be un-tombstoned during stop grace window.
    await execService.stop('run-sec')
    expect(await allowHandler({}, { packageId: 'pkg-sec', runId: 'run-sec' })).toEqual({ ok: true, value: { cleared: false } })

    // 6. Main-initiated teardown scrub (non-reversible) and reset() lock the run irreversibly.
    const execService2 = new SsisExecutionService({
      session: {
        resolvePackageTarget: (id: string) => ({ packageId: id, canonicalRoot: '/repo', canonicalPath: '/repo/Sec.dtsx', relativePath: 'Sec.dtsx', targetServerVersion: 'SQLServer2022' }),
        invokeBackend: async () => { throw new Error('unused') }
      } as unknown as SsisExecutionServiceDeps['session'],
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => activeRuns,
        getActiveForPackage: () => activeRuns[0] ?? null,
        stop: stopSpy,
        reset: resetSpy
      } as unknown as SsisExecutionServiceDeps['client']
    })
    execService2.scrubDataViewers({ packageId: 'pkg-sec' })
    expect(execService2.clearViewerPackageTombstone({ packageId: 'pkg-sec', runId: 'run-sec' })).toEqual({ cleared: false })
    execService2.recordExecutionEvent({
      type: 'viewerMeta',
      runId: 'run-sec',
      packageId: 'pkg-sec',
      viewerId: 'dv-after-teardown',
      taskId: 'dft-1',
      pathId: 'path-1',
      pathName: 'Teardown',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(execService2.viewerBuffers.getBuffer('run-sec', 'dv-after-teardown')).toBeUndefined()

    const execService3 = new SsisExecutionService({
      session: {
        resolvePackageTarget: (id: string) => ({ packageId: id, canonicalRoot: '/repo', canonicalPath: '/repo/Sec.dtsx', relativePath: 'Sec.dtsx', targetServerVersion: 'SQLServer2022' }),
        invokeBackend: async () => { throw new Error('unused') }
      } as unknown as SsisExecutionServiceDeps['session'],
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => activeRuns,
        getActiveForPackage: () => activeRuns[0] ?? null,
        stop: stopSpy,
        reset: resetSpy
      } as unknown as SsisExecutionServiceDeps['client']
    })
    await execService3.reset()
    expect(execService3.clearViewerPackageTombstone({ packageId: 'pkg-sec', runId: 'run-sec' })).toEqual({ cleared: false })

    // 7. Renderer clearViewerPackageTombstone refuses to invoke Main IPC after deactivate() tombstones the whole run.
    const allowSpy = vi.fn(async () => ({ ok: true as const, value: { cleared: true } }))
    let listener2: ((event: SsisExecutionEvent) => void) | undefined
    const studio2 = new SsisStudioService({
      platform: 'linux',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        clearViewerPackageTombstone: allowSpy,
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => {
          listener2 = cb
          return () => { listener2 = undefined }
        }
      } as never
    })
    listener2?.({ type: 'started', runId: 'run-deact', packageId: 'pkg-deact', packageName: 'D.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
    await studio2.deactivate()
    studio2.clearViewerPackageTombstone('pkg-deact')
    expect(allowSpy).not.toHaveBeenCalled()

    studio.dispose()
    studio2.dispose()
  })

  it('keeps Renderer and Main in sync during Stop grace window, avoids cloning snapshots on dropped orphaned batches, tombstones buffered runs on empty scrub, ignores bogus stop runIds, and enforces panel tombstone helpers', async () => {
    // 1. Renderer stopLocalExecution -> clearViewerPackageTombstone during stop grace window stays tombstoned in both Renderer and Main.
    const allowSpy = vi.fn(async () => ({ ok: true as const, value: { cleared: false } }))
    const stopExecSpy = vi.fn(async ({ runId }: { runId: string }) => ({ ok: true as const, value: { runId, stopped: true, found: true } }))
    let listener: ((event: SsisExecutionEvent) => void) | undefined
    const studio = new SsisStudioService({
      platform: 'linux',
      confirmClose: async () => ({ ok: true, value: 'discard' }),
      ssisStudio: {
        stopExecution: stopExecSpy,
        clearViewerPackageTombstone: allowSpy,
        onWorkspaceChanged: () => () => {},
        onRecentChanged: () => () => {},
        onExecutionEvent: (cb: (event: SsisExecutionEvent) => void) => {
          listener = cb
          return () => { listener = undefined }
        }
      } as never
    })
    listener?.({ type: 'started', runId: 'run-grace', packageId: 'pkg-grace', packageName: 'Grace.dtsx', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] })
    studio.scrubDataViewers('pkg-grace')
    await studio.stopLocalExecution('run-grace')
    // Before 'completed' arrives, toggling Data Viewers back ON must NOT clear the tombstone or invoke Main IPC.
    studio.clearViewerPackageTombstone('pkg-grace')
    expect(allowSpy).not.toHaveBeenCalled()
    listener?.({
      type: 'viewerMeta',
      runId: 'run-grace',
      packageId: 'pkg-grace',
      viewerId: 'dv-grace',
      taskId: 'dft-1',
      pathId: 'p1',
      pathName: 'Grace Path',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(studio.getSnapshot().liveViewersByPackage['pkg-grace']).toBeUndefined()
    studio.dispose()

    // 2. Dropped orphaned viewerBatch must not clone/publish a new snapshot reference in SsisExecutionEventReducer.
    const reducer = new SsisExecutionEventReducer({
      isWorkspaceEverOpened: () => false,
      trackLocalLongRun: () => {},
      releaseLocalLongRun: () => {}
    })
    const baseSnap = initialSsisStudioSnapshot('linux')
    const afterOrphan = reducer.reduceExecutionEventBatch(baseSnap, [{
      type: 'viewerBatch',
      runId: 'run-orphan',
      packageId: 'pkg-orphan',
      viewerId: 'dv-orphan',
      seq: 1,
      iterationIndex: 1,
      bufferIndex: 1,
      rows: [['ignored']],
      totalRowsSeen: 1,
      rowsSampled: 1,
      truncatedCells: 0,
      rowsCapped: false,
      bytesCapped: false,
      paused: false,
      endOfRowset: false
    }])
    expect(afterOrphan).toBe(baseSnap)

    // 3. SsisDataViewerBufferStore.scrub({}, { reversible: true }) tombstones buffered non-active runs too.
    const store = new SsisDataViewerBufferStore()
    store.recordEvent({
      type: 'viewerMeta',
      runId: 'run-finished',
      packageId: 'pkg-fin',
      viewerId: 'dv-1',
      taskId: 'dft-1',
      pathId: 'p1',
      pathName: 'P1',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(store.scrub({}, { reversible: true })).toBe(1)
    store.recordEvent({
      type: 'viewerMeta',
      runId: 'run-finished',
      packageId: 'pkg-fin',
      viewerId: 'dv-sibling',
      taskId: 'dft-2',
      pathId: 'p2',
      pathName: 'P2',
      iterationIndex: 1,
      columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }],
      optimizedOutCount: 0,
      columnsTruncated: false,
      paused: false
    })
    expect(store.getBuffer('run-finished', 'dv-sibling')).toBeUndefined()

    // 4. Bogus stop(runId) calls must not evict a real active run from stoppingRuns.
    const activeRun = {
      runId: 'run-real',
      packageId: 'pkg-real',
      packageName: 'Real.dtsx',
      scope: 'package' as const,
      status: 'running' as const,
      targetBand: '16.0',
      startedAt: '2026-12-06T03:00:00.000Z'
    }
    const execService = new SsisExecutionService({
      session: {
        resolvePackageTarget: (id: string) => ({ packageId: id, canonicalRoot: '/repo', canonicalPath: '/repo/Real.dtsx', relativePath: 'Real.dtsx', targetServerVersion: 'SQLServer2022' }),
        invokeBackend: async () => { throw new Error('unused') }
      } as unknown as SsisExecutionServiceDeps['session'],
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => [activeRun],
        getActiveForPackage: () => activeRun,
        stop: async (runId: string) => ({ runId, stopped: true, found: runId === 'run-real' })
      } as unknown as SsisExecutionServiceDeps['client']
    })
    execService.scrubDataViewers({ packageId: 'pkg-real' }, { reversible: true })
    await execService.stop('run-real')
    for (let i = 0; i < 2060; i++) await execService.stop(`bogus-run-${i}`)
    expect(execService.clearViewerPackageTombstone({ packageId: 'pkg-real', runId: 'run-real' })).toEqual({ cleared: false })

    // 5. PackageDesignerTab viewer-tombstone helpers: OFF -> ON keeps scrubbed dv-1 hidden, surfaces dv-2 (even if detached from attachedViewers),
    //    refuses clearing on terminal run, and prunes stale run entries on runId change.
    const closed = new Set<string>()
    const scrubbedLive = new Set<string>()
    recordClosedViewerTombstones(closed, scrubbedLive, { 'dv-1': { runId: 'run-1' } }, 'run-1', [{ viewerId: 'dv-1' }, { viewerId: 'dv-2' }])
    expect(filterTombstonedLiveViewers({ 'dv-1': { runId: 'run-1' }, 'dv-2': { runId: 'run-1' } }, closed)).toEqual({})

    // Terminal run reopen must not clear tombstones.
    expect(clearReopenedViewerTombstones(closed, scrubbedLive, 'cancelled', 'run-1')).toBe(false)
    expect(closed.has('run-1:dv-2')).toBe(true)

    // Active run reopen clears dv-2 (even without passing attachedViewers) while keeping live-scrubbed dv-1 hidden.
    expect(clearReopenedViewerTombstones(closed, scrubbedLive, 'running', 'run-1')).toBe(true)
    expect(filterTombstonedLiveViewers({ 'dv-1': { runId: 'run-1' }, 'dv-2': { runId: 'run-1' } }, closed)).toEqual({ 'dv-2': { runId: 'run-1' } })

    // New runId prunes prior run tombstones cleanly.
    pruneStaleRunViewerTombstones(closed, scrubbedLive, 'run-2')
    expect(closed.size).toBe(0)
    expect(scrubbedLive.size).toBe(0)
  })
})
