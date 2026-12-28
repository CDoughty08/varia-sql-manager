// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentLimits } from '../src/shared/agent/catalog'
import { agentJobsProbe } from '../src/shared/agent/jobs'
import { uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import { createSeveralText } from '../src/shared/agent/create-several'
import { buildSuspendSnapshot, snapshotTimeText } from '../src/shared/agent/suspend-snapshot'
import { liveProbes } from '../src/shared/live/catalog'
import FleetJobActivity from '../src/renderer/src/agent/FleetJobActivity'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { jobDocumentText } from '../src/renderer/src/agent/JobDocumentService'
import WatchingStatus from '../src/renderer/src/kit/WatchingStatus'
import { FleetSuspendSnapshotsChip, SuspendJobsDialog, SuspendSnapshotChip } from '../src/renderer/src/agent/SuspendSnapshotChip'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { StartJobPage } from '../src/renderer/src/dialogs/pages/AgentPages'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
})

async function mount(workbench: Workbench, element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return host
}

const jobCols = liveProbes[agentJobsProbe].tables![0]!.columns
function makeJobsTable(rows: readonly (readonly string[])[]) {
  return {
    probe: agentJobsProbe,
    index: 0,
    mode: 'snapshot' as const,
    descriptor: {
      generation: 1,
      resultId: 1,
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Agent current run navigation', () => {
  const name = 'Nightly load'
  const jobId = '11111111-1111-1111-1111-111111111111'

  it('opens the selected Fleet job on the second connection even when both servers list the same name', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, documents, fleetJobActivity, jobActivity, live } = fixture
    api.push(readyBackend())
    for (const server of ['first', 'second']) {
      fixture.connections.add({ ...connectionInfo(server), server, displayName: server, engineEdition: 3 }, connectionOptions)
    }
    const documentId = fleetJobActivity.open()
    for (const handle of live.handles) {
      const id = handle.spec.connectionId === 'second' ? jobId : '22222222-2222-2222-2222-222222222222'
      handle.set({ status: 'live' })
      handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
        [name, 'Yes', 'Running', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', id, '2025-01-01', '']
      ]) as never)
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    }
    await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows).toHaveLength(2))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    const second = fleetJobActivity.getSnapshot().rows.find(row => row.connectionId === 'second')!
    await act(async () => { fleetJobActivity.setSelection([second]) })
    const button = [...host.querySelectorAll('button')].find(item => item.textContent.trim() === 'View run')!
    expect(button.disabled).toBe(false)
    const focus = vi.spyOn(documents, 'focusActive')
    await act(async () => { button.click() })
    expect(focus).toHaveBeenCalledOnce()
    expect(documents.active).toMatchObject({ kind: 'agentJobActivity', connectionId: 'second' })
    expect(jobActivity.get(documents.active!.id)).toMatchObject({ connectionId: 'second', expanded: { id: jobId, name, current: true } })
    expect(api.executeObjectAction).not.toHaveBeenCalled()
  })

  it('gives the focus to the job a Fleet row opens, and to its own header once its last server is gone', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, connections, documents, fleetJobActivity, live } = fixture
    api.push(readyBackend())
    connections.add({ ...connectionInfo('srv'), engineEdition: 3 }, connectionOptions)
    const documentId = fleetJobActivity.open(), handle = live.handles[0]!
    handle.set({ status: 'live' })
    handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([[name, 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobId, '2025-01-01', '']]) as never)
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows).toHaveLength(1))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    const grid = host.querySelector<HTMLElement>('[role="grid"]')!, press = (key: string) => act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await settled() })
    await act(async () => { documents.focusActive() })
    expect(document.activeElement).toBe(grid)
    const focused: (string | undefined)[] = [], focus = vi.spyOn(documents, 'focusActive').mockImplementation(() => { focused.push(documents.active?.kind) })
    await press('ArrowDown')
    await press('Enter')
    expect(focused).toEqual(['agentJob'])
    focus.mockRestore()
    await act(async () => { documents.activate(documentId); connections.disconnected('srv'); await settled() })
    expect(host.querySelector('[role="grid"]')).toBeNull()
    expect(document.activeElement?.closest('.document-actions')).not.toBeNull()
    expect(host.contains(document.activeElement)).toBe(true)
  })

  it("greys View History in the Fleet monitor's More actions with the command's own reason, so a click never does nothing", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, commands, connections, fleetJobActivity, live } = fixture
    api.push(readyBackend())
    connections.add({ ...connectionInfo('srv'), engineEdition: 3 }, connectionOptions)
    const documentId = fleetJobActivity.open(), handle = live.handles[0]!, count = agentLimits.startJobs + 1
    handle.set({ status: 'live' })
    handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable(Array.from({ length: count }, (_, at) => [`Job ${at}`, 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', `00000000-0000-4000-8000-${String(at + 1).padStart(12, '0')}`, '2025-01-01', ''])) as never)
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows).toHaveLength(count))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    const pick = (jobs: number) => act(async () => { fleetJobActivity.setSelection(fleetJobActivity.getSnapshot().rows.slice(0, jobs)) })
    await pick(1)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click() })
    const item = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="More actions"] [role="menuitem"]')].find(entry => entry.textContent === 'View History')!
    for (const picked of [1, agentLimits.historyJobs, agentLimits.historyJobs + 1, count]) {
      await pick(picked)
      const offered = commands.isEnabled('agent.viewHistory', { tabId: documentId })
      expect(offered, `${picked} jobs`).toBe(picked <= agentLimits.historyJobs)
      expect([item().disabled, item().title], `${picked} jobs`).toEqual([!offered, offered ? 'Open the Log File Viewer with the selected jobs checked' : commands.unavailableReason('agent.viewHistory', { tabId: documentId })])
    }
    expect(item().title).toBe('Select at most 64 jobs to view their history.')
  })

  it("offers Job Activity Monitor's forms in the Fleet monitor's More actions, greyed with their commands' own reasons", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, commands, connections, fleetJobActivity, live } = fixture
    api.push(readyBackend())
    for (const server of ['one', 'two']) connections.add({ ...connectionInfo(server), server, displayName: server, engineEdition: 3 }, connectionOptions)
    const documentId = fleetJobActivity.open()
    live.handles.forEach((handle, at) => {
      handle.set({ status: 'live' })
      handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([[`Job ${at}`, 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', `00000000-0000-4000-8000-00000000000${at}`, '2025-01-01', '']]) as never)
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    })
    await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows).toHaveLength(2))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="More actions"] [role="menuitem"]')]
    const forms = () => items().filter(item => /^(Change|Attach)/.test(item.textContent)).map(item => [item.textContent, item.disabled, item.title])
    await act(async () => { fleetJobActivity.setSelection(fleetJobActivity.getSnapshot().rows) })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click() })
    expect(items().map(item => item.textContent)).toEqual(['Change Owner…', 'Attach Schedule…', 'Change Category…', 'Open Job', 'View History', 'Create Job Like This…', 'Compare Job…', 'Copy Job to Server…'])
    const why = 'Select jobs from one server to change them.'
    expect(forms()).toEqual([['Change Owner…', true, why], ['Attach Schedule…', true, why], ['Change Category…', true, why]])
    await act(async () => { fleetJobActivity.setSelection(fleetJobActivity.getSnapshot().rows.slice(1)) })
    expect(forms()).toEqual([['Change Owner…', false, 'Change Job Owner'], ['Attach Schedule…', false, 'Attach Schedule'], ['Change Category…', false, 'Change Job Category']])
    const execute = vi.spyOn(commands, 'execute').mockResolvedValue(true)
    await act(async () => { items().find(item => item.textContent === 'Change Category…')!.click() })
    expect(execute.mock.calls).toEqual([['agent.changeJobCategory', { tabId: documentId }, 'toolbar']])
  })

  it('keeps exactly the picked Fleet job when the list is built again over rows that changed while its tab was hidden', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, connections, fleetJobActivity, live } = fixture
    api.push(readyBackend())
    connections.add({ ...connectionInfo('srv'), engineEdition: 3 }, connectionOptions)
    const documentId = fleetJobActivity.open(), handle = live.handles[0]!
    handle.set({ status: 'live' })
    let seq = 0
    const show = async (...jobs: string[]) => {
      handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable(jobs.map(job => [job, 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', `${job.charCodeAt(0)}111111-1111-1111-1111-111111111111`, '2025-01-01', ''])) as never)
      handle.deliver({ type: 'live.tick', seq: ++seq, sampledAt: seq, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
      await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows.map(row => row.name)).toEqual(jobs))
    }
    const element = createElement(FleetJobActivity, { documentId }), workbench = { ...fixture, platform: 'win32' } as unknown as Workbench
    const picked = () => fleetJobActivity.getSnapshot().selectedRows.map(row => row.name)
    /** Shows the tab, does `inside`, and hides it: the grid is built and thrown away. */
    const shown = async (inside: (host: HTMLElement) => Promise<void>) => {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })); await settled() })
      await inside(host)
      await act(async () => { root.unmount() })
      host.remove()
    }
    await show('Backup', 'Nightly', 'Purge')
    await shown(async host => {
      expect(picked()).toEqual([])
      const grid = host.querySelector<HTMLElement>('[role="grid"]')!
      for (let press = 0; press < 2; press++) await act(async () => { grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
      expect(picked()).toEqual(['Nightly'])
    })
    // Another job takes the picked one's place.
    await show('Archive', 'Backup', 'Nightly', 'Purge')
    await shown(async () => { expect(picked()).toEqual(['Nightly']) })
    await show('Archive', 'Backup', 'Purge')
    await shown(async () => { expect(picked()).toEqual([]) })
  })

  it('closes the running-job chooser and opens its current run without requesting a start', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, dialogs, documents, jobActivity } = fixture
    api.push(readyBackend())
    fixture.connect(connectionInfo('server'))
    api.describeObject.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, agentJob: {
      name, enabled: true, running: true, agentIdentity: { jobId }, steps: [{ id: 1, name: 'Load' }], stepsTruncated: false
    } } })
    dialogs.open('startJobAtStep', {
      id: 1, lost: false, connectionId: 'server', kind: 'agentJob', label: name, ref: { type: 'object', object: { kind: 'agentJob', name } }
    })
    await vi.waitFor(() => expect(dialogs.current?.phase).toBe('ready'))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench,
      createElement(StartJobPage, { open: dialogs.current!, editable: true }))
    const button = [...host.querySelectorAll('button')].find(item => item.textContent.trim() === 'View current run')!
    expect(button.disabled).toBe(false)
    await act(async () => { button.click() })
    expect(dialogs.current).toBeUndefined()
    expect(documents.active).toMatchObject({ kind: 'agentJobActivity', connectionId: 'server' })
    expect(jobActivity.get(documents.active!.id)?.expanded).toMatchObject({ id: jobId, name, current: true })
    expect(api.executeObjectAction).not.toHaveBeenCalled()
  })
})

const sourceJob: AgentJobDocumentModel = {
  job: { jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
    netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1 },
  login: 'sa', sysadmin: true, platform: 'windows', categories: [uncategorizedCategory], operators: [], alerts: [], alertsEditable: false, mail: { checked: false, sysadmin: true }, schedules: [], proxies: [], databases: ['master'],
  steps: [{ id: 1, name: 'Load', subsystem: 'TSQL', command: 'SELECT 1;', databaseName: 'master', onSuccessAction: 1, onFailAction: 2 }]
}

describe('A job whose save could not be read back', () => {
  async function saved(open: (service: ReturnType<typeof workbenchFixture>['jobDocuments']) => string, edit: (service: ReturnType<typeof workbenchFixture>['jobDocuments'], id: string) => void) {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, documents, jobDocuments, notifications } = fixture
    api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const named = { ...sourceJob, job: { ...sourceJob.job!, name: 'Purge old rows', version: 8 } }
    api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog !== 'agentJob' ? { elapsedMs: 1 }
      : { elapsedMs: 1, agentJobDocument: params.target.kind === 'agent' ? { ...sourceJob, job: undefined, steps: [], alerts: undefined, jobs: [], jobIds: [] } : params.target.name === 'Nightly' ? sourceJob : named }) as ActionDescribeResult }))
    api.executeObjectAction.mockImplementation(async () => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }))
    const id = open(jobDocuments)
    await settled()
    edit(jobDocuments, id)
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(JobDocument, { documentId: id }))
    const answer = api.describeObject.getMockImplementation()!
    api.describeObject.mockImplementation(async () => ({ ok: false, code: 'SQL_ERROR', error: 'The read timed out.' }) as never)
    await act(async () => { expect(await jobDocuments.save(id)).toBe(true); await settled() })
    const toast = () => notifications.getSnapshot().visible.at(-1)!
    expect(toast()).toMatchObject({ severity: 'error', message: `Purge old rows: ${jobDocumentText.savedUnread} The read timed out.` })
    expect(toast().actions?.map(action => action.label)).toEqual(['Reload'])
    const reload = toast().actions![0]!
    await act(async () => { notifications.dismiss(toast().id) })
    return { api, documents, jobDocuments, id, host, reload, answer: () => api.describeObject.mockImplementation(answer), pill: () => host.querySelector('.document-heading > .status-pill, .document-state-room > .status-pill')?.textContent,
      saveButton: () => host.querySelector<HTMLButtonElement>('.document-actions .document-verb.primary')! }
  }
  it('keeps the sign once the notification is gone, and offers no second Create for a job it created', async () => {
    const opened = await saved(service => service.newJob('c1'), (service, id) => { service.startBlank(id); service.updateDraft(id, { name: 'Purge old rows' }) })
    const { api, documents, jobDocuments, id, host, pill, saveButton } = opened
    expect(pill()).toBe('Reload to edit')
    expect(host.textContent).not.toContain('Not saved yet')
    expect(host.textContent).toContain('Not read yet')
    // Nothing of it is a change that waits for a save.
    expect(host.querySelector('.inspector-tab-dot')).toBeNull()
    expect(saveButton()).toMatchObject({ textContent: 'Save', disabled: true })
    expect(host.querySelector('.document-title')?.textContent).toBe('Purge old rows')
    // What was saved is not sent again, and an edit would count against the read from before it.
    jobDocuments.updateDraft(id, { description: 'Later' })
    expect(jobDocuments.get(id)?.draft?.description).toBe('')
    expect(await jobDocuments.save(id)).toBe(true)
    expect(api.executeObjectAction).toHaveBeenCalledTimes(1)
    expect(documents.get(id)?.dirty).toBe(false)
    // Another read that fails leaves the sign; the first that lands takes it away.
    await act(async () => { jobDocuments.reload(id); await settled() })
    expect(pill()).toBe('Reload to edit')
    opened.answer()
    await act(async () => { opened.reload.run(); await settled() })
    expect(jobDocuments.get(id)).toMatchObject({ phase: 'ready', model: { job: { version: 8 } } })
    expect(pill()).toContain('Idle')
    expect(jobDocuments.canEdit(id)).toBe(true)
  })
  it('asks in a dialog before Reload drops unsaved changes, with the focus on Keep Editing', async () => {
    const fixture = workbenchFixture(), { jobDocuments, api } = fixture
    cleanups.push(() => fixture.dispose())
    api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    api.describeObject.mockImplementation(async () => ({ ok: true, value: { elapsedMs: 1, agentJobDocument: sourceJob } }))
    const id = jobDocuments.openJob('c1', 'Nightly')
    await settled()
    jobDocuments.updateDraft(id, { description: 'Mine' })
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(JobDocument, { documentId: id }))
    const reads = api.describeObject.mock.calls.length
    const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
    const button = (name: string) => Array.from(dialog()!.querySelectorAll('button')).find(item => item.textContent === name)!
    await act(async () => { jobDocuments.reload(id); await settled() })
    expect(dialog()?.textContent).toContain('Discard your changes and read the job again?')
    expect(document.activeElement).toBe(button('Keep Editing'))
    await act(async () => { button('Keep Editing').click(); await settled() })
    expect(dialog()).toBeNull()
    expect(api.describeObject.mock.calls.length).toBe(reads)
    expect(jobDocuments.get(id)?.draft?.description).toBe('Mine')
    await act(async () => { jobDocuments.reload(id); await settled() })
    expect(button('Discard and Reload').disabled).toBe(false)
    await act(async () => { button('Discard and Reload').click(); await settled() })
    expect(dialog()).toBeNull()
    expect(api.describeObject.mock.calls.length).toBe(reads + 1)
    expect(jobDocuments.get(id)).toMatchObject({ phase: 'ready', changes: 0 })
    expect(host.isConnected).toBe(true)
    // Nothing to read from: the edits are not thrown away for a read that cannot come.
    jobDocuments.updateDraft(id, { description: 'Mine again' })
    await act(async () => { jobDocuments.reload(id); await settled() })
    await act(async () => { fixture.connections.remove('c1'); await settled() })
    expect(button('Discard and Reload').disabled).toBe(true)
    expect(button('Keep Editing').disabled).toBe(false)
  })
  it('names a job it renamed as it is called now', async () => {
    const { host, pill, saveButton } = await saved(service => service.openJob('c1', 'Nightly'), (service, id) => service.updateDraft(id, { name: 'Purge old rows' }))
    expect(pill()).toBe('Reload to edit')
    expect(host.querySelector('.document-title')?.textContent).toBe('Purge old rows')
    expect(saveButton()).toMatchObject({ textContent: 'Save', disabled: true })
  })
})

describe('Create several without its server', () => {
  it('says so in the header, above rows that stay where they are', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, connections, jobDocuments } = fixture
    api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog !== 'agentJob' ? { elapsedMs: 1 }
      : { elapsedMs: 1, agentJobDocument: params.target.kind === 'agent' ? { ...sourceJob, job: undefined, steps: [], alerts: undefined, schedules: [], jobs: ['Nightly'], jobIds: [sourceJob.job!.jobId] } : sourceJob }) as ActionDescribeResult }))
    const id = jobDocuments.createLike('c1', 'Nightly')
    await settled()
    jobDocuments.createSeveral(id)
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(JobDocument, { documentId: id }))
    const header = host.querySelector<HTMLElement>('.document-header')!
    const above = () => host.querySelector('.document-banner')!.outerHTML, connected = above()
    expect(connected).toContain('Each row is a new job like Nightly')
    expect(header.textContent).not.toContain('Disconnected')
    await act(async () => { connections.remove('c1'); await settled() })
    expect(above()).toBe(connected)
    expect(header.querySelector('[role="status"]')?.textContent).toBe(createSeveralText.disconnected)
    const chip = [...header.querySelectorAll('button')].find(button => button.textContent === 'Disconnected')!
    await act(async () => { chip.click() })
    expect(document.querySelector('[aria-label="Server disconnected"]')?.textContent).toContain(createSeveralText.disconnected)
  })

  it('compares a copy with its source only while the comparison is open, and follows the edits there', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, jobDocuments } = fixture
    api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog !== 'agentJob' ? { elapsedMs: 1 }
      : { elapsedMs: 1, agentJobDocument: params.target.kind === 'agent' ? { ...sourceJob, job: undefined, steps: [], alerts: undefined, schedules: [], jobs: ['Nightly'], jobIds: [sourceJob.job!.jobId] } : sourceJob }) as ActionDescribeResult }))
    const id = jobDocuments.createLike('c1', 'Nightly')
    await settled()
    const compared = vi.spyOn(jobDocuments, 'compareRows')
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(JobDocument, { documentId: id }))
    const compare = [...host.querySelectorAll('button')].find(button => button.textContent === 'Compare with source')!
    await act(async () => { jobDocuments.updateDraft(id, { description: 'Edited' }) })
    expect(compared).not.toHaveBeenCalled()
    await act(async () => { compare.click() })
    const table = () => document.querySelector('[role="dialog"][aria-label="Compare with source"] table')?.textContent
    expect(table()).toContain('Edited')
    await act(async () => { jobDocuments.updateDraft(id, { description: 'Edited again' }) })
    expect(table()).toContain('Edited again')
  })
})

describe('QOL-19 UI components (SuspendJobsDialog, SuspendSnapshotChip, FleetJobActivity)', () => {
  it('says the selected servers are not connected and still offers every server', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const documentId = fixture.fleetJobActivity.open({ connectionIds: ['gone'] })
    fixture.connections.add({ ...connectionInfo('other'), engineEdition: 3 }, connectionOptions)
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    expect(host.querySelector('.empty-state-title')?.textContent).toBe('The selected servers are not connected')
    // Another Agent server is connected, so the header must not deny it.
    expect(host.querySelector('.document-header .live-pill')?.textContent).toBe('Not connected')
    await act(async () => { [...host.querySelectorAll('button')].find(item => item.textContent.trim() === 'Include all servers')!.click() })
    expect(host.querySelector('.empty-state-title')?.textContent).not.toContain('not connected')
    expect(fixture.fleetJobActivity.getSnapshot().servers.map(server => server.connectionId)).toEqual(['other'])
    expect(host.querySelector('.document-header .live-pill')?.textContent).toContain('1 server')
  })

  it('SuspendJobsDialog sanitizes labels with multiple hidden/bidi characters, treats unknown enabled as disabled, and handles errors cleanly', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())

    const receivedLabels: string[] = []
    const onConfirm = vi.fn(async (label: string) => { receivedLabels.push(label) })
    const onCancel = vi.fn()

    await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(SuspendJobsDialog, {
      open: true,
      serverLabel: 'PROD-01',
      isProduction: true,
      selected: [
        { id: '11111111-1111-1111-1111-111111111111', name: 'Job A', enabled: true, status: 'Idle', lastRun: '' },
        { id: '22222222-2222-2222-2222-222222222222', name: 'Job B', enabled: false, status: 'Idle', lastRun: '' },
        { id: '33333333-3333-3333-3333-333333333333', name: 'Job Unknown', status: 'Idle', lastRun: '' }
      ],
      onCancel,
      onConfirm
    }))

    // Only 1 enabled job (Job Unknown with enabled: undefined defaults to disabled = 2 already disabled!).
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(dialog.textContent).toContain('Production server')
    const cancel = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!
    expect(document.activeElement).toBe(cancel)
    const confirmBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('Suspend 1 job')) as HTMLButtonElement
    expect(confirmBtn).toBeTruthy()
    expect(confirmBtn.disabled).toBe(false)

    const input = dialog.querySelector('input[type="text"]') as HTMLInputElement
    input.focus()
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { input.dispatchEvent(enter) })
    expect(enter.defaultPrevented).toBe(true)
    expect(onConfirm).not.toHaveBeenCalled()

    // Paste label with two hidden zero-width spaces and RTL bidi marks -> sanitized cleanly without throwing!
    await act(async () => { setInputValue(input, '\u202ePatch\u200b window\u200b\u202c') })
    await act(async () => { confirmBtn.click() })
    expect(receivedLabels).toEqual(['Patch window'])

    // Hidden-only label disables Confirm!
    await act(async () => { setInputValue(input, '\u200b\u202e\u202c') })
    expect(confirmBtn.disabled).toBe(true)

    // Rejected onConfirm surfaces inline error alert instead of unhandled rejection!
    onConfirm.mockRejectedValueOnce(new Error('Disk full'))
    await act(async () => { setInputValue(input, 'Retry window') })
    await act(async () => { confirmBtn.click(); await settled() })
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Disk full')

    // Escape and the backdrop follow the Cancel button while a submission is pending.
    let finish!: () => void
    onConfirm.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await act(async () => { confirmBtn.click() })
    expect(cancel.disabled).toBe(true)
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    dialog.parentElement!.click()
    expect(onCancel).not.toHaveBeenCalled()
    await act(async () => { finish() })
    expect(cancel.disabled).toBe(false)
    dialog.parentElement!.click()
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('SuspendSnapshotChip shows Suspended (N), blocks Restore while filtered, clears filters & re-checks, and restores cleanly', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()

    fixture.connections.add({ ...connectionInfo('srv1'), server: 'prod01.corp', engineEdition: 3, environment: 'Production' }, connectionOptions)
    const docId = fixture.jobActivity.open('srv1')
    const handle = fixture.live.handles[0]!
    const jobA = '11111111-1111-1111-1111-111111111111'
    const jobB = '22222222-2222-2222-2222-222222222222'
    handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
      ['Nightly', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobA, '2025-01-01', 'muted'],
      ['Backup', 'No', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', jobB, '2025-01-01', 'muted']
    ]) as never)

    // Save a snapshot matching the server by durable identity.
    await fixture.suspendSnapshots.save(buildSuspendSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'sqlserver:prod01.corp',
      serverLabel: 'prod01.corp',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: 'Patching',
      disabledJobs: [{ id: jobA, name: 'Nightly' }, { id: jobB, name: 'Backup' }],
      alreadyDisabledJobs: []
    }))

    // Activate a filter in JAM before opening the chip!
    fixture.jobActivity.setView(docId, 'disabled')

    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(SuspendSnapshotChip, {
      documentId: docId,
      service: fixture.jobActivity
    }))

    const trigger = host.querySelector('button[aria-label*="Suspended (2)"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    await act(async () => { trigger.click(); await settled() })

    const popover = document.body.querySelector('[aria-label="Maintenance suspend snapshot"]') as HTMLElement
    expect(popover).toBeTruthy()
    expect(popover.textContent).toContain('Patching')

    // Click "Restore Jobs…" -> Restore button MUST be disabled while filters are active!
    const restoreJobsBtn = [...popover.querySelectorAll('button')].find(b => b.textContent === 'Restore Jobs…') as HTMLButtonElement
    await act(async () => { restoreJobsBtn.click(); await settled() })

    const confirmRestoreBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.includes('Restore 2 jobs')) as HTMLButtonElement
    expect(confirmRestoreBtn).toBeTruthy()
    expect(confirmRestoreBtn.disabled).toBe(true)

    // Click "Clear filters & re-check" and deliver a fresh unfiltered tick -> Restore becomes enabled!
    const clearBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.includes('Clear filters & re-check')) as HTMLButtonElement
    expect(clearBtn).toBeTruthy()
    await act(async () => {
      clearBtn.click()
      await settled()
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 5_000 }] })
      await settled()
    })

    const enabledRestoreBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.includes('Restore 2 jobs')) as HTMLButtonElement
    expect(enabledRestoreBtn.disabled).toBe(false)
    // The time is written as the monitor writes one, and each view puts its main button first and the way out last, as dialogs do.
    expect(popover.querySelector('.agent-suspend-pop-title > span')?.textContent).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
    const actions = () => [...popover.querySelectorAll('.agent-suspend-pop-actions > button')].map(button => button.textContent)
    const choose = async (name: string) => { await act(async () => { [...popover.querySelectorAll('button')].find(button => button.textContent === name)!.click(); await settled() }) }
    expect(actions()).toEqual(['Restore 2 jobs', 'Cancel'])
    await choose('Cancel')
    expect(actions()).toEqual(['Restore Jobs…', 'Inspect Snapshot', 'Dismiss'])
    await choose('Inspect Snapshot')
    expect(actions()).toEqual(['Restore Jobs…', 'Back'])
    await choose('Back')
    await choose('Dismiss')
    expect(actions()).toEqual(['Dismiss Snapshot', 'Cancel'])
  })

  it.each(['run', 'invalidate', 'cancel'])('returns focus to the Fleet grid on Production confirmation dismissal (%s)', async action => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const { api, connections, fleetJobActivity, live } = fixture
    api.push(readyBackend())
    connections.add({ ...connectionInfo('prod'), server: 'prod01.corp', environment: 'Production', engineEdition: 3 }, connectionOptions)
    const documentId = fleetJobActivity.open()
    const handle = live.handles[0]!
    handle.set({ status: 'live' })
    handle.tables.set(`${agentJobsProbe}:0`, makeJobsTable([
      ['Nightly load', 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa', '11111111-1111-1111-1111-111111111111', '2025-01-01', '']
    ]) as never)
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    await vi.waitFor(() => expect(fleetJobActivity.getSnapshot().rows).toHaveLength(1))
    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId }))
    await act(async () => { fleetJobActivity.setSelection(fleetJobActivity.getSnapshot().rows) })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Enable / Disable"], button[aria-label="More actions"]')!.click() })
    const disable = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === 'Disable')!
    await act(async () => { disable.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const details = dialog.querySelector<HTMLElement>('[role="region"][aria-label="Target servers"]')!
    expect(details.tabIndex).toBe(0)
    expect(details.querySelector('li')?.textContent).toContain('prod01.corp')
    expect(document.activeElement?.textContent).toBe('Cancel')
    if (action === 'invalidate') await act(async () => { connections.relabel('prod', 'Test') })
    api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    const focus = vi.spyOn(fleetJobActivity, 'focus')
    await act(async () => {
      if (action === 'cancel') dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      else dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
      await settled()
    })
    expect(dialog.isConnected).toBe(false)
    expect(focus).toHaveBeenCalledWith(documentId)
    expect(api.executeObjectAction).toHaveBeenCalledTimes(action === 'run' ? 1 : 0)
  })

  it('gives the focus to the Job Activity Monitor that the Suspended and Watching lists open', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connections.add({ ...connectionInfo('srv'), server: 'srv', displayName: 'SRV', engineEdition: 3 }, connectionOptions)
    const connection = fixture.connections.get('srv')!
    await fixture.suspendSnapshots.save(buildSuspendSnapshot({
      id: crypto.randomUUID(), serverTargetId: connection.targetId ?? 'sqlserver:srv', serverLabel: 'srv', createdAt: '2026-12-13T01:00:00.000Z', label: 'Patch',
      disabledJobs: [{ id: '11111111-1111-1111-1111-111111111111', name: 'Nightly' }], alreadyDisabledJobs: []
    }))
    fixture.agentJobs.watch('srv', { id: '11111111-1111-1111-1111-111111111111', name: 'Nightly', lastRun: '' })
    const focused: (string | undefined)[] = []
    vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.kind) })
    for (const [chip, trigger, open] of [[FleetSuspendSnapshotsChip, 'Suspended', 'Open Monitor'], [WatchingStatus, 'Watching', 'Job Activity Monitor']] as const) {
      fixture.documents.newQuery()
      const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(chip))
      await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label*="${trigger}"]`)!.click(); await settled() })
      await act(async () => { [...document.querySelectorAll('button')].find(button => button.textContent === open)!.click(); await settled() })
    }
    expect(focused).toEqual(['agentJobActivity', 'agentJobActivity'])
  })

  it('FleetJobActivity renders explicit >10,000 rows truncation chip + popover AND global Suspended (N) chip for orphaned snapshots', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    await settled()

    // Add an orphaned snapshot for a disconnected server so Fleet's global chip renders it!
    await fixture.suspendSnapshots.save(buildSuspendSnapshot({
      id: crypto.randomUUID(),
      serverTargetId: 'sqlserver:orphaned-srv',
      serverLabel: 'ORPHANED-SRV',
      createdAt: '2026-12-13T01:00:00.000Z',
      label: 'Disconnected patch',
      disabledJobs: [{ id: '11111111-1111-1111-1111-111111111111', name: 'Orphan Job' }],
      alreadyDisabledJobs: []
    }))

    // Connect 3 servers with 4,000 jobs each = 12,000 total rows (> 10,000 grid cap)!
    for (let s = 0; s < 3; s++) {
      fixture.connections.add({ ...connectionInfo(`s${s}`), server: `sql${s}.corp`, displayName: `SQL-${s}`, engineEdition: 3 }, connectionOptions)
    }
    const docId = fixture.fleetJobActivity.open()

    for (let s = 0; s < 3; s++) {
      const rows = Array.from({ length: 4000 }, (_, j) => [
        `Job ${s}-${j}`, 'Yes', 'Idle', '', 'Succeeded', '', '', '', 'ETL', 'Yes', 'Yes', 'sa',
        `00000000-0000-4000-8000-${String(s * 5000 + j + 1).padStart(12, '0')}`, '2025-01-01', ''
      ])
      const h = fixture.live.handles[s]!
      h.set({ status: 'live' })
      h.tables.set(`${agentJobsProbe}:0`, makeJobsTable(rows) as never)
      h.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: agentJobsProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
    }
    await settled()
    expect(fixture.fleetJobActivity.getSnapshot().rows).toHaveLength(12_000)

    const host = await mount({ ...fixture, platform: 'win32' } as unknown as Workbench, createElement(FleetJobActivity, { documentId: docId }))

    // Explicit truncation chip MUST be visible showing "Showing 10,000 of 12,000"!
    const truncChip = host.querySelector('button[aria-label*="Showing 10000 of 12000"]') as HTMLButtonElement
    expect(truncChip).toBeTruthy()
    expect(truncChip.textContent).toContain('Showing 10,000 of 12,000')
    await act(async () => { truncChip.click(); await settled() })
    const truncPopover = document.body.querySelector('[aria-label="Fleet row truncation"]') as HTMLElement
    expect(truncPopover).toBeTruthy()
    expect(truncPopover.textContent).toContain('2,000 jobs not shown')
    expect(truncPopover.textContent).toContain('SQL-2: 2,000 hidden')

    // Global Suspended (1) chip MUST show the orphaned disconnected server's snapshot and allow Dismiss!
    const snapChip = host.querySelector('button[aria-label*="Suspended (1) snapshots across all servers"]') as HTMLButtonElement
    expect(snapChip).toBeTruthy()
    await act(async () => { snapChip.click(); await settled() })
    const snapPopover = document.body.querySelector('[aria-label="All maintenance suspend snapshots"]') as HTMLElement
    expect(snapPopover).toBeTruthy()
    expect(snapPopover.textContent).toContain('Disconnected patch')
    expect(snapPopover.textContent).toContain('ORPHANED-SRV · Disconnected')
    expect(snapPopover.querySelector('.fleet-snapshot-meta')?.lastElementChild?.textContent).toBe(snapshotTimeText('2026-12-13T01:00:00.000Z'))

    // Custom Settings values (e.g. 45s poll, 10 max servers) appear cleanly in Fleet's toolbar selects!
    await act(async () => {
      fixture.fleetJobActivity.setPollIntervalMs(45_000)
      fixture.fleetJobActivity.setMaxServers(10)
      await settled()
    })
    const cfgChip = host.querySelector('button[title^="How often each server is read"]') as HTMLButtonElement
    expect(cfgChip.textContent).toContain('45s · max 10')
    await act(async () => { cfgChip.click(); await settled() })
    const cfgPopover = document.body.querySelector('[aria-label="Fleet refresh settings"]') as HTMLElement
    expect(cfgPopover).toBeTruthy()
    expect([...cfgPopover.querySelectorAll('label > span')].map(label => label.textContent)).toEqual(['Refresh every', 'Servers read at once'])
    const selects = [...cfgPopover.querySelectorAll('select')]
    expect(selects[0]?.value).toBe('45000')
    expect(selects[1]?.value).toBe('10')
  })
})
