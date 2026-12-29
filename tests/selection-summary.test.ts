// @vitest-environment happy-dom
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResultColumn, WireKind } from '../src/shared/contracts'
import { limits as wire } from '../src/shared/ipc/wire/protocol'
import { encodePage, type PageCell } from '../src/shared/ipc/wire/pages'
import type { PortRequest } from '../src/shared/ipc/port-messages'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { gridLimits } from '../src/renderer/src/grid/constants'
import { LocalGrid } from '../src/renderer/src/grid/LocalGrid'
import ResultGrid from '../src/renderer/src/grid/ResultGrid'
import { scrollbarSize } from '../src/renderer/src/grid/scrollbar'
import SelectionSummaryBar, { formatSelectionNumericDisplay } from '../src/renderer/src/grid/SelectionSummaryBar'
import { ResultError } from '../src/renderer/src/results/ResultClient'
import { buildSelectionPlan, isSelectionTextColumn, SelectionStatsAccumulator } from '../src/renderer/src/results/selection-stats-math'
import { ResultsWorkerCore } from '../src/renderer/src/results/worker-core'
import type { WorkerResponse } from '../src/renderer/src/results/worker-protocol'
import { workbenchFixture } from './fixtures/workbench'
import { descriptor as resultDescriptor, summaryOf } from './fixtures/results'

function makeEncodedPage(resultId: number, firstRow: number, wires: readonly WireKind[], rows: PageCell[][]): ArrayBuffer {
  const bytes = encodePage({ resultId, firstRow, columns: wires.map(w => ({ wire: w })), rows })
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function workerWithCachedPages(resultId: number, wires: readonly WireKind[], pages: { firstRow: number; rows: PageCell[][] }[]) {
  const posted: WorkerResponse[] = []
  const sent: PortRequest[] = []
  const core = new ResultsWorkerCore({ post: m => { posted.push(m) } })
  core.attach({ postMessage: m => { sent.push(m as PortRequest) } })
  core.receive({ t: 'backend', generation: 1, status: 'ready' })
  const key = { generation: 1, resultId }
  // Prime worker page cache via a window read.
  const totalRows = pages.reduce((sum, p) => sum + p.rows.length, 0)
  core.handle({ type: 'window', id: 1, key, wires: [...wires], first: 0, count: totalRows, colStart: 0, colEnd: wires.length, maxCellChars: 65_535, textBudget: 16_000_000 })
  const readReq = sent.find((r): r is Extract<PortRequest, { t: 'read' }> => r.t === 'read')!
  pages.forEach((p, idx) => core.receive({ t: 'page', rid: readReq.rid, seq: idx + 1, body: makeEncodedPage(resultId, p.firstRow, wires, p.rows) }))
  core.receive({ t: 'end', rid: readReq.rid, ok: true, result: { nextRow: totalRows, rowsAvailable: totalRows, complete: true, pages: pages.length, rows: totalRows } })
  sent.length = 0
  posted.length = 0
  return { core, posted, sent, key }
}

afterEach(() => {
  delete (window as unknown as { varia?: unknown }).varia
})

describe('Selection summary fast path & math parity', () => {
  it('distinguishes binary keys through the last digest byte and keeps the full length past the cap', () => {
    const cap = wire.selectionStats.digestMaxBytes
    const bytes = new Uint8Array(cap).fill(0xab)
    const other = bytes.slice()
    other[cap - 1] = 0xfe
    const rows = [[bytes], [bytes.slice()], [other], [new Uint8Array([...bytes, 1])], [new Uint8Array([...bytes, 2])]]
    const { core, key, sent, posted } = workerWithCachedPages(11, ['binary'], [{ firstRow: 0, rows }])
    const columns: ResultColumn[] = [{ name: 'b', dataType: 'varbinary(max)', wire: 'binary', nullable: false }]
    for (const end of [2, 4]) core.handle({
      type: 'selectionStats', id: end, key, columns, rowsAvailable: rows.length,
      parts: [{ rows: [[0, end]], columns: [[0, 0]] }]
    })
    expect(sent).toHaveLength(0)
    expect(posted).toMatchObject([
      { type: 'selectionStats', result: { distinct: 2, distinctExact: true } },
      { type: 'selectionStats', result: { distinct: 3, distinctExact: false } }
    ])
  })

  it('computes exact BigInt scaled decimal sums/averages beyond 2^53 without IEEE-754 float drift', () => {
    const columns: ResultColumn[] = [
      { name: 'big', dataType: 'bigint', sortKind: 'integer', wire: 'text', nullable: true },
      { name: 'dec', dataType: 'decimal(38,6)', sortKind: 'decimal', scale: 6, wire: 'text', nullable: true },
      { name: 'mny', dataType: 'money', sortKind: 'decimal', scale: 4, wire: 'text', nullable: true },
      { name: 'mark', dataType: 'nvarchar(1)', wire: 'text', nullable: true, role: 'mark' }
    ]
    const rows: PageCell[][] = [
      ['9007199254740993', '1.250000', '10.5000', 'C'],
      ['9007199254740995', '2.750000', '-0.00', 'C'],
      [null, '0.000000', '0.0001', 'S']
    ]
    const { core, posted, sent, key } = workerWithCachedPages(10, ['text', 'text', 'text', 'text'], [{ firstRow: 0, rows }])

    // Bigint column: zero float drift, zero port dispatch
    core.handle({
      type: 'selectionStats', id: 2, key, columns, rowsAvailable: 3,
      parts: [{ rows: [[0, 2]], columns: [[0, 0]] }]
    })
    expect(sent).toHaveLength(0)
    const intAns = posted.find(m => m.type === 'selectionStats' && m.id === 2) as Extract<WorkerResponse, { type: 'selectionStats' }>
    expect(intAns.result).toEqual({
      cells: 3, scannedCells: 3, nonNull: 2, distinct: 2, distinctExact: true,
      numericCount: 2, sum: '18014398509481988', avg: '9007199254740994',
      min: '9007199254740993', max: '9007199254740995', partial: false
    })

    // Decimal + money + trailing hidden column excluded + overlapping multi-parts deduplicated
    core.handle({
      type: 'selectionStats', id: 3, key, columns, rowsAvailable: 3,
      parts: [
        { rows: [[0, 1]], columns: [[1, 3]] },
        { rows: [[1, 2]], columns: [[1, 2]] }
      ]
    })
    expect(sent).toHaveLength(0)
    const decAns = posted.find(m => m.type === 'selectionStats' && m.id === 3) as Extract<WorkerResponse, { type: 'selectionStats' }>
    expect(decAns.result).toEqual({
      cells: 6, scannedCells: 6, nonNull: 6, distinct: 5, distinctExact: true,
      numericCount: 6, sum: '14.5001', avg: '2.416683',
      min: '0', max: '10.5', partial: false
    })
  })

  it('marks sampled distinct counts and overflowing floating point totals as incomplete', () => {
    const acc = new SelectionStatsAccumulator(4)
    for (const suffix of ['a', 'b']) acc.addLocalCell('x'.repeat(4096) + suffix, 'none')
    for (let i = 0; i < 2; i++) acc.addLocalCell('1e308', 'float')
    const stats = acc.result()
    expect(stats).toMatchObject({ distinctExact: false, partial: true, min: '1e+308', max: '1e+308' })
    expect(stats.sum).toBeUndefined()
    expect(stats.avg).toBeUndefined()
  })

  it.each(['float', 'real'])('asks the backend for exact %s values even with cached display text', dataType => {
    const { core, sent, key } = workerWithCachedPages(11, ['text'], [{ firstRow: 0, rows: [['1'], ['1']] }])
    core.handle({ type: 'selectionStats', id: 9, key, columns: [{ dataType, sortKind: 'float' }], rowsAvailable: 2,
      parts: [{ rows: [[0, 1]], columns: [[0, 0]] }] })
    expect(sent).toMatchObject([{ t: 'selectionStats' }])
  })

  it('handles NaN/±Infinity, huge LOB digests, and an in-worker 2,000-cell fast path vs > 2,000 backend dispatch + cancel', () => {
    const columns: ResultColumn[] = [
      { name: 'f', dataType: 'float64', sortKind: 'float', wire: 'text', nullable: true },
      { name: 'lob', dataType: 'nvarchar(max)', sortKind: 'text', wire: 'text', nullable: true }
    ]
    const lobA = 'x'.repeat(5_000)
    const lobB = 'x'.repeat(5_001)
    const rows: PageCell[][] = Array.from({ length: 1_050 }, (_, r) => [
      r === 0 ? 'NaN' : r === 1 ? 'Infinity' : r === 2 ? '-Infinity' : '1.5',
      r === 0 ? lobA : r === 1 ? lobB : lobA
    ])
    const { core, posted, sent, key } = workerWithCachedPages(11, ['text', 'text'], [{ firstRow: 0, rows }])

    // Float NaN / ±Inf + LOB digest length distinction on fast path (<= 2,000 cells)
    core.handle({
      type: 'selectionStats', id: 10, key, columns, rowsAvailable: 1_050,
      parts: [{ rows: [[0, 4]], columns: [[0, 1]] }]
    })
    expect(sent).toHaveLength(0)
    const mixed = (posted.find(m => m.type === 'selectionStats' && m.id === 10) as Extract<WorkerResponse, { type: 'selectionStats' }>).result
    expect(mixed.cells).toBe(10)
    expect(mixed.nonNull).toBe(10)
    expect(mixed.numericCount).toBe(2)
    expect(mixed.nonFinite).toBe(3)
    expect(mixed.sum).toBe('3')
    expect(mixed.avg).toBe('1.5')
    // NaN, Infinity, -Infinity, 1.5, lobA, lobB => 6 distinct
    expect(mixed.distinct).toBe(6)
    expect(mixed.distinctExact).toBe(false)

    // 2,000 cells (1,000 rows x 2 cols) run in the worker with no port roundtrip. Timed against the least that the answer
    // needs on this machine, a decode and a set entry per cell, in turn with it: a slow or busy runner slows both. The
    // summary takes about 1.1 times as long.
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true }), encoder = new TextEncoder()
    const lobBytes = encoder.encode(lobA), numberBytes = encoder.encode('1.5')
    const leastWork = () => {
      const keys = new Set<string>()
      let sum = 0
      for (let row = 0; row < 1_000; row++) {
        const text = decoder.decode(numberBytes.subarray(0))
        sum += Number(text)
        keys.add('#' + text)
        keys.add('0:5000:' + decoder.decode(lobBytes.subarray(0, wire.selectionStats.digestMaxBytes)))
      }
      return { sum, distinct: keys.size }
    }
    let bestMs = Infinity, leastMs = Infinity
    let fast2k: Extract<WorkerResponse, { type: 'selectionStats' }>['result'] | undefined
    for (let attempt = 0; attempt < 5; attempt++) {
      let started = performance.now()
      expect(leastWork()).toEqual({ sum: 1_500, distinct: 2 })
      leastMs = Math.min(leastMs, performance.now() - started)
      posted.length = 0
      started = performance.now()
      core.handle({
        type: 'selectionStats', id: 11 + attempt, key, columns, rowsAvailable: 1_050,
        parts: [{ rows: [[0, 999]], columns: [[0, 1]] }]
      })
      bestMs = Math.min(bestMs, performance.now() - started)
      fast2k = (posted.find(m => m.type === 'selectionStats' && m.id === 11 + attempt) as Extract<WorkerResponse, { type: 'selectionStats' }>).result
    }
    expect(sent).toHaveLength(0)
    expect(fast2k!.cells).toBe(wire.selectionStats.fastMaxCells)
    expect(bestMs / leastMs, `summary ${bestMs.toFixed(1)} ms, least work ${leastMs.toFixed(1)} ms`).toBeLessThan(3)

    // 2,002 cells (1,001 rows x 2 cols) > fastMaxCells dispatches results.selectionStats and cancels cleanly
    core.handle({
      type: 'selectionStats', id: 20, key, columns, rowsAvailable: 1_050,
      parts: [{ rows: [[0, 1000]], columns: [[0, 1]] }]
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].t).toBe('selectionStats')
    const rid = sent[0].rid
    core.handle({ type: 'cancel', id: 20 })
    expect(sent).toContainEqual({ t: 'cancel', rid })
  })

  it('rounds exact repeating Avg to <= 6 fractional digits trimmed and enforces transposed 4,095 cap in plan', () => {
    const acc = new SelectionStatsAccumulator(3)
    acc.addLocalCell('1', 'exact', false)
    acc.addLocalCell('1', 'exact', false)
    acc.addLocalCell('2', 'exact', false)
    expect(acc.result().avg).toBe('1.333333')

    const plan = buildSelectionPlan([{ rows: [[0, 10_000]], columns: [[0, 1]] }], 10_000, [{ role: undefined }, { role: undefined }], true)
    expect(plan.totalCells).toBe(wire.transpose.maxRows * 2)
  })

  it('matches backend parity for case-insensitive NaN/±INF tokens and inferred text columns', () => {
    // Infer text columns from dataType when sortKind is omitted (same as backend ColumnTypes.SortKindOf)
    expect(isSelectionTextColumn({ dataType: 'varchar(20)' })).toBe(true)
    expect(isSelectionTextColumn({ dataType: 'nvarchar(max)' })).toBe(true)
    expect(isSelectionTextColumn({ dataType: 'int' })).toBe(false)

    // Case-insensitive NaN / INF / +inf / -inf / Infinity / -Infinity normalize identically in fast path
    const columns: ResultColumn[] = [
      { name: 'f', dataType: 'FLOAT64', wire: 'text', nullable: true },
      { name: 's', dataType: 'varchar(20)', wire: 'text', nullable: true }
    ]
    const rows: PageCell[][] = [
      ['INF', 'abc  '],
      ['infinity', 'abc'],
      ['+inf', 'def'],
      ['-INF', 'def'],
      ['nan', 'abc'],
      ['NaN', 'ghi'],
      ['2.5', 'jkl']
    ]
    const { core, posted, key } = workerWithCachedPages(12, ['text', 'text'], [{ firstRow: 0, rows }])
    core.handle({
      type: 'selectionStats', id: 20, key, columns, rowsAvailable: 7,
      parts: [{ rows: [[0, 6]], columns: [[0, 1]] }]
    })
    const res = (posted.find(m => m.type === 'selectionStats' && m.id === 20) as Extract<WorkerResponse, { type: 'selectionStats' }>).result
    expect(res.numericCount).toBe(1)
    expect(res.nonFinite).toBe(6)
    expect(res.sum).toBe('2.5')
    // Float distinct: +Inf (INF/infinity/+inf), -Inf (-INF), NaN (nan/NaN), 2.5 => 4; Text distinct: abc (trailing spaces trimmed), def, ghi, jkl => 4 => total 8
    expect(res.distinct).toBe(8)
  })
})

describe('SelectionSummaryBar UI & LocalGrid integration', () => {
  it('keeps permanent 24px footer stability across idle, ready, partial, windowed, and copy-to-clipboard with toast', async () => {
    const notifications = new NotificationService()
    const workbench = { ...workbenchFixture(), notifications } as unknown as Workbench
    const writeClipboardText = vi.fn(async () => ({ ok: true as const, value: undefined }))
    ;(window as unknown as { varia: { writeClipboardText: typeof writeClipboardText } }).varia = { writeClipboardText }

    // Idle state (<= 1 cell) + grid-qualified aria-label
    const idleMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(SelectionSummaryBar, { state: { kind: 'idle' }, label: 'Result 1' })
    }))
    expect(idleMarkup).toContain('rg-selection-bar')
    expect(idleMarkup).toContain('Select cells for summary')
    expect(idleMarkup).toContain('aria-label="Selection summary for Result 1"')

    const overflow = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(SelectionSummaryBar, { state: { kind: 'ready', stats: {
        cells: 2, scannedCells: 2, nonNull: 2, distinct: 1, distinctExact: true,
        numericCount: 2, min: '1e+308', max: '1e+308', partial: true
      } } })
    }))
    expect(overflow).toContain('Min: 1e+308')
    expect(overflow).toContain('Max: 1e+308')
    expect(overflow).toContain('calculation range')
    expect(overflow).not.toContain('Sum: 0')

    // Windowed BigQuery state
    const winMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(SelectionSummaryBar, { state: { kind: 'windowed' } })
    }))
    expect(winMarkup).toContain('Windowed')

    // Ready state + interactive click-to-copy exact raw string + toast
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(SelectionSummaryBar, {
          state: {
            kind: 'ready',
            stats: {
              cells: 4, scannedCells: 4, nonNull: 4, distinct: 3, distinctExact: true,
              numericCount: 4, sum: '9007199254740993.125', avg: '2251799813685248.28125',
              min: '1000', max: '9007199254740993.125', partial: false
            }
          }
        })
      }))
    })

    const sumBtn = container.querySelector('[data-metric="sum"]') as HTMLButtonElement
    expect(sumBtn).not.toBeNull()
    expect(formatSelectionNumericDisplay('9007199254740993.125')).toBe('9,007,199,254,740,993.125')
    expect(sumBtn.textContent).toContain('9,007,199,254,740,993.125')

    await act(async () => { sumBtn.click() })
    expect(writeClipboardText).toHaveBeenCalledWith('9007199254740993.125')
    const toasts = notifications.getSnapshot().visible
    expect(toasts.some(t => t.message.includes('Copied Sum: 9007199254740993.125'))).toBe(true)

    await act(async () => { root.unmount() })
    container.remove()
  })

  it('mounts permanent selection summary footer on full-panel LocalGrid (preset="page", fit=false)', () => {
    const workbench = workbenchFixture() as unknown as Workbench
    const markup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(LocalGrid, {
        table: { columns: [{ name: 'Metric' }, { name: 'Value', kind: 'number' }], rows: [['Rows', '10'], ['Pages', '2']] },
        label: 'Client Statistics',
        preset: 'page'
      })
    }))
    expect(markup).toContain('rg-selection-bar')
    expect(markup).toContain('Select cells for summary')
  })

  it('resets SelectionSummaryBar to idle on RESULT_UNAVAILABLE and VIEW_NOT_FOUND, and switches to windowed on REMOTE_RESULT', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('summary-reset.sql', 'SELECT 1', 'master')
    const descriptor = resultDescriptor(42, {
      index: 0,
      columns: [
        { name: 'id', dataType: 'int', sortKind: 'integer', wire: 'text', nullable: false },
        { name: 'amount', dataType: 'int', sortKind: 'integer', wire: 'text', nullable: false }
      ],
      rowsRead: 4,
      rowsStored: 4,
      rowsAvailable: 4,
      bytesStored: 128
    })
    f.results.begin(tab.id, 'q-summary-reset')
    f.resultClient.emit('q-summary-reset', { type: 'resultSet.opened', descriptor })
    await f.results.finish(tab.id, 'q-summary-reset', { summary: summaryOf([descriptor]) })

    const entry = f.results.getSnapshot()[tab.id]!.sets[0]!
    const selectionStatsSpy = vi.fn(entry.handle.selectionStats.bind(entry.handle))
    entry.handle.selectionStats = selectionStatsSpy

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f as unknown as Workbench,
          children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, onFocus: () => {} })
        }))
      })

      const bar = () => host.querySelector('.rg-selection-bar') as HTMLElement

      selectionStatsSpy.mockResolvedValueOnce({
        cells: 8, scannedCells: 8, nonNull: 8, distinct: 4, distinctExact: true,
        numericCount: 8, sum: '20', avg: '2.5', min: '1', max: '4', partial: false
      })
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(bar().dataset.state).toBe('ready') })

      selectionStatsSpy.mockRejectedValueOnce(new ResultError('RESULT_UNAVAILABLE', 'Result is no longer available'))
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(bar().dataset.state).toBe('idle') })
      expect(bar().textContent).toContain('Select cells for summary')

      selectionStatsSpy.mockResolvedValueOnce({
        cells: 8, scannedCells: 8, nonNull: 8, distinct: 4, distinctExact: true,
        numericCount: 8, sum: '20', avg: '2.5', min: '1', max: '4', partial: false
      })
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(bar().dataset.state).toBe('ready') })

      selectionStatsSpy.mockRejectedValueOnce(new ResultError('VIEW_NOT_FOUND', 'Sorted view closed'))
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(bar().dataset.state).toBe('idle') })

      selectionStatsSpy.mockRejectedValueOnce(new ResultError('REMOTE_RESULT', 'Windowed result'))
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(bar().dataset.state).toBe('windowed') })

      // ResultClient cancels old reads before the grid hears the next BigQuery revision.
      selectionStatsSpy.mockRejectedValueOnce(new DOMException('Superseded', 'AbortError'))
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      expect(bar().dataset.state).toBe('idle')
      const handle = f.resultClient.handle(descriptor.resultId)!
      const requests = selectionStatsSpy.mock.calls.length
      handle.snapshot = { ...handle.snapshot, revision: 2 }
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f as unknown as Workbench,
          children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, onFocus: () => {} })
        }))
      })
      expect(selectionStatsSpy).toHaveBeenCalledTimes(requests + 1)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      f.dispose()
    }
  })

  it('hides SelectionSummaryBar when .rg-frame is squeezed too short for header + 1 row + footer, and restores it when grown', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('summary-cramped.sql', 'SELECT 1', 'master')
    const descriptor = resultDescriptor(43, {
      index: 0,
      columns: [{ name: 'id', dataType: 'int', sortKind: 'integer', wire: 'text', nullable: false }],
      rowsRead: 5, rowsStored: 5, rowsAvailable: 5, bytesStored: 64
    })
    f.results.begin(tab.id, 'q-summary-cramped')
    f.resultClient.emit('q-summary-cramped', { type: 'resultSet.opened', descriptor })
    await f.results.finish(tab.id, 'q-summary-cramped', { summary: summaryOf([descriptor]) })
    const entry = f.results.getSnapshot()[tab.id]!.sets[0]!

    let observedCallback: (() => void) | undefined
    const OriginalRO = globalThis.ResizeObserver
    class MockRO {
      private cb: () => void
      constructor(cb: () => void) { this.cb = cb }
      observe(target: Element) { if (target.classList.contains('rg-frame')) observedCallback = this.cb }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f as unknown as Workbench,
          children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, onFocus: () => {} })
        }))
      })
      const frame = host.querySelector('.rg-frame') as HTMLElement
      const grid = host.querySelector('[role="grid"]') as HTMLElement
      expect(frame).toBeTruthy()
      expect(host.querySelector('.rg-selection-bar')).toBeTruthy()

      // Focus a summary pill before shrinking so focus recovery to the grid is also verified.
      entry.handle.selectionStats = vi.fn(async () => ({
        cells: 5, scannedCells: 5, nonNull: 5, distinct: 5, distinctExact: true,
        numericCount: 5, sum: '15', avg: '3', min: '1', max: '5', partial: false
      }))
      await act(async () => { f.results.selectAll(tab.id, entry.key) })
      await vi.waitFor(() => { expect(host.querySelector('.rg-summary-pill')).toBeTruthy() })
      const pill = host.querySelector('.rg-summary-pill') as HTMLButtonElement
      pill.focus()
      expect(document.activeElement).toBe(pill)

      let mockHeight = 36
      Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => mockHeight })
      await act(async () => { observedCallback?.() })
      expect(host.querySelector('.rg-selection-bar')).toBeNull()
      expect(document.activeElement).toBe(grid)

      mockHeight = 120
      await act(async () => { observedCallback?.() })
      expect(host.querySelector('.rg-selection-bar')).toBeTruthy()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      globalThis.ResizeObserver = OriginalRO
      f.dispose()
    }
  })

  it('leaves the summary out of a comparison whose toolbar and notices would leave its grid less than two rows', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('summary-compared.sql', 'SELECT 1', 'master')
    const sets = [0, 1].map(index => resultDescriptor(45 + index, { index, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 }))
    f.results.begin(tab.id, 'q-summary-compared')
    for (const descriptor of sets) f.resultClient.emit('q-summary-compared', { type: 'resultSet.opened', descriptor })
    await f.results.finish(tab.id, 'q-summary-compared', { summary: summaryOf(sets) })
    const [one, two] = f.results.getSnapshot()[tab.id]!.sets
    await f.compare.comparePair(tab.id, one.key, two.key, { exact: false })
    const { entry } = f.results.getSnapshot()[tab.id]!.comparisons[0]
    let notices = 0
    vi.spyOn(f.compare, 'noticeCount').mockImplementation(() => notices)
    let height = 0
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('rg-frame') ? height : 0 } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      for (notices of [0, 1, 2]) {
        const strip = () => host.querySelector('.rg-strip') ? gridLimits.stripHeight : 0
        const draw = async (to: number) => {
          height = to
          const root = createRoot(host)
          await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultGrid, { tabId: tab.id, entry, count: 3, focused: true, onFocus: () => {} }) })) })
          const drawn = { summary: !!host.querySelector('.rg-selection-bar'), strip: strip() }
          await act(async () => { root.unmount() })
          return drawn
        }
        const bars = gridLimits.comparisonBarHeight + notices * gridLimits.comparisonNoticeHeight + (await draw(1_000)).strip
        const least = bars + gridLimits.headerHeight + 2 * gridLimits.rowHeight + scrollbarSize() + gridLimits.selectionSummaryHeight
        expect((await draw(least)).summary, `${notices} notices`).toBe(true)
        expect((await draw(least - 1)).summary, `${notices} notices`).toBe(false)
      }
    } finally {
      host.remove()
      if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight)
      f.dispose()
    }
  })

  it('omits SelectionSummaryBar on a settled 0-row ResultGrid so empty/errored grids leave room for the Messages strip', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('summary-empty.sql', 'SELECT 1/0 AS boom', 'master')
    const descriptor = resultDescriptor(44, {
      index: 0,
      columns: [{ name: 'boom', dataType: 'int', sortKind: 'integer', wire: 'text', nullable: false }],
      rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, incomplete: true
    })
    f.results.begin(tab.id, 'q-summary-empty')
    f.resultClient.emit('q-summary-empty', { type: 'resultSet.opened', descriptor })
    await f.results.finish(tab.id, 'q-summary-empty', { summary: summaryOf([descriptor]) })
    const entry = f.results.getSnapshot()[tab.id]!.sets[0]!

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f as unknown as Workbench,
          children: createElement(ResultGrid, { tabId: tab.id, entry, count: 1, focused: true, onFocus: () => {} })
        }))
      })
      expect(host.querySelector('.rg-selection-bar')).toBeNull()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      f.dispose()
    }
  })
})
