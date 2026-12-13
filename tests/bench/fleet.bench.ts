import { expect, it } from 'vitest'
import { computeFleetKpisFromServers, filterFleetRows, type FleetJobRow, type FleetServerState } from '../../src/shared/agent/fleet'
import { buildBoundedFleetTable, buildFleetRowRemap } from '../../src/renderer/src/agent/FleetJobActivity'
import { median, record } from './harness'

function makeFleetDataset(servers: number, perServer: number): {
  readonly slotRows: readonly (readonly FleetJobRow[])[]
  readonly rows: readonly FleetJobRow[]
  readonly serverStates: readonly FleetServerState[]
} {
  const slotRows: FleetJobRow[][] = []
  const rows: FleetJobRow[] = []
  const serverStates: FleetServerState[] = []
  for (let s = 0; s < servers; s++) {
    const connectionId = `conn-${s}`
    const slice: FleetJobRow[] = []
    let runningCount = 0
    let failedCount = 0
    let disabledCount = 0
    for (let j = 0; j < perServer; j++) {
      const enabled = j % 10 === 0 ? 'No' : 'Yes'
      const status = j % 50 === 0 ? 'Executing' : 'Idle'
      const lastOutcome = j % 20 === 0 ? 'Failed' : 'Succeeded'
      const tone = status === 'Executing' ? 'running' : lastOutcome === 'Failed' ? 'error' : enabled === 'No' ? 'muted' : ''
      if (status === 'Executing') runningCount++
      if (lastOutcome === 'Failed') failedCount++
      if (enabled === 'No') disabledCount++
      const jobId = `00000000-0000-4000-8000-${String(s * 10_000 + j + 1).padStart(12, '0')}`
      const row: FleetJobRow = {
        rowKey: `${connectionId}:${jobId}`,
        connectionId,
        serverLabel: `SQL-${s}`,
        jobId,
        name: `Nightly ETL Job ${s}-${j}`,
        enabled,
        status,
        step: '',
        lastOutcome,
        lastRun: '2026-12-01 02:00:00',
        elapsed: '',
        nextRun: '2026-12-02 02:00:00',
        category: 'ETL',
        runnable: 'Yes',
        scheduled: 'Yes',
        owner: 'sa',
        created: '2025-01-01',
        tone
      }
      slice.push(row)
      rows.push(row)
    }
    slotRows.push(slice)
    serverStates.push({
      connectionId,
      server: `sql${s}.corp`,
      label: `SQL-${s}`,
      linux: false,
      status: 'live',
      availability: 'running',
      jobCount: perServer,
      runningCount,
      failedCount,
      disabledCount,
      truncated: false
    })
  }
  return { slotRows, rows, serverStates }
}

function measureMedianMs(fn: () => unknown, runs = 11): number {
  fn() // warm-up
  const samples: number[] = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  return median(samples)
}

it('measures Fleet multi-slot merge, bounded table build, rowKey remap and search keystroke at 16x700, 16x5000 and 24x5000', () => {
  for (const [servers, perServer] of [[16, 700], [16, 5000], [24, 5000]] as const) {
    const { slotRows, rows, serverStates } = makeFleetDataset(servers, perServer)
    const label = `${servers}x${perServer}`

    // Actual multi-slot array merge loop matching FleetJobActivityService.rebuild() + O(servers) KPIs + filterFleetRows.
    const mergeMs = measureMedianMs(() => {
      const merged: FleetJobRow[] = []
      for (let s = 0; s < slotRows.length; s++) {
        const slice = slotRows[s]!
        for (let i = 0; i < slice.length; i++) merged.push(slice[i]!)
      }
      const filtered = filterFleetRows(merged, { view: 'all', serverIds: [], outcome: '', text: '' })
      const kpis = computeFleetKpisFromServers(serverStates)
      return filtered.length + kpis.serversActive
    })

    // Bounded Fleet table build (capped at 10,000 displayed rows BEFORE mapping cells).
    let bounded = buildBoundedFleetTable(rows)
    const tableMs = measureMedianMs(() => {
      bounded = buildBoundedFleetTable(rows)
      return bounded.bound.rows.length
    })
    expect(bounded.displayedRows.length).toBeLessThanOrEqual(10_000)
    expect(bounded.hiddenRows).toBe(rows.length - bounded.displayedRows.length)

    // Key-based selection remap over the bounded displayed rows (<= 10,000).
    const remapMs = measureMedianMs(() => {
      const mapRow = buildFleetRowRemap(bounded.displayedRows, r => r, bounded.displayedRows, r => r, false)
      return mapRow(0) + mapRow(bounded.displayedRows.length - 1)
    })

    // Search keystroke across all merged rows.
    const searchMs = measureMedianMs(() => {
      return filterFleetRows(rows, { view: 'all', serverIds: [], outcome: '', text: 'job 15-499' }).length
    })

    record(
      { id: `node.fleet.${label}.mergeMs`, value: mergeMs, unit: 'ms', detail: `${rows.length.toLocaleString('en-US')} rows across ${servers} slots` },
      { id: `node.fleet.${label}.tableBoundMs`, value: tableMs, unit: 'ms', detail: `${bounded.displayedRows.length} shown, ${bounded.hiddenRows} hidden` },
      { id: `node.fleet.${label}.remapMs`, value: remapMs, unit: 'ms', detail: `${bounded.displayedRows.length} rows` },
      { id: `node.fleet.${label}.searchMs`, value: searchMs, unit: 'ms', detail: `${rows.length.toLocaleString('en-US')} rows` }
    )
  }
})
