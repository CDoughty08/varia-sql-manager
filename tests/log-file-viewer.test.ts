// @vitest-environment happy-dom
// QOL-15: Unified Log File Viewer with SQL Server Error Logs, SQL Server Agent Error Logs, and Job History,
// including SQL Server Express support, Managed Instance oldest-first notice, Log Source rail checkboxes,
// Management › SQL Server Logs commands, and Recycle SQL Server Error Log via ActionService.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { actionExecuteRequestSchema } from '../src/shared/actions/schema'
import {
  agentErrorLogProbe, agentErrorLogsSchema, errorLogCommandEntries, serverErrorLogArgsSchema, serverErrorLogProbe, serverRecycleText, serverRecycleUnavailable
} from '../src/shared/agent/error-log'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { liveProbes } from '../src/shared/live/catalog'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { localTableLimits } from '../src/shared/results/local-table'
import { requestSchemas } from '../src/main/validation'
import LogFileViewer, { mergeErrorLogRows, ServerRecycleDialog } from '../src/renderer/src/agent/LogFileViewer'
import type { LogViewerState } from '../src/renderer/src/agent/LogViewerService'
import { agentContribution } from '../src/renderer/src/contributions/agent'
import type { CommandHandler } from '../src/renderer/src/core/commands'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ExplorerTree from '../src/renderer/src/explorer/ExplorerTree'
import { localDescriptor } from '../src/renderer/src/grid/local-source'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, documentToast, readyBackend, workbenchFixture } from './fixtures/workbench'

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

function agentLogTableOf(rows: string[][], truncated = false): LiveTable {
  const columns = liveProbes[agentErrorLogProbe].tables![0].columns.map(col => ({ name: col.name, dataType: col.dataType }))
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

function agentRowFor(values: Record<string, string>): string[] {
  return liveProbes[agentErrorLogProbe].tables![0].columns.map(col => values[col.id] ?? '')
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
    // Express runs no Agent: the Recycle menu still shows, its Agent item saying why it waits, and Delete History… does not.
    await act(async () => host.querySelector<HTMLButtonElement>('.document-header button[aria-label="Recycle"]')!.click())
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Recycle"] [role="menuitem"]')]
    expect(items.map(item => [item.textContent, item.disabled, item.title])).toEqual([
      ['Agent Log…', true, 'SQL Server Agent does not run on this server.'], ['SQL Server Log…', false, serverRecycleText.title]])
    await act(async () => items[1]!.click())
    expect(fixture.logViewer.get(id)?.serverRecycle).toEqual({ running: false })
    await act(async () => fixture.logViewer.cancelServerRecycle(id))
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

    // The old rows stay visible while the new SQL read waits for its next slot.
    await act(async () => {
      fixture.logViewer.setText(id, 'NoSuchLine')
      serverHandle.set({ status: 'live' })
      serverHandle.argsWait(serverErrorLogProbe, true)
    })
    expect(host.querySelector('[aria-label="SQL Server error log"] .lfv-filtering[role="status"]')?.textContent).toContain('Filtering…')
    expect(host.textContent).not.toContain('No log rows match the filters')
    // The old selected row can outlive the grid until its next selection notification.
    await act(async () => {
      serverHandle.tables.set(`${serverErrorLogProbe}:0`, serverLogTableOf([]))
      serverHandle.argsWait(serverErrorLogProbe, false)
      await settled()
    })
    expect(host.textContent).not.toContain('Filtering…')
    expect(host.textContent).toContain('No log rows match the filters')
    expect(host.querySelector('[aria-label="SQL Server log row details"]')).toBeNull()
    expect(serverHandle.disposed).toBe(false)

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
    expect(documentToast(fixture.notifications, id)).toContain(serverRecycleText.done)
  })

  it('merges checked SQL Server and Agent error logs newest-first into one unified grid with one details pane and shares filters with Job History', async () => {
    // Pure merge helper interleaves SQL Server and Agent rows newest-first by Date and enforces cap.
    const mergedUnit = mergeErrorLogRows(
      [
        { key: 'server:0:2', date: '2026-11-22 14:36:10', log: 'SQL Server · Current', source: 'Logon', message: 'Login failed.' },
        { key: 'server:0:1', date: '2026-11-22 14:30:00', log: 'SQL Server · Current', source: 'Server', message: 'SQL Server is ready.' }
      ],
      [
        { key: 'agent:0:1', date: '2026-11-22 14:33:00', log: 'Agent · Current', source: 'Error', message: 'Step 2 failed.' }
      ],
      2
    )
    expect(mergedUnit.truncated).toBe(true)
    expect(mergedUnit.entries.map(e => `${e.origin}:${e.date}`)).toEqual(['server:2026-11-22 14:36:10', 'agent:2026-11-22 14:33:00'])
    expect(mergedUnit.table.columns.map(c => c.name)).toEqual(['Date', 'Log', 'Source', 'Message', 'Tone'])
    expect(mergedUnit.table.columns[4].role).toBe('tone')
    expect(localDescriptor(mergedUnit.table).columns[4].role).toBe('tone')
    expect(mergedUnit.table.rows).toEqual([
      ['2026-11-22 14:36:10', 'SQL Server · Current', 'Logon', 'Login failed.', null],
      ['2026-11-22 14:33:00', 'Agent · Current', 'Error', 'Step 2 failed.', null]
    ])

    // Mixed 'T' and ' ' timestamps sort chronologically, tones are preserved, and MI oldestFirst slices the oldest cap rows.
    const mixedAndMi = mergeErrorLogRows(
      [
        { key: 'server:0:2', date: '2026-11-22T14:35:00', log: 'SQL Server · Current', source: 'Logon', message: 'ISO T middle', tone: 'warning' },
        { key: 'server:0:1', date: '2026-11-22 14:30:00', log: 'SQL Server · Current', source: 'Server', message: 'Oldest row' }
      ],
      [
        { key: 'agent:0:1', date: '2026-11-22 14:36:00', log: 'Agent · Current', source: 'Error', message: 'Space newest', tone: 'error' }
      ],
      2,
      true
    )
    expect(mixedAndMi.truncated).toBe(true)
    expect(mixedAndMi.entries.map(e => e.message)).toEqual(['ISO T middle', 'Oldest row'])
    expect(mixedAndMi.table.rows.map(r => r[4])).toEqual(['warning', null])

    const mixedNewest = mergeErrorLogRows(
      [
        { key: 'server:0:2', date: '2026-11-22T14:35:00', log: 'SQL Server · Current', source: 'Logon', message: 'ISO T middle', tone: 'warning' },
        { key: 'server:0:1', date: '2026-11-22 14:30:00', log: 'SQL Server · Current', source: 'Server', message: 'Oldest row' }
      ],
      [
        { key: 'agent:0:1', date: '2026-11-22 14:36:00', log: 'Agent · Current', source: 'Error', message: 'Space newest', tone: 'error' }
      ],
      10,
      false
    )
    expect(mixedNewest.truncated).toBe(false)
    expect(mixedNewest.entries.map(e => e.message)).toEqual(['Space newest', 'ISO T middle', 'Oldest row'])
    expect(mixedNewest.table.rows.map(r => r[4])).toEqual(['error', 'warning', null])

    // Character-budget truncation (localTableLimits.textChars) sets truncated = true so boundTable never drops rows silently.
    const bigMsg = 'x'.repeat(localTableLimits.cellChars)
    const manyBig = Array.from({ length: Math.ceil(localTableLimits.textChars / localTableLimits.cellChars) + 2 }, (_, i) => ({
      key: `server:0:${i}`, date: '2026-11-22 14:30:00', log: 'SQL Server · Current', source: 'Server', message: bigMsg
    }))
    const charCapped = mergeErrorLogRows(manyBig, [], 10_000, false)
    expect(charCapped.truncated).toBe(true)
    expect(charCapped.entries.length).toBeLessThan(manyBig.length)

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

    serverLog.tables.set(`${serverErrorLogProbe}:0`, serverLogTableOf([
      serverRowFor({ logKey: '0:2', logDate: '2026-11-22 14:36:10', logSource: 'Current', logProcessInfo: 'Logon', logMessage: 'Login failed.' }),
      serverRowFor({ logKey: '0:1', logDate: '2026-11-22 14:30:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is ready.' })
    ]))
    agentLog.tables.set(`${agentErrorLogProbe}:0`, agentLogTableOf([
      agentRowFor({ logKey: '0:1', logDate: '2026-11-22 14:33:00', logSource: 'Current', logType: 'Error', logMessage: 'Step 2 failed.' })
    ]))

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LogFileViewer, { documentId: id }) }))
      await settled()
    })

    // Both error log sources render as ONE unified merged section (not two stacked ServerLogPane + ErrorLogPane).
    expect(host.querySelector('[aria-label="SQL Server and Agent error logs"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="SQL Server error log"]')).toBeNull()
    expect(host.querySelector('[aria-label="SQL Server Agent error log"]')).toBeNull()
    expect(host.querySelector('[aria-label="SQL Server log row details"]')).toBeNull()
    expect(host.querySelector('[aria-label^="Error logs"]')).not.toBeNull()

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

  it('handles MergedLogPane tones, key-stable selection on live prepend, partial failure vs bothFailed, header pill, empty state, and window-widening refresh', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()
    fixture.connect({ ...connectionInfo('m1'), server: 'prod-sql', engineEdition: 3 })
    fixture.api.agentProfile.mockResolvedValue(sysadmin)
    fixture.api.agentErrorLogs.mockResolvedValue({
      ok: true,
      value: { logs: [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 512 }, { archive: 1, date: '2026-11-20T09:00:00', bytes: 256 }], archives: true, elapsedMs: 1 }
    })

    // Open on SQL Server Current only (no Job History), then toggle Agent Current on -> merged mode with no jobs.
    const id = fixture.logViewer.open('m1', { serverLog: 0 })
    await settled()
    fixture.logViewer.toggleLog(id, 0)
    await settled()

    const handles = fixture.live.handles as FakeLiveHandle[]
    const serverHandle = handles.find(h => h.spec.source === 'server.errorLog')!
    const agentHandle = handles.find(h => h.spec.source === 'agent.errorLog')!

    // M2: Checking Archive #1 and widening days (1 -> 7 -> all) sends { refresh: true } on server.errorLog.
    const setArgsSpy = vi.spyOn(serverHandle, 'setArgs')
    fixture.logViewer.toggleServerLog(id, 1)
    fixture.logViewer.setDays(id, 1)
    setArgsSpy.mockClear()
    fixture.logViewer.setDays(id, 7)
    expect(setArgsSpy).toHaveBeenLastCalledWith({ logs: [0, 1], days: 7 }, { refresh: true })
    setArgsSpy.mockClear()
    fixture.logViewer.setDays(id, undefined)
    expect(setArgsSpy).toHaveBeenLastCalledWith({ logs: [0, 1] }, { refresh: true })
    fixture.logViewer.toggleServerLog(id, 1)

    // M3: Before tables arrive, no premature empty state flash or duplicate .rg-overlay is rendered.
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LogFileViewer, { documentId: id }) }))
      await settled()
    })
    expect(host.querySelector('.lfv-empty')).toBeNull()
    expect(host.querySelector('.rg-overlay')).toBeNull()

    // Deliver empty tables -> exactly ONE EmptyState and NO .rg-overlay.
    serverHandle.tables.set(`${serverErrorLogProbe}:0`, serverLogTableOf([]))
    agentHandle.tables.set(`${agentErrorLogProbe}:0`, agentLogTableOf([]))
    await act(async () => {
      serverHandle.set({ status: 'live', probes: { [serverErrorLogProbe]: { state: 'fresh', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() } } })
      agentHandle.set({ status: 'live', probes: { [agentErrorLogProbe]: { state: 'fresh', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() } } })
      await settled()
    })
    expect(host.querySelectorAll('.lfv-empty')).toHaveLength(1)
    expect(host.querySelector('.rg-overlay')).toBeNull()

    // A merged view can finish one source while the other still shows rows from the previous filter.
    await act(async () => {
      fixture.logViewer.setText(id, 'login')
      serverHandle.argsWait(serverErrorLogProbe, true)
      agentHandle.argsWait(agentErrorLogProbe, true)
    })
    expect(host.querySelector('.lfv-empty')).toBeNull()
    expect(host.textContent).toContain('Filtering…')
    await act(async () => { serverHandle.argsWait(serverErrorLogProbe, false) })
    expect(host.textContent).toContain('Filtering…')
    await act(async () => { agentHandle.argsWait(agentErrorLogProbe, false) })
    expect(host.textContent).not.toContain('Filtering…')
    expect(host.querySelectorAll('.lfv-empty')).toHaveLength(1)
    await act(async () => { fixture.logViewer.setText(id, '') })

    // Deliver toned rows from both sources and select row 1 (Agent warning line) -> details pane displays its content.
    const serverTable1 = serverLogTableOf([
      serverRowFor({ logKey: '0:2', logDate: '2026-11-22 14:36:10', logSource: 'Current', logProcessInfo: 'Logon', logMessage: 'Login failed for user sa.', logTone: 'error' }),
      serverRowFor({ logKey: '0:1', logDate: '2026-11-22 14:30:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is ready.' })
    ])
    const agentTable1 = agentLogTableOf([
      agentRowFor({ logKey: '0:1', logDate: '2026-11-22 14:33:00', logSource: 'Current', logType: 'Warning', logMessage: 'Agent warning line.', logTone: 'warning' })
    ])
    const agentGetWindowSpy = vi.spyOn(agentTable1.handle, 'getWindow')
    serverHandle.tables.set(`${serverErrorLogProbe}:0`, serverTable1)
    agentHandle.tables.set(`${agentErrorLogProbe}:0`, agentTable1)
    await act(async () => {
      serverHandle.set({ status: 'live', probes: { [serverErrorLogProbe]: { state: 'fresh', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() } } })
      agentHandle.set({ status: 'live', probes: { [agentErrorLogProbe]: { state: 'fresh', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() } } })
      await settled()
    })
    // Trigger selection on row 1 (Agent warning line at 14:33:00) via keyboard navigation on the merged grid.
    const gridEl = host.querySelector<HTMLElement>('[role="grid"][aria-label^="Error logs"]')!
    expect(gridEl).not.toBeNull()
    await act(async () => {
      gridEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await settled()
    })
    const detailsBefore = host.querySelector('[role="region"][aria-label="Log row details"]')
    expect(detailsBefore?.textContent).toContain('Agent warning line.')
    const agentReadsAfterFirst = agentGetWindowSpy.mock.calls.length

    // Prepend a newer SQL Server row on next tick (agentTable reference unchanged):
    // L1: agentTable1.handle.getWindow is NOT called again; H4: selection stays locked on 'Agent warning line.'!
    const serverTable2 = serverLogTableOf([
      serverRowFor({ logKey: '0:3', logDate: '2026-11-22 14:40:00', logSource: 'Current', logProcessInfo: 'spid55', logMessage: 'Brand new server line.', logTone: 'error' }),
      serverRowFor({ logKey: '0:2', logDate: '2026-11-22 14:36:10', logSource: 'Current', logProcessInfo: 'Logon', logMessage: 'Login failed for user sa.', logTone: 'error' }),
      serverRowFor({ logKey: '0:1', logDate: '2026-11-22 14:30:00', logSource: 'Current', logProcessInfo: 'Server', logMessage: 'SQL Server is ready.' })
    ])
    serverHandle.tables.set(`${serverErrorLogProbe}:0`, serverTable2)
    await act(async () => {
      serverHandle.set({ status: 'live', probes: { [serverErrorLogProbe]: { state: 'fresh', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() } } })
      await settled()
    })
    expect(agentGetWindowSpy.mock.calls.length).toBe(agentReadsAfterFirst)
    expect(host.querySelector('[role="region"][aria-label="Log row details"]')?.textContent).toContain('Agent warning line.')

    // M5: Header StaleBadge reflects a degraded error-log probe in merged mode (even though agentHistoryProbe is healthy).
    await act(async () => {
      agentHandle.set({
        status: 'live',
        probes: { [agentErrorLogProbe]: { state: 'failing', intervalMs: 30_000, effectiveIntervalMs: 30_000, lastSampleAt: Date.now() - 60_000, error: { probe: agentErrorLogProbe, code: 'PERMISSION_DENIED', message: 'Agent log access denied.', retryInMs: 30_000, terminal: true } } }
      })
      await settled()
    })
    // H3 + M5: Partial failure keeps SQL Server rows alive, clears failed Agent rows, attributes source, and offers Retry.
    const partialNote = host.querySelector('.lfv-mergedlog .lfv-note[role="status"]')
    expect(partialNote?.textContent).toContain('SQL Server Agent error log: Agent log access denied.')
    expect(partialNote?.querySelector('button')?.textContent).toBe('Retry')
    expect(host.querySelector('.document-header')?.textContent).toContain('Stale')

    // H4 + M5: When BOTH fail, InlineError combines both distinct messages and the details pane is hidden.
    await act(async () => {
      serverHandle.set({
        status: 'ended',
        ended: { ended: 'failed', code: 'SQL_ERROR', message: 'Server log read timed out.', ticks: 1, elapsedMs: 1 }
      })
      await settled()
    })
    const mergedSection = host.querySelector('.lfv-mergedlog')!
    expect(mergedSection.textContent).toContain('SQL Server error log: Server log read timed out.')
    expect(mergedSection.textContent).toContain('SQL Server Agent error log: Agent log access denied.')
    expect(mergedSection.querySelector('[role="region"][aria-label="Log row details"]')).toBeNull()

    // M5: serverErrorLogFailure fallback message mentions SQL Server error log (never "history").
    serverHandle.set({ status: 'ended', ended: { ended: 'failed', ticks: 0, elapsedMs: 1 } as never })
    expect(fixture.logViewer.serverErrorLogFailure(id)?.message).toContain('SQL Server error log')
    expect(fixture.logViewer.serverErrorLogFailure(id)?.message).not.toContain('history')

    // L1: Closing either log clears the mergedLog grid state.
    const mergedStateBefore = fixture.logViewer.gridState(id, 'mergedLog')
    mergedStateBefore.topRow = 9
    fixture.logViewer.clearLogs(id)
    expect(fixture.logViewer.gridState(id, 'mergedLog').topRow).toBe(0)
  })
})

describe('SQL Server Error Log command handlers, double-click, and Explorer relist (QOL-15)', () => {
  it('runs server.viewErrorLog and server.recycleErrorLog through CommandService across box, managedInstance, and cloud nodes', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()
    fixture.connect({ ...connectionInfo('box1'), server: 'sql-box', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('mi1'), server: 'sql-mi.database.windows.net', engineEdition: 8 })
    fixture.connect({ ...connectionInfo('az1'), server: 'sql-db.database.windows.net', engineEdition: 5 })

    const openSpy = vi.spyOn(fixture.logViewer, 'open').mockImplementation(() => 'doc-mock')
    const askRecycleSpy = vi.spyOn(fixture.logViewer, 'askServerRecycle').mockImplementation(() => {})

    const makeTarget = (connectionId: string, engine: 'box' | 'managedInstance' | 'cloud', kind: 'serverErrorLog' | 'folder', archive = '1') => {
      const node: ExplorerMenuNode = {
        id: 1,
        connectionId,
        engine,
        lost: false,
        label: kind === 'serverErrorLog' ? `Archive #${archive}` : 'SQL Server logs',
        ...kind === 'serverErrorLog' ? { kind: 'serverErrorLog' as const } : { kind: 'folder' as const, folder: 'sqlServerLogs' as const },
        ref: kind === 'serverErrorLog'
          ? { type: 'object' as const, object: { kind: 'serverErrorLog' as const, name: archive } }
          : { type: 'folder' as const, owner: { kind: 'server' as const }, folder: 'sqlServerLogs' as const }
      }
      return { target: { kind: 'explorer' as const, node } }
    }

    // server.viewErrorLog through CommandService: reads archive number off serverErrorLog node on box and MI; defaults to 0 on folder; disables cloud.
    expect(await fixture.commands.execute('server.viewErrorLog', makeTarget('box1', 'box', 'serverErrorLog', '1'), 'menu')).toBe(true)
    expect(openSpy).toHaveBeenLastCalledWith('box1', { serverLog: 1 })

    expect(await fixture.commands.execute('server.viewErrorLog', makeTarget('box1', 'box', 'folder'), 'menu')).toBe(true)
    expect(openSpy).toHaveBeenLastCalledWith('box1', { serverLog: 0 })

    expect(await fixture.commands.execute('server.viewErrorLog', makeTarget('mi1', 'managedInstance', 'serverErrorLog', '2'), 'menu')).toBe(true)
    expect(openSpy).toHaveBeenLastCalledWith('mi1', { serverLog: 2 })

    openSpy.mockClear()
    expect(fixture.commands.isEnabled('server.viewErrorLog', makeTarget('az1', 'cloud', 'serverErrorLog', '0'))).toBe(false)
    expect(await fixture.commands.execute('server.viewErrorLog', makeTarget('az1', 'cloud', 'serverErrorLog', '0'), 'menu')).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()

    // server.recycleErrorLog through CommandService: box opens recycle confirmation; MI and cloud are disabled; active viewer calls askServerRecycle.
    openSpy.mockClear()
    expect(await fixture.commands.execute('server.recycleErrorLog', makeTarget('box1', 'box', 'serverErrorLog', '1'), 'menu')).toBe(true)
    expect(openSpy).toHaveBeenLastCalledWith('box1', { serverLog: 0, recycleServer: true })

    openSpy.mockClear()
    expect(fixture.commands.isEnabled('server.recycleErrorLog', makeTarget('mi1', 'managedInstance', 'serverErrorLog', '0'))).toBe(false)
    expect(await fixture.commands.execute('server.recycleErrorLog', makeTarget('mi1', 'managedInstance', 'serverErrorLog', '0'), 'menu')).toBe(false)
    expect(fixture.commands.isEnabled('server.recycleErrorLog', makeTarget('az1', 'cloud', 'serverErrorLog', '0'))).toBe(false)
    expect(await fixture.commands.execute('server.recycleErrorLog', makeTarget('az1', 'cloud', 'serverErrorLog', '0'), 'menu')).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()

    // Active Log File Viewer tabId routes server.recycleErrorLog directly to askServerRecycle.
    vi.spyOn(fixture.logViewer, 'get').mockReturnValue({ id: 'lv1' } as never)
    vi.spyOn(fixture.logViewer, 'canServerRecycle').mockReturnValue(true)
    expect(await fixture.commands.execute('server.recycleErrorLog', { tabId: 'lv1' }, 'toolbar')).toBe(true)
    expect(askRecycleSpy).toHaveBeenCalledWith('lv1')

    // Also exercise withFilteredServer's own run-time refusals directly (when run is invoked with a cloud/MI node).
    const handlers = new Map<string, CommandHandler>()
    const reportError = vi.fn()
    const reg = agentContribution({
      ...fixture as unknown as Workbench,
      commands: { register: (id: string, handler: CommandHandler) => { handlers.set(id, handler); return { dispose: () => {} } }, reportError } as unknown as Workbench['commands']
    })
    cleanups.push(() => reg.dispose())
    openSpy.mockClear()
    await handlers.get('server.viewErrorLog')!.run(makeTarget('az1', 'cloud', 'serverErrorLog', '0'))
    expect(openSpy).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenLastCalledWith('SQL Server error logs are not available on Azure SQL Database.')
    await handlers.get('server.recycleErrorLog')!.run(makeTarget('mi1', 'managedInstance', 'serverErrorLog', '0'))
    expect(openSpy).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenLastCalledWith('Recycle SQL Server Error Log is available only on box SQL Server.')
  })

  it('refuses palette server.viewErrorLog and server.recycleErrorLog via withFilteredServer when only cloud or MI connections exist', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()
    fixture.connect({ ...connectionInfo('az1'), server: 'sql-db.database.windows.net', engineEdition: 5 })

    const openSpy = vi.spyOn(fixture.logViewer, 'open').mockImplementation(() => 'doc-mi')
    const handlers = new Map<string, CommandHandler>()
    const reportError = vi.fn()
    const reg = agentContribution({
      ...fixture as unknown as Workbench,
      commands: { register: (id: string, handler: CommandHandler) => { handlers.set(id, handler); return { dispose: () => {} } }, reportError } as unknown as Workbench['commands']
    })
    cleanups.push(() => reg.dispose())

    // CommandService disables both commands when only Azure SQL DB is connected, and run() itself reports the refusal.
    expect(fixture.commands.isEnabled('server.viewErrorLog')).toBe(false)
    expect(fixture.commands.isEnabled('server.recycleErrorLog')).toBe(false)
    await handlers.get('server.viewErrorLog')!.run(undefined)
    expect(openSpy).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenLastCalledWith('SQL Server error logs are not available on Azure SQL Database.')

    // Adding Managed Instance enables palette viewErrorLog (single non-cloud choice) while still refusing recycleErrorLog.
    fixture.connect({ ...connectionInfo('mi1'), server: 'sql-mi.database.windows.net', engineEdition: 8 })
    expect(await fixture.commands.execute('server.viewErrorLog', undefined, 'palette')).toBe(true)
    expect(openSpy).toHaveBeenLastCalledWith('mi1', { serverLog: 0 })

    openSpy.mockClear()
    reportError.mockClear()
    expect(fixture.commands.isEnabled('server.recycleErrorLog')).toBe(false)
    await handlers.get('server.recycleErrorLog')!.run(undefined)
    expect(openSpy).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenLastCalledWith('Recycle SQL Server Error Log is available only on box SQL Server.')
  })

  it('double-clicking serverErrorLog and agentErrorLog rows in ExplorerTree opens the viewer on that archive', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()
    fixture.api.explorerChildren.mockImplementation(async params => {
      const node = params.node
      if (node.type === 'object' && node.object.kind === 'server') {
        return {
          ok: true,
          value: {
            nodes: [
              { ref: { type: 'folder', owner: { kind: 'server' }, folder: 'management' }, label: 'Management', icon: 'folder', hasChildren: true },
              { ref: { type: 'object', object: { kind: 'agent' } }, label: 'SQL Server Agent', icon: 'agent', hasChildren: true }
            ],
            total: 2, elapsedMs: 1
          }
        }
      }
      if (node.type === 'folder' && node.folder === 'management') {
        return { ok: true, value: { nodes: [{ ref: { type: 'folder', owner: { kind: 'server' }, folder: 'sqlServerLogs' }, label: 'SQL Server logs', icon: 'folder', hasChildren: true }], total: 1, elapsedMs: 1 } }
      }
      if (node.type === 'folder' && node.folder === 'sqlServerLogs') {
        return { ok: true, value: { nodes: [{ ref: { type: 'object', object: { kind: 'serverErrorLog', name: '1' } }, label: 'Archive #1 - 2026-11-10 08:00', icon: 'output', hasChildren: false }], total: 1, elapsedMs: 1 } }
      }
      if (node.type === 'object' && node.object.kind === 'agent') {
        return { ok: true, value: { nodes: [{ ref: { type: 'folder', owner: { kind: 'agent' }, folder: 'agentErrorLogs' }, label: 'Error Logs', icon: 'folder', hasChildren: true }], total: 1, elapsedMs: 1 } }
      }
      if (node.type === 'folder' && node.folder === 'agentErrorLogs') {
        return { ok: true, value: { nodes: [{ ref: { type: 'object', object: { kind: 'agentErrorLog', name: '2' } }, label: 'Archive #2 - 2026-11-05 09:00', icon: 'output', hasChildren: false }], total: 1, elapsedMs: 1 } }
      }
      return { ok: true, value: { nodes: [], total: 0, elapsedMs: 1 } }
    })

    fixture.connect({ ...connectionInfo('c1'), server: 'sql-box', engineEdition: 3 })
    await settled()
    // Expand Management -> SQL Server Logs and SQL Server Agent -> Error Logs.
    const expandByLabel = async (label: string) => {
      const row = fixture.explorer.settle().rows.nodes.find(item => item?.label === label)
      expect(row, label).toBeDefined()
      fixture.explorer.toggle(row!.id)
      await settled()
    }
    await expandByLabel('Management')
    await expandByLabel('SQL Server logs')
    await expandByLabel('SQL Server Agent')
    await expandByLabel('Error Logs')

    const openSpy = vi.spyOn(fixture.logViewer, 'open').mockImplementation(() => 'doc-dbl')
    const peek = { armed: new SnapshotStore(false), pointer: vi.fn(), cancelHover: vi.fn(), getSnapshot: () => ({}), subscribe: () => () => {}, close: vi.fn() }
    const renderer = {
      ...fixture,
      platform: 'win32',
      explorerStatus: new SnapshotStore({ servers: new Map() }),
      agentTree: new SnapshotStore({}),
      peek,
      searchDetails: new SnapshotStore({ hidden: true, size: 30 }),
      serverDrop: { start: vi.fn(), end: vi.fn() },
      theme: { ...fixture.theme, getSnapshot: () => fixture.theme.state, subscribe: () => () => {}, accent: () => undefined }
    } as unknown as Workbench
    const host = document.createElement('div')
    host.style.height = '600px'
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: renderer, children: createElement(ExplorerTree, {}) }))
      await settled()
    })
    const treeEl = host.querySelector<HTMLDivElement>('[data-explorer-tree]')!
    Object.defineProperty(treeEl, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(treeEl, 'clientWidth', { configurable: true, value: 300 })
    await act(async () => { treeEl.dispatchEvent(new Event('scroll')); await settled() })

    const serverLogRow = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(el => el.textContent?.includes('Archive #1 - 2026-11-10 08:00'))!
    expect(serverLogRow).toBeDefined()
    await act(async () => {
      serverLogRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await settled()
    })
    expect(openSpy).toHaveBeenLastCalledWith('c1', { serverLog: 1 })

    const agentLogRow = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(el => el.textContent?.includes('Archive #2 - 2026-11-05 09:00'))!
    expect(agentLogRow).toBeDefined()
    await act(async () => {
      agentLogRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await settled()
    })
    expect(openSpy).toHaveBeenLastCalledWith('c1', { errorLog: 2 })

    // Verify explorer.folderNode + reconcile finds and relists Management › SQL Server Logs (the workbench.ts serverRecycled hook contract).
    const folderId = fixture.explorer.folderNode('c1', { kind: 'server' }, 'sqlServerLogs')
    expect(folderId).toBeDefined()
    const callsBefore = fixture.api.explorerChildren.mock.calls.filter(c => c[0].node.type === 'folder' && c[0].node.folder === 'sqlServerLogs').length
    fixture.explorer.reconcile(folderId!)
    await settled()
    const callsAfter = fixture.api.explorerChildren.mock.calls.filter(c => c[0].node.type === 'folder' && c[0].node.folder === 'sqlServerLogs').length
    expect(callsAfter).toBe(callsBefore + 1)
  })
})
