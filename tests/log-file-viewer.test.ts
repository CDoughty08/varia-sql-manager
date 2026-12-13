// @vitest-environment happy-dom
// QOL-15: Unified Log File Viewer with SQL Server Error Logs, SQL Server Agent Error Logs, and Job History,
// including SQL Server Express support, Managed Instance oldest-first notice, Log Source rail checkboxes,
// Management › SQL Server Logs commands, and Recycle SQL Server Error Log via ActionService.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { actionExecuteRequestSchema } from '../src/shared/actions/schema'
import {
  agentErrorLogsSchema, errorLogCommandEntries, serverErrorLogArgsSchema, serverErrorLogProbe, serverRecycleText, serverRecycleUnavailable
} from '../src/shared/agent/error-log'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { liveProbes } from '../src/shared/live/catalog'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { requestSchemas } from '../src/main/validation'
import LogFileViewer, { ServerRecycleDialog } from '../src/renderer/src/agent/LogFileViewer'
import type { LogViewerState } from '../src/renderer/src/agent/LogViewerService'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()) })
beforeEach(() => { window.localStorage.clear() })

const uuid = '44444444-4444-4444-8444-444444444444'
const sysadmin = { ok: true, value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true, purgeHistory: true } as never } } as const

function serverLogTableOf(rows: string[][], truncated = false): LiveTable {
  const columns = liveProbes[serverErrorLogProbe].tables![0].columns.map(col => ({ name: col.name, dataType: col.dataType }))
  const snapshot = { rowsAvailable: rows.length, rowsExpected: rows.length, state: 'complete', columns, truncated }
  return {
    handle: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number) => {
        const slice = rows.slice(first, first + count)
        return { first, count: slice.length, colStart: 0, colEnd: columns.length, text: slice.flat(), flags: new Uint8Array(slice.length * columns.length) }
      }
    },
    descriptor: { rowsAvailable: rows.length, truncated, columns }
  } as unknown as LiveTable
}

function serverRowFor(values: Record<string, string>): string[] {
  return liveProbes[serverErrorLogProbe].tables![0].columns.map(col => values[col.id] ?? '')
}

describe('SQL Server Error Logs shared schemas, gates, and commands (QOL-15)', () => {
  it('registers server.errorLog live source gated to box, Express (4), and Managed Instance (8) — excluding Azure SQL DB (5)', () => {
    expect(liveArgsSchemas['server.errorLog']).toBe(serverErrorLogArgsSchema)
    const probe = liveProbes[serverErrorLogProbe]
    expect(probe.source).toBe('server.errorLog')
    expect(probe.gates).toEqual({ minMajor: 13, editions: [1, 2, 3, 4, 8] })
    expect(probe.gates!.editions).toContain(4)
    expect(probe.gates!.editions).not.toContain(5)
    expect(probe.tables![0].columns.map(col => col.id)).toEqual(['logDate', 'logSource', 'logProcessInfo', 'logMessage', 'logKey', 'logArchive', 'logTone'])
  })

  it('extends agent.errorLogs with optional source ("agent" | "server") while preserving backward compatibility', () => {
    expect(agentErrorLogsSchema.safeParse({ connectionId: uuid, requestId: uuid }).success).toBe(true)
    expect(agentErrorLogsSchema.safeParse({ connectionId: uuid, requestId: uuid, source: 'agent' }).success).toBe(true)
    expect(agentErrorLogsSchema.safeParse({ connectionId: uuid, requestId: uuid, source: 'server' }).success).toBe(true)
    expect(agentErrorLogsSchema.safeParse({ connectionId: uuid, requestId: uuid, source: 'other' }).success).toBe(false)
  })

  it('adds recycleServerErrorLog to actions.execute only (target: server, never scripted)', () => {
    const request = { action: 'recycleServerErrorLog', connectionId: uuid, requestId: uuid, target: { kind: 'server' } }
    expect(actionExecuteRequestSchema.safeParse(request).success).toBe(true)
    expect(actionExecuteRequestSchema.safeParse({ ...request, target: { kind: 'agent' } }).success).toBe(false)
    expect(actionExecuteRequestSchema.safeParse({ ...request, target: { kind: 'server', name: 'x' } }).success).toBe(false)
    expect(requestSchemas['actions.script'].safeParse(request).success).toBe(false)
  })

  it('gates serverRecycleUnavailable strictly to box (including Express) and refuses Managed Instance and cloud', () => {
    expect(serverRecycleUnavailable({ live: true, engine: 'box', hasAgent: false })).toBeUndefined()
    expect(serverRecycleUnavailable({ live: true, engine: 'box', hasAgent: true, role: 'sysadmin' })).toBeUndefined()
    expect(serverRecycleUnavailable({ live: true, engine: 'box', hasAgent: true, role: 'operator' })).toContain('sysadmin')
    expect(serverRecycleUnavailable({ live: true, engine: 'managedInstance', hasAgent: true, role: 'sysadmin' })).toContain('Managed Instance')
    expect(serverRecycleUnavailable({ live: true, engine: 'cloud', hasAgent: false })).toContain('Azure SQL')
    expect(serverRecycleUnavailable({ live: false, engine: 'box', hasAgent: false })).toContain('Connect')
  })

  it('places View SQL Server Log and Recycle on Management › SQL Server Logs and serverErrorLog nodes', () => {
    const entries = errorLogCommandEntries()
    for (const id of ['server.viewErrorLog', 'server.recycleErrorLog'] as const) {
      expect(commandDescriptor(id).precondition).toBe(entries[id].precondition)
      const when = compileWhen(commandDescriptor(id).menus![0].when!)
      const on = (keys: Record<string, unknown>) => evaluateWhen(when, { explorerServerLost: false, explorerServerEngine: 'box', ...keys } as never)
      expect(on({ explorerNode: 'serverErrorLog' })).toBe(true)
      expect(on({ explorerNode: 'folder', explorerFolder: 'sqlServerLogs' })).toBe(true)
      expect(on({ explorerNode: 'folder', explorerFolder: 'agentErrorLogs' })).toBe(false)
      expect(on({ explorerNode: 'serverErrorLog', explorerServerLost: true })).toBe(false)
    }
    const miRecycle = evaluateWhen(compileWhen(commandDescriptor('server.recycleErrorLog').menus![0].when!),
      { explorerServerLost: false, explorerNode: 'serverErrorLog', explorerServerEngine: 'managedInstance' } as never)
    const miView = evaluateWhen(compileWhen(commandDescriptor('server.viewErrorLog').menus![0].when!),
      { explorerServerLost: false, explorerNode: 'serverErrorLog', explorerServerEngine: 'managedInstance' } as never)
    expect(miView).toBe(true)
    expect(miRecycle).toBe(false)
  })
})

describe('Unified LogFileViewer (SQL Server, Agent, Job History & Express)', () => {
  it('supports SQL Server Express (edition 4) without Agent: enables SQL Server logs, disables Agent sources, and allows Recycle', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('exp1'), server: 'localhost\\SQLEXPRESS', engineEdition: 4 })
    fixture.api.agentErrorLogs.mockResolvedValue({
      ok: true,
      value: { logs: [{ archive: 0, date: '2026-11-22T14:35:00', bytes: 8192 }, { archive: 1, date: '2026-11-20T09:15:00', bytes: 4096 }], archives: true, elapsedMs: 1 }
    })

    const id = fixture.logViewer.open('exp1', { serverLog: 0 })
    await settled()

    // Express must NOT call agent.profile or open agent.history/agent.jobs.
    expect(fixture.api.agentProfile).not.toHaveBeenCalled()
    const handles = fixture.live.handles as FakeLiveHandle[]
    expect(handles.some(h => h.spec.source === 'agent.history')).toBe(false)
    expect(handles.some(h => h.spec.source === 'agent.jobs')).toBe(false)
    const serverHandle = handles.find(h => h.spec.source === 'server.errorLog')!
    expect(serverHandle).toBeDefined()
    expect(serverHandle.spec.args).toEqual({ logs: [0], days: 7 })
    expect(fixture.api.agentErrorLogs).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'exp1', source: 'server' }))

    const entriesTable = serverLogTableOf([
      serverRowFor({ logKey: '0:2', logDate: '2026-11-22 14:36:10', logSource: 'Current', logProcessInfo: 'Logon', logMessage: 'Error: 18456, Login failed.' }),
      serverRowFor({ logKey: '0:1', logDate: '2026-11-22 14:35:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is now ready.' })
    ])
    serverHandle.tables.set(`${serverErrorLogProbe}:0`, entriesTable)

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LogFileViewer, { documentId: id }) }))
      await settled()
    })

    // Source rail checkboxes: SQL Server enabled & checked; Agent & Job History disabled.
    const rail = host.querySelector('[role="group"][aria-label="Log sources"]')!
    const boxes = [...rail.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map(box => [box.checked, box.disabled])).toEqual([[true, false], [false, true], [false, true]])
    expect(host.querySelector('[aria-label="SQL Server error logs"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="SQL Server error log"]')).not.toBeNull()
    // Header exposes Recycle SQL Server Log… on Express box, not Delete History….
    expect(host.querySelector('.document-header')?.textContent).toContain('Recycle SQL Server Log…')
    expect(host.querySelector('.document-header')?.textContent).not.toContain('Delete History…')

    // Selecting a SQL Server log entry shows ProcessInfo and message in details.
    const entriesSnapshot = { activeKey: '0:2', table: entriesTable, selection: { active: { row: 0, col: 0 } } }
    await act(async () => {
      fixture.logViewer.attachServerEntries(id, {
        subscribe: () => () => {},
        getSnapshot: () => entriesSnapshot
      } as never)
      await settled()
    })
    const details = host.querySelector('[role="region"][aria-label="SQL Server log row details"]')!
    expect(details.textContent).toContain('Logon')
    expect(details.textContent).toContain('Error: 18456, Login failed.')

    // Confirming Recycle calls recycleServerErrorLog on target: { kind: 'server' } and notifies serverRecycled.
    await act(async () => {
      fixture.logViewer.askServerRecycle(id)
    })
    expect(fixture.logViewer.get(id)?.serverRecycle).toEqual({ running: false })
    fixture.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await act(async () => {
      await fixture.logViewer.confirmServerRecycle(id)
      await settled()
    })
    expect(fixture.api.executeObjectAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'recycleServerErrorLog', connectionId: 'exp1', target: { kind: 'server' }
    }))
    expect(fixture.logViewerServerRecycled).toHaveBeenCalledWith('exp1')
    expect(fixture.logViewer.get(id)?.recycled).toBe(serverRecycleText.done)
  })

  it('merges/filters SQL Server, SQL Server Agent, and Job History together in one unified viewer on Enterprise', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('ent1'), server: 'prod-sql', engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue(sysadmin)
    fixture.api.agentErrorLogs.mockResolvedValue({
      ok: true,
      value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 512 }], archives: true, elapsedMs: 1 }
    })

    const id = fixture.logViewer.open('ent1')
    await settled()
    // Toggle on SQL Server and SQL Server Agent categories alongside Job History.
    fixture.logViewer.toggleSourceCategory(id, 'server')
    fixture.logViewer.toggleSourceCategory(id, 'agent')
    await settled()

    const handles = fixture.live.handles as FakeLiveHandle[]
    const history = handles.find(h => h.spec.source === 'agent.history')!
    const agentLog = handles.find(h => h.spec.source === 'agent.errorLog')!
    const serverLog = handles.find(h => h.spec.source === 'server.errorLog')!
    expect(history).toBeDefined()
    expect(agentLog).toBeDefined()
    expect(serverLog).toBeDefined()

    // Shared text and date filters propagate to all three live sources.
    fixture.logViewer.setText(id, 'deadlock')
    fixture.logViewer.setDays(id, 1)
    expect(history.args.at(-1)).toMatchObject({ days: 1, text: 'deadlock' })
    expect(agentLog.args.at(-1)).toMatchObject({ logs: [0], days: 1, text: 'deadlock' })
    expect(serverLog.args.at(-1)).toMatchObject({ logs: [0], days: 1, text: 'deadlock' })
  })

  it('focuses Cancel by default in ServerRecycleDialog so Enter recycles nothing', async () => {
    const confirmServerRecycle = vi.fn(), cancelServerRecycle = vi.fn()
    const workbench = { logViewer: { confirmServerRecycle, cancelServerRecycle, role: () => 'sysadmin' } } as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const state = { id: 'v2', label: 'localhost\\SQLEXPRESS', hasAgent: false, serverRecycle: { running: false } } as unknown as LogViewerState
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ServerRecycleDialog, { documentId: 'v2', state }) })))
    const dialog = document.querySelector('[role="alertdialog"]')!
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe(serverRecycleText.question)
    expect(document.activeElement?.textContent).toBe('Cancel')
    const ok = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Recycle')!
    expect(ok.className).toContain('danger')
    await act(async () => ok.click())
    expect(confirmServerRecycle).toHaveBeenCalledWith('v2')
  })

  it('disposes Agent and SQL Server error log handles when unchecked while disconnected (H4)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c1'), engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue(sysadmin)
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 512 }], archives: true, elapsedMs: 1 } })

    const id = fixture.logViewer.open('c1')
    await settled()
    fixture.logViewer.toggleSourceCategory(id, 'server')
    fixture.logViewer.toggleSourceCategory(id, 'agent')
    await settled()

    const agentHandle = fixture.logViewer.errorLogHandle(id) as unknown as FakeLiveHandle
    const serverHandle = fixture.logViewer.serverErrorLogHandle(id) as unknown as FakeLiveHandle
    expect(agentHandle).toBeDefined()
    expect(serverHandle).toBeDefined()

    // Disconnect the tab (connectionId becomes undefined).
    fixture.documents.update(id, { connectionId: undefined })
    await settled()
    expect(fixture.logViewer.get(id)?.connectionId).toBeUndefined()

    // Unchecking both logs while disconnected must still dispose both LiveHandles immediately.
    fixture.logViewer.clearLogs(id)
    fixture.logViewer.clearServerLogs(id)
    expect(agentHandle.disposed).toBe(true)
    expect(serverHandle.disposed).toBe(true)
    expect(fixture.logViewer.errorLogHandle(id)).toBeUndefined()
    expect(fixture.logViewer.serverErrorLogHandle(id)).toBeUndefined()
  })

  it('updates engine, hasAgent, and live handles cleanly when switching connections between Enterprise, Express, and Azure SQL DB (H5)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('ent'), server: 'prod-sql', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('exp'), server: 'localhost\\SQLEXPRESS', engineEdition: 4 })
    fixture.connect({ ...connectionInfo('az'), server: 'app.database.windows.net', engineEdition: 5 })
    fixture.api.agentProfile.mockResolvedValue(sysadmin)
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 512 }], archives: true, elapsedMs: 1 } })

    const id = fixture.logViewer.open('ent')
    await settled()
    const entHistory = fixture.logViewer.handle(id) as unknown as FakeLiveHandle
    expect(fixture.logViewer.get(id)).toMatchObject({ engine: 'box', hasAgent: true })
    expect(entHistory).toBeDefined()

    // Switch Enterprise -> Express: Agent handles dispose, hasAgent flips false, SQL Server Current log opens.
    fixture.documents.update(id, { connectionId: 'exp' })
    await settled()
    expect(entHistory.disposed).toBe(true)
    expect(fixture.logViewer.handle(id)).toBeUndefined()
    expect(fixture.logViewer.get(id)).toMatchObject({ engine: 'box', hasAgent: false, serverLogs: [0] })
    const expServerHandle = fixture.logViewer.serverErrorLogHandle(id) as unknown as FakeLiveHandle
    expect(expServerHandle).toBeDefined()

    // Switch Express -> Azure SQL DB: server handle disposes, engine flips cloud, serverLogs clears.
    fixture.documents.update(id, { connectionId: 'az' })
    await settled()
    expect(expServerHandle.disposed).toBe(true)
    expect(fixture.logViewer.serverErrorLogHandle(id)).toBeUndefined()
    expect(fixture.logViewer.get(id)).toMatchObject({ engine: 'cloud', hasAgent: false, serverLogs: [] })

    // Switch Azure SQL DB -> Enterprise: Agent handles re-subscribe, hasAgent flips true.
    fixture.documents.update(id, { connectionId: 'ent' })
    await settled()
    expect(fixture.logViewer.get(id)).toMatchObject({ engine: 'box', hasAgent: true })
    expect(fixture.logViewer.handle(id)).toBeDefined()
  })

  it('keeps Select logs rail and SQL Server Error Log visible when Agent history returns PERMISSION_DENIED (H2)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('sec'), server: 'prod-sql', engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: false, msdbAccess: false, purgeHistory: false } as never } })
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:35:00', bytes: 512 }], archives: true, elapsedMs: 1 } })

    const id = fixture.logViewer.open('sec', { serverLog: 0 })
    await settled()
    const historyHandle = fixture.logViewer.handle(id) as unknown as FakeLiveHandle
    historyHandle.set({
      status: 'ended',
      ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'This login has no SQL Server Agent role.', ticks: 0, elapsedMs: 1 }
    })
    const serverHandle = fixture.logViewer.serverErrorLogHandle(id) as unknown as FakeLiveHandle
    serverHandle.tables.set(`${serverErrorLogProbe}:0`, serverLogTableOf([
      serverRowFor({ logKey: '0:1', logDate: '2026-11-22 14:35:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is ready.' })
    ]))

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LogFileViewer, { documentId: id }) }))
      await settled()
    })

    // Rail and SQL Server error log pane remain mounted despite Agent PERMISSION_DENIED.
    expect(host.querySelector('[role="group"][aria-label="Log sources"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="SQL Server error log"]')).not.toBeNull()
    expect(host.querySelector('.lfv-ended')).toBeNull()
  })

  it('refuses SQL Server error logs on Azure SQL DB and surfaces unavailable probe state in serverErrorLogFailure (H3)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('az1'), server: 'app.database.windows.net', engineEdition: 5 })

    const azId = fixture.logViewer.open('az1', { serverLog: 0 })
    await settled()
    expect(fixture.logViewer.get(azId)?.serverLogs).toEqual([])
    expect(fixture.logViewer.get(azId)?.note).toContain('Azure SQL Database')
    expect(fixture.logViewer.serverErrorLogHandle(azId)).toBeUndefined()
    expect(fixture.api.agentErrorLogs).not.toHaveBeenCalled()

    // On a box server, an unavailable server.errorLog probe surfaces via serverErrorLogFailure.
    fixture.connect({ ...connectionInfo('b1'), server: 'sql2014', engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue(sysadmin)
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0 }], archives: true, elapsedMs: 1 } })
    const bId = fixture.logViewer.open('b1', { serverLog: 0 })
    await settled()
    const serverHandle = fixture.logViewer.serverErrorLogHandle(bId) as unknown as FakeLiveHandle
    serverHandle.set({
      status: 'live',
      probes: {
        [serverErrorLogProbe]: { state: 'unavailable', intervalMs: 30000, effectiveIntervalMs: 30000, reason: 'NOT_SUPPORTED', note: 'Requires SQL Server 2016 or newer.' }
      }
    })
    expect(fixture.logViewer.serverErrorLogFailure(bId)).toEqual({ code: 'NOT_SUPPORTED', message: 'Requires SQL Server 2016 or newer.' })
  })

  it('preserves SQL Server error log grid state when closing Agent error logs (M6) and refreshes server logs for non-sysadmin (L10)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('m6'), server: 'prod-sql', engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: false, msdbAccess: true, operatorRole: true, purgeHistory: false } as never } })
    fixture.api.agentErrorLogs.mockResolvedValue({ ok: true, value: { logs: [{ archive: 0, date: '2026-11-22T14:35:00', bytes: 512 }], archives: true, elapsedMs: 1 } })

    const id = fixture.logViewer.open('m6', { serverLog: 0 })
    await settled()
    const serverGridState = fixture.logViewer.gridState(id, 'serverLog')
    serverGridState.topRow = 42

    // Open then close Agent error log; serverLog grid state must remain intact.
    fixture.logViewer.toggleLog(id, 0)
    fixture.logViewer.clearLogs(id)
    expect(fixture.logViewer.gridState(id, 'serverLog')).toBe(serverGridState)
    expect(fixture.logViewer.gridState(id, 'serverLog').topRow).toBe(42)

    // Non-sysadmin refresh still refreshes SQL Server error logs.
    const callsBefore = fixture.api.agentErrorLogs.mock.calls.filter(args => args[0].source === 'server').length
    fixture.logViewer.refresh(id)
    await settled()
    const callsAfter = fixture.api.agentErrorLogs.mock.calls.filter(args => args[0].source === 'server').length
    expect(callsAfter).toBe(callsBefore + 1)
  })
})
