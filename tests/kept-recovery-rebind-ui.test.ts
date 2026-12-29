// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import SchedulesDocument from '../src/renderer/src/agent/SchedulesDocument'
import TableDesigner from '../src/renderer/src/designer/TableDesigner'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { WorkbenchEvent } from '../src/renderer/src/core/types'
import { scheduleFieldsOf, type AgentScheduleRecord, type AgentSchedulesModel } from '../src/shared/actions/agent-schedule'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import { encodeKeptState } from '../src/shared/agent/kept'
import { defaultSchedule } from '../src/shared/agent/schedule'
import { encodeKeptDesignerState, keptDesignerText } from '../src/shared/designer/kept'
import type { ConnectionAuthentication } from '../src/shared/connection-targets'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const scheduleRecord = (id: number, name: string): AgentScheduleRecord => ({
  ...defaultSchedule(20261122), id, name, owner: 'sa', jobCount: 0, version: 3, modified: '2026-11-20T14:32:07.123'
})
const schedulesModel = (schedules: AgentScheduleRecord[] = [scheduleRecord(1, 'Nightly')]): AgentSchedulesModel => ({
  login: 'sa', sysadmin: true, platform: 'windows', now: '2026-11-22T14:30:00', schedules, jobs: [], links: [], durations: []
})

function connectSql(f: ReturnType<typeof workbenchFixture>, targetId: string, handleId: string, server: string, login: string, displayName?: string) {
  const opts = { ...connectionOptions, server, username: login, ...(displayName ? { displayName } : {}) }
  const attempt = f.connections.beginConnect(opts, 1, targetId)!
  const auth: ConnectionAuthentication = { principal: { provider: 'sqlserver', authentication: 'sql', id: login } }
  expect(f.connections.accept({ ...connectionInfo(handleId, 1), server, login, ...(displayName ? { displayName } : {}) }, opts, targetId, auth, attempt).status).toBe('accepted')
  f.targets.rememberConnection(handleId, targetId)
  f.targets.attachTarget(targetId, handleId, true)
}

function mount(workbench: ReturnType<typeof workbenchFixture>, node: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return {
    host,
    render: async () => {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: workbench as unknown as Workbench, children: node }))
      })
    }
  }
}

describe('Kept document chip popover rebind & connect actions (UI-013)', () => {
  it('offers Connect when no live connection matches the server, and emits kept.connectRequested', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    const state = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'server-a',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Nightly mine' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const doc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - server-a', state, targetId: uuid(1) })
    const events: WorkbenchEvent[] = []
    const sub = f.events.subscribe(event => events.push(event))
    cleanups.push(() => sub.dispose())

    const { host, render } = mount(f, createElement(SchedulesDocument, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    expect(chip).toBeTruthy()
    await act(async () => { chip.click() })

    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    expect(buttons.map(button => button.textContent?.trim())).toEqual(['Connect'])
    await act(async () => { buttons[0].click() })
    expect(events).toContainEqual({ type: 'kept.connectRequested', tabId: doc.id, server: 'server-a' })
  })

  it('offers Use this connection (showing login) when one unmatched live connection exists on the same server, and rebinds on click', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    f.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: schedulesModel([s]), elapsedMs: 1 } as ActionDescribeResult }))
    const state = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'server-a',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Nightly mine' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const doc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - server-a', state, targetId: uuid(1) })
    connectSql(f, uuid(2), uuid(20), 'server-a', 'appuser')
    await settled()
    // Unknown targetId must NOT have silently rebound.
    expect(f.schedules.live(doc.id)).toBe(false)

    const { host, render } = mount(f, createElement(SchedulesDocument, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    await act(async () => { chip.click() })

    const popover = document.body.querySelector('[role="dialog"]')!
    expect(popover.textContent).toContain('server-a — appuser')
    const buttons = [...popover.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(button => button.textContent?.trim())).toEqual(['Use this connection', 'Connect'])
    await act(async () => { buttons[0].click(); await settled() })

    expect(f.schedules.live(doc.id)).toBe(true)
    expect(f.documents.get(doc.id)).toMatchObject({ targetId: uuid(2), connectionId: uuid(20) })
    expect(f.schedules.get(doc.id)?.restored).toBeUndefined()
    expect(f.schedules.get(doc.id)?.drafts['1']?.fields.name).toBe('Nightly mine')
  })

  it('shows a connection picker when multiple live connections match the server and rebinds to the chosen login', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    f.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: schedulesModel([s]), elapsedMs: 1 } as ActionDescribeResult }))
    const state = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'server-a',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Nightly mine' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const doc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - server-a', state, targetId: uuid(1) })
    connectSql(f, uuid(2), uuid(20), 'server-a', 'reader')
    connectSql(f, uuid(3), uuid(30), 'server-a', 'dba_admin')
    await settled()

    const { host, render } = mount(f, createElement(SchedulesDocument, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    await act(async () => { chip.click() })

    const select = document.body.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Connection"]')!
    expect(select).toBeTruthy()
    expect([...select.options].map(option => option.textContent)).toEqual(['server-a — reader', 'server-a — dba_admin'])
    await act(async () => {
      select.value = uuid(30)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const useButton = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent?.trim() === 'Use this connection')!
    await act(async () => { useButton.click(); await settled() })

    expect(f.documents.get(doc.id)).toMatchObject({ targetId: uuid(3), connectionId: uuid(30) })
    expect(f.schedules.live(doc.id)).toBe(true)
  })

  it('hides attach and connect buttons when the document is already connected and only its reread failed', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    f.api.describeObject.mockResolvedValueOnce({ ok: false, error: 'Timeout' })
    const state = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'server-a',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Nightly mine' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const doc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - server-a', state, targetId: uuid(1) })
    connectSql(f, uuid(1), uuid(10), 'server-a', 'sa')
    await settled()
    expect(f.schedules.live(doc.id)).toBe(true)
    expect(f.schedules.get(doc.id)?.restored).toBe(true)

    const { host, render } = mount(f, createElement(SchedulesDocument, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    await act(async () => { chip.click() })
    expect(document.body.querySelectorAll('[role="dialog"] button')).toHaveLength(0)
  })

  it('offers Use this connection in Table Designer Restored chip popover and rebinds to the live connection', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    f.api.describeObject.mockImplementation(async params => ({
      ok: true,
      value: {
        tableDesigner: { database: params.target.name ?? 'AppData', band: 160, schemas: ['dbo', 'sales'], schemasTruncated: false, defaultSchema: 'dbo', defaultFilegroup: 'PRIMARY' },
        elapsedMs: 1
      } as ActionDescribeResult
    }))
    const state = encodeKeptDesignerState({
      version: 1, kind: 'tableDesigner', server: 'server-a', database: 'AppData', schema: 'dbo', name: 'Orders', nameChosen: true,
      rows: [{ name: 'Id', typeText: 'int', allowNulls: false }], primaryKey: [0]
    })!
    const doc = f.documents.reopenKept('tableDesigner', { name: 'Orders', state, targetId: uuid(1) })
    connectSql(f, uuid(2), uuid(20), 'server-a', 'appuser')
    await settled()
    expect(f.designers.live(doc.id)).toBe(false)

    const { host, render } = mount(f, createElement(TableDesigner, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Restored'))!
    expect(chip).toBeTruthy()
    await act(async () => { chip.click() })

    const useButton = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent?.trim() === 'Use this connection')!
    expect(useButton).toBeTruthy()
    await act(async () => { useButton.click(); await settled() })
    expect(f.designers.live(doc.id)).toBe(true)
    expect(f.designers.canSubmit(doc.id)).toBe(true)
    expect(f.designers.get(doc.id)?.restored).toBeUndefined()
  })

  it('matches live connections by registered target server when the kept document used a connection displayName', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    f.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: schedulesModel([s]), elapsedMs: 1 } as ActionDescribeResult }))
    const oldTargetId = uuid(41), newTargetId = uuid(42), newConnId = uuid(43)
    const state = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'Prod Primary',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Named edit' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const doc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - Prod Primary', state, targetId: oldTargetId })
    f.connectionTargets.add({
      id: oldTargetId,
      options: { server: 'sql-prod-01', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true, encrypt: 'mandatory' },
      details: { displayName: 'Prod Primary', autoReconnect: 'inherit' },
      inExplorer: false,
      resumeWanted: false
    })
    // Connect to the same raw server without the displayName and with a different login: must not silently rebind, but MUST appear as a candidate.
    connectSql(f, newTargetId, newConnId, 'sql-prod-01', 'appuser', 'Prod Standby')
    await settled()
    expect(f.schedules.live(doc.id)).toBe(false)

    const { host, render } = mount(f, createElement(SchedulesDocument, { documentId: doc.id }))
    await render()
    const chip = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    await act(async () => { chip.click() })

    const popover = document.body.querySelector('[role="dialog"]')!
    expect(popover.textContent).toContain('Prod Standby (sql-prod-01) — appuser')
    const useButton = [...popover.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === 'Use this connection')!
    await act(async () => { useButton.click(); await settled() })
    expect(f.schedules.live(doc.id)).toBe(true)
    expect(f.schedules.get(doc.id)?.server).toBe('Prod Standby')
  })

  it('updates SchedulesDocument and TableDesigner chip popovers live across connected (failed reread) and disconnected transitions', async () => {
    const f = workbenchFixture()
    cleanups.push(() => f.dispose())
    f.api.push(readyBackend())
    const s = scheduleRecord(1, 'Nightly')
    f.api.describeObject.mockResolvedValue({ ok: false, error: 'Timeout' })

    const schedState = encodeKeptState({
      version: 1, kind: 'agentSchedules', target: { kind: 'agent' }, server: 'server-a',
      model: schedulesModel([s]) as unknown as Record<string, unknown>,
      draft: { 1: { base: s, fields: { ...scheduleFieldsOf(s), name: 'Nightly mine' }, jobs: [] } },
      extra: { view: 'all', filter: '' }
    })!
    const schedDoc = f.documents.reopenKept('agentSchedules', { name: 'Schedules - server-a', state: schedState, targetId: uuid(51) })
    const designState = encodeKeptDesignerState({
      version: 1, kind: 'tableDesigner', server: 'server-a', database: 'AppData', schema: 'dbo', name: 'Orders', nameChosen: true,
      rows: [{ name: 'Id', typeText: 'int', allowNulls: false }], primaryKey: [0]
    })!
    const designDoc = f.documents.reopenKept('tableDesigner', { name: 'Orders', state: designState, targetId: uuid(51) })

    const schedMount = mount(f, createElement(SchedulesDocument, { documentId: schedDoc.id }))
    const designMount = mount(f, createElement(TableDesigner, { documentId: designDoc.id }))
    await schedMount.render()
    await designMount.render()

    // 1. Connect target uuid(51) -> reread fails -> both stay restored while live; buttons must disappear and TableDesigner must show notReread copy.
    await act(async () => {
      connectSql(f, uuid(51), uuid(52), 'server-a', 'sa')
      await settled()
    })
    expect(f.schedules.live(schedDoc.id)).toBe(true)
    expect(f.designers.live(designDoc.id)).toBe(true)

    const schedChip = [...schedMount.host.querySelectorAll('button')].find(button => button.textContent?.includes('Kept from last session'))!
    await act(async () => { schedChip.click() })
    expect(document.body.querySelectorAll('[role="dialog"] button')).toHaveLength(0)
    await act(async () => { schedChip.click() })

    const designChip = [...designMount.host.querySelectorAll('button')].find(button => button.textContent?.includes('Restored'))!
    await act(async () => { designChip.click() })
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(keptDesignerText.notReread)
    expect(document.body.querySelectorAll('[role="dialog"] button')).toHaveLength(0)

    // 2. Drop the connection while mounted -> buttons must reappear live even behind memoized TableDesigner Toolbar.
    await act(async () => {
      await f.disconnectCoordinator.disconnect(uuid(51), 'disconnect')
      await settled()
    })
    expect(f.designers.live(designDoc.id)).toBe(false)
    expect(f.schedules.live(schedDoc.id)).toBe(false)
    expect([...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].map(button => button.textContent?.trim())).toEqual(['Reconnect…'])
    await act(async () => { designChip.click() })
    await act(async () => { schedChip.click() })
    expect([...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].map(button => button.textContent?.trim())).toEqual(['Reconnect…'])
  })
})
