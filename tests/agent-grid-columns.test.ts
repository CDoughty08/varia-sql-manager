// @vitest-environment happy-dom
// What each Agent list asks of its grid's columns: the monitors widen a column for a longer value that arrives later, and the logs'
// Message column takes the room the others leave. GridView's own tests check what it does with either (tests/grid-view.test.ts), and
// scripts/agent-jobs-smoke.mjs checks the drawn width.
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentErrorLogProbe, serverErrorLogProbe } from '../src/shared/agent/error-log'
import { agentHistoryProbe } from '../src/shared/agent/history'
import { agentJobsProbe } from '../src/shared/agent/jobs'
import { liveProbes, type LiveProbeId, type LiveProbeSpec } from '../src/shared/live/catalog'
import FleetJobActivity from '../src/renderer/src/agent/FleetJobActivity'
import JobActivityMonitor from '../src/renderer/src/agent/JobActivityMonitor'
import LogFileViewer from '../src/renderer/src/agent/LogFileViewer'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { GridViewOptions } from '../src/renderer/src/grid/GridView'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

const built = vi.hoisted(() => [] as GridViewOptions[])
vi.mock('../src/renderer/src/grid/GridView', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/grid/GridView')>()
  return { ...actual, GridView: class extends actual.GridView { constructor(options: GridViewOptions) { super(options); built.push(options) } } }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); built.length = 0 })

const jobId = '11111111-1111-1111-1111-111111111111'
/** One row of a probe's table with `values` by column id, as the live handle serves it. */
function table(probe: LiveProbeId, index: number, values: Record<string, string>): LiveTable {
  const { columns, mode } = (liveProbes[probe] as LiveProbeSpec).tables![index]!, row = columns.map(column => values[column.id] ?? '')
  const counts = { rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
  return {
    probe, index, mode,
    descriptor: { generation: 1, resultId: index + 1, index, batchNumber: 0, iteration: 0, kind: 'rows', columns: columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true })), ...counts },
    handle: {
      getSnapshot: () => counts, subscribe: () => () => {}, prefetch: () => {}, peekWindow: () => undefined, measure: async () => ({ rows: 0, widths: new Uint16Array(0) }),
      getWindow: async (first: number, count: number, o?: { colStart?: number; colEnd?: number }) => {
        const colStart = o?.colStart ?? 0, colEnd = o?.colEnd ?? columns.length, text = first === 0 && count > 0 ? row.slice(colStart, colEnd) : []
        return { first, count: text.length ? 1 : 0, colStart, colEnd, text, flags: new Uint8Array(text.length) }
      }
    }
  } as unknown as LiveTable
}

function workbench() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connections.add({ ...connectionInfo('c1'), engineEdition: 3 }, connectionOptions)
  const handles = fixture.live.handles as FakeLiveHandle[]
  const deliver = (source: string, ...tables: LiveTable[]) => {
    const handle = handles.find(item => item.spec.source === source)!
    for (const item of tables) handle.tables.set(`${item.probe}:${item.index}`, item)
    handle.set({ status: 'live', probes: Object.fromEntries(tables.map(item => [item.probe, { state: 'fresh', intervalMs: 5_000, effectiveIntervalMs: 5_000, lastSampleAt: 1 }])) } as never)
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: tables.map(item => ({ probe: item.probe, costMs: 1, effectiveIntervalMs: 5_000 })) })
  }
  return { fixture, deliver }
}
async function mount(fixture: ReturnType<typeof workbenchFixture>, document_: ComponentType<{ documentId: string }>, documentId: string) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, platform: 'win32' } as unknown as Workbench, children: createElement(document_, { documentId }) })); await settled() })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
}
const asked = (label: string) => built.filter(options => options.label === label || options.resultName === label).at(-1)
const fills = (label: string) => { const options = asked(label); return options?.fillColumn === undefined ? undefined : options.descriptor.columns![options.fillColumn]?.name }

describe('Agent lists size their columns to what arrives', () => {
  it('Job Activity Monitor widens a column for a longer value', async () => {
    const { fixture, deliver } = workbench()
    const jobs = table(agentJobsProbe, 0, { name: 'Nightly', enabled: 'Yes', status: 'Idle', jobId })
    const monitor = fixture.jobActivity.open('c1')
    deliver('agent.jobs', jobs)
    await mount(fixture, JobActivityMonitor, monitor)
    expect(asked('Jobs')).toMatchObject({ growColumns: true, pickedRows: true })
  })

  it('Fleet Job Activity Monitor widens a column for a longer value', async () => {
    const { fixture, deliver } = workbench()
    const fleet = fixture.fleetJobActivity.open()
    deliver('agent.jobs', table(agentJobsProbe, 0, { name: 'Nightly', enabled: 'Yes', status: 'Idle', jobId }))
    await mount(fixture, FleetJobActivity, fleet)
    expect(asked('Fleet Agent jobs')).toMatchObject({ growColumns: true, pickedRows: true })
  })

  it("every log's Message column takes the room the others leave", async () => {
    const { fixture, deliver } = workbench()
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true } as never } })
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 120 }], archives: true, elapsedMs: 1 } })
    const id = fixture.logViewer.open('c1')
    const history = [
      table(agentHistoryProbe, 0, { runKey: `${jobId}:12`, jobName: 'Nightly', outcome: 'Failed', started: '2026-11-22 14:00:00', message: 'The job failed.' }),
      table(agentHistoryProbe, 1, { stepInstance: '12', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Failed' }),
      table(agentHistoryProbe, 2, { jobId, name: 'Nightly' })
    ]
    deliver('agent.history', ...history)
    await mount(fixture, LogFileViewer, id)
    expect(fills('Runs')).toBe('Message')
    // The runs grid above has no size here, so its picked run is given to the service as the grid would report it.
    await act(async () => { fixture.logViewer.attachRuns(id, { subscribe: () => () => {}, getSnapshot: () => ({ activeKey: `${jobId}:12` }) } as never); await settled() })
    expect(fills('Run steps')).toBe('Message')
  })

  it("the error logs' Message column takes the room the others leave, each alone and both as one", async () => {
    const { fixture, deliver } = workbench()
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true } as never } })
    const id = fixture.logViewer.open('c1', { errorLog: 0 })
    deliver('agent.errorLog', table(agentErrorLogProbe, 0, { logKey: '0:1', logDate: '2026-11-22 14:33:00', logSource: 'Current', logType: 'Warning', logMessage: 'Agent warning line.' }))
    await mount(fixture, LogFileViewer, id)
    expect(fills('Agent log')).toBe('Message')
    await act(async () => {
      fixture.logViewer.toggleServerLog(id, 0)
      deliver('server.errorLog', table(serverErrorLogProbe, 0, { logKey: '0:1', logDate: '2026-11-22 14:30:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is ready.' }))
      await settled()
    })
    expect(fills('Error logs')).toBe('Message')
    expect(asked('Error logs')).toMatchObject({ growColumns: true })
    await act(async () => { fixture.logViewer.toggleLog(id, 0); await settled() })
    expect(fills('SQL Server log')).toBe('Message')
  })
})
