// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { agentLimits } from '../src/shared/agent/catalog'
import { agentHistoryProbe } from '../src/shared/agent/history'
import { agentJobsProbe } from '../src/shared/agent/jobs'
import { liveProbes } from '../src/shared/live/catalog'
import AgentRun from '../src/renderer/src/agent/AgentRun'
import AgentStartReviews from '../src/renderer/src/agent/AgentStartReviews'
import JobActivityMonitor from '../src/renderer/src/agent/JobActivityMonitor'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(stop => stop()) })

const job = '11111111-1111-1111-1111-111111111111'
const name = 'Nightly'
const stamp = '2026-11-15 02:30:00'
const result = (instance: number, message: string) => [String(instance), '0', '(Job outcome)', 'Succeeded', stamp, '00:00:04', message, '']
const activity = [[job, name, 'sa', 'Yes', 'Yes']]
const run = (instance: number, finished = false, steps = 1) => [
  stamp, name, finished ? 'Succeeded' : 'In progress', '00:00:04', String(steps), '', `${job}:${instance}`, job, finished ? '' : 'running'
]
const step = (instance: number, owner: number, outcome = false) => [
  outcome ? '0' : '1', outcome ? '(Job outcome)' : 'Extract', 'Succeeded', stamp, '00:00:01', '', '', '', `Message ${instance}`,
  String(instance), job, `${job}:${owner}`, ''
]

async function sample(handle: FakeLiveHandle, seq: number, tables: Record<number, string[][]>, truncated: boolean | 'older' = false, pending?: Promise<void>) {
  await act(async () => {
    const probe = handle.spec.probes.some(item => item.probe === agentJobsProbe) ? agentJobsProbe : agentHistoryProbe
    const entries = Object.entries(tables).map(([key, rows]) => {
      const table = Number(key)
      const descriptor = {
        generation: seq, resultId: `${seq}-${table}`, rowsAvailable: rows.length, truncated: truncated === 'older' ? (table === 0 ? 'rowLimit' : undefined) : truncated,
        columns: liveProbes[probe].tables![table].columns.map(column => ({ ...column, wire: 'text', nullable: true }))
      }
      handle.tables.set(`${probe}:${table}`, {
        revision: seq, descriptor,
        handle: {
          getWindow: async (first: number, count: number, { colStart, colEnd }: { colStart: number; colEnd: number }) => {
            if (pending) await pending
            const slice = rows.slice(first, first + count)
            const text = slice.flatMap(row => row.slice(colStart, colEnd))
            return { first, count: slice.length, colStart, colEnd, text, flags: new Uint8Array(text.length) }
          }
        }
      } as never)
      return { table, descriptor, revision: seq }
    })
    handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe, costMs: 1, effectiveIntervalMs: 5000, tables: entries }] } as never)
    handle.set({ status: 'live' })
  })
}

async function mount(current = false) {
  const fixture = workbenchFixture({ windowsClient: true })
  fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const service = fixture.jobActivity
  const id = service.open('c1')
  if (current) service.viewRunActivity('c1', job, name)
  else service.toggleExpanded(id, { id: job, name })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
  await act(async () => root.render(createElement(WorkbenchProvider, {
    workbench: fixture as unknown as Workbench, children: createElement(JobActivityMonitor, { documentId: id })
  })))
  const handles = fixture.live.handles as FakeLiveHandle[]
  const list = handles.find(handle => handle.spec.probes.some(item => item.probe === agentJobsProbe))!
  const history = () => handles.filter(handle => handle.owner.key === 'agent-run-preview:' + id)
  const button = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.agent-last-run button')).find(button => button.textContent === label)!
  return { fixture, service, id, host, list, history, button }
}

describe('a run in its own tab', () => {
  it.each([
    ['takes the focus on a header button, then on its steps once read', false],
    ['leaves the focus alone when a run read before is read again', true]
  ])('%s', async (_, readBefore) => {
    const fixture = workbenchFixture({ windowsClient: true })
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.agentRuns.open('c1', { job, instance: 40 }, name)
    // Its columns are measured by the first read, and the tab keeps them while it is hidden and the run is let go.
    fixture.agentRuns.get(id)!.grid.sized = readBefore
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(AgentRun, { documentId: id }) })))
    fixture.documents.focusActive()
    const header = document.activeElement
    expect(header?.textContent).toBe('View activity')
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.owner.key === 'agent-run:' + id)!
    await sample(handle, 1, { 0: [run(40, true)], 1: [step(39, 40), step(40, 40, true)] })
    await act(async () => { await vi.waitFor(() => expect(fixture.agentRuns.get(id)).toMatchObject({ status: 'finished' })) })
    const steps = host.querySelector('[role="grid"]')
    expect(steps).not.toBeNull()
    expect(document.activeElement).toBe(readBefore ? header : steps)
  })
  it('gives the focus to the tab that has the run already, from the one that finds it open', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    // Opened by a step's key, then by its outcome's: one run, which the first tab's read finds out.
    const id = fixture.agentRuns.open('c1', { job, instance: 40 }, name), owner = fixture.agentRuns.open('c1', { job, instance: 41 }, name)
    await act(async () => { fixture.documents.activate(id) })
    const handle = (fixture.live.handles as FakeLiveHandle[]).filter(item => item.owner.key === 'agent-run:' + id).at(-1)!
    await sample(handle, 1, { 0: [run(41, true)], 1: [step(40, 41), step(41, 41, true)] })
    await vi.waitFor(() => expect(fixture.agentRuns.get(id)).toMatchObject({ status: 'duplicate', ownerId: owner }))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(AgentRun, { documentId: id }) })))
    const focused: (string | undefined)[] = []
    vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.id) })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Focus run')!.click() })
    expect(focused).toEqual([owner])
  })
})

describe('Job Activity Monitor run drawer', () => {
  it('routes a dismissed watch through View activity and Open Job to obtain the server time', async () => {
    const { fixture, service, id, button } = await mount()
    const { api, documents, starts, agentJobs, live } = fixture
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await act(async () => {
      service.toggleExpanded(id, undefined)
      documents.newQuery()
      await starts.start({
        action: 'startJob', connectionId: 'c1', requestId: crypto.randomUUID(),
        target: { kind: 'agentJob', name }, agentIdentity: { jobId: job }
      })
      agentJobs.dismiss(agentJobs.getSnapshot().jobs[0].key)
    })
    const bar = document.createElement('div')
    document.body.append(bar)
    const root = createRoot(bar)
    cleanups.unshift(() => { act(() => root.unmount()); bar.remove() })
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench, children: createElement(AgentStartReviews)
    })))
    await act(async () => bar.querySelector('button')!.click())
    const review = document.querySelector('[aria-label="Review Agent starts"]')!
    expect(review.textContent).toContain('Choose View activity, then Open Job to read the server time.')
    await act(async () => Array.from(review.querySelectorAll('button')).find(item => item.textContent === 'View activity')!.click())
    expect(documents.active?.id).toBe(id)
    expect(service.get(id)?.expanded).toMatchObject({ id: job, name, current: true })
    expect(starts.reviewGroups()[0].items[0].status).toContain('server time')

    api.describeObject.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, agentJobDocument: {
      login: 'sa', sysadmin: true, platform: 'windows', categories: [], steps: [], alertsEditable: false,
      mail: { checked: false, sysadmin: true }, job: {
        jobId: job, name, enabled: true, owner: 'sa', description: '', category: 'ETL', startStepId: 1,
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '',
        eventLogLevel: 0, deleteLevel: 0, created: '2026-01-01T00:00:00', modified: '2026-01-01T00:00:00', version: 1
      }
    } } })
    await act(async () => button('Open Job').click())
    expect(documents.active).toMatchObject({ kind: 'agentJob', connectionId: 'c1' })
    const header = live.handles.find(handle => handle.owner.key === 'agent-job:' + documents.active!.id)!
    expect(header.spec.args).toEqual({ watch: [job] })
    await act(async () => header.deliver({
      type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000,
        metrics: [4, null, 1, null, null, null, ...Array(12).fill(null), 20261115140000] }]
    }))
    expect(starts.reviewGroups()[0].items[0].status).toBe('Start accepted, outcome unknown')
    expect(api.executeObjectAction).toHaveBeenCalledOnce()
  })

  it('holds the inspected occurrence and its full message until View latest, even at the same timestamp', async () => {
    const { fixture, host, list, history, button } = await mount()
    const clipped = 'x'.repeat(agentLimits.gridMessageChars - 1) + '…'
    let finish!: () => void
    fixture.api.agentHistoryMessage.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { message: clipped.slice(0, -1) + 'Verified original text', elapsedMs: 1 } })
    }))
    await sample(list, 1, { 1: [result(11, clipped)] })
    expect(button('Open in tab').disabled).toBe(false)
    await sample(list, 2, { 1: [result(12, 'New occurrence')] })
    await act(async () => finish())
    expect(host.textContent).toContain('Verified original text')
    expect(host.textContent).not.toContain('New occurrence')
    const open = vi.spyOn(fixture.agentRuns, 'open').mockReturnValue('tab')
    const focus = vi.spyOn(fixture.documents, 'focusActive')
    await act(async () => button('Open in tab').click())
    expect(open).toHaveBeenCalledWith('c1', { job, instance: 11 }, name, 11)
    expect(focus).toHaveBeenCalledOnce()
    await act(async () => button('View latest').click())
    expect(host.textContent).toContain('New occurrence')
    expect(host.textContent).not.toContain('Verified original text')
    expect(history()).toHaveLength(0)
  })

  it('announces only a verified newer outcome, once, even when history was purged or cut', async () => {
    const { fixture, list } = await mount()
    const notify = vi.spyOn(fixture.notifications, 'notify')
    await sample(list, 1, { 1: [result(20, 'Inspected run')] })
    await sample(list, 2, { 1: [result(18, 'Older')] })
    await sample(list, 3, { 1: [] })
    await sample(list, 4, { 1: [result(22, 'Incomplete')] }, true)
    expect(notify).not.toHaveBeenCalled()
    await sample(list, 5, { 1: [result(22, 'Newer')] })
    await sample(list, 6, { 1: [result(22, 'Newer')] })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Newer run available') }))
  })

  it('waits through obsolete list revisions and disables opening cut summaries', async () => {
    const { list, host, button } = await mount()
    list.holdArgsApplied = true
    await sample(list, 1, { 1: [result(21, 'Obsolete result')] })
    expect(host.textContent).not.toContain('Obsolete result')
    expect(button('Open in tab').disabled).toBe(true)
    list.holdArgsApplied = false
    await sample(list, 2, { 1: [result(22, 'Unverified')] }, true)
    expect(host.textContent).toContain('Latest summary')
    expect(button('Open beside').disabled).toBe(true)
  })

  it('recovers the SSIS link after a Last run message is cut before a surrogate pair', async () => {
    const { fixture, host, list, button } = await mount()
    const prefix = 'x'.repeat(agentLimits.gridMessageChars - 2)
    const message = prefix + '😀 Package execution on IS Server failed. Execution ID: 42, Execution Status:4.'
    fixture.api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message, elapsedMs: 1 } })
    await sample(list, 1, { 1: [result(91, 'Outcome'), ['90', '1', 'Extract', 'Failed', stamp, '00:00:02', prefix + '…', 'error']] })
    expect(host.textContent).toContain(message)
    expect(button('SSIS execution 42').classList.contains('ui-button')).toBe(true)
    expect(button('Open Job').querySelector('[data-icon="agent-job"]')).not.toBeNull()
    expect(button('Open in tab').querySelector('[data-icon="go-to-file"]')).not.toBeNull()
    expect(host.querySelector('.agent-last-run-status [role="status"]')?.textContent).toBe('')
  })

  it('cancels an obsolete message, discards a mismatched reply and validates the source for Open beside', async () => {
    const { fixture, host, list, button, id } = await mount()
    const clipped = 'x'.repeat(agentLimits.gridMessageChars - 1) + '…'
    let finish!: () => void
    fixture.api.agentHistoryMessage.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { message: clipped.slice(0, -1) + 'Stale reply', elapsedMs: 1 } })
    }))
    fixture.api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { message: 'Wrong prefix', elapsedMs: 1 } })
    const beside = vi.spyOn(fixture.agentRuns, 'openBeside').mockReturnValue('tab')
    await sample(list, 1, { 1: [result(11, clipped)] })
    await act(async () => button('Open beside').click())
    expect(beside).toHaveBeenCalledWith(id, 'c1', { job, instance: 11 }, name, expect.any(Function), 11)
    const valid = beside.mock.calls[0][4]!
    expect(valid()).toBe(true)
    await sample(list, 2, { 1: [result(12, clipped)] })
    await act(async () => button('View latest').click())
    expect(valid()).toBe(false)
    expect(fixture.api.cancelObjectActions).toHaveBeenCalledWith([fixture.api.agentHistoryMessage.mock.calls[0][0].requestId])
    await act(async () => finish())
    expect(host.textContent).not.toContain('Stale reply')
    expect(host.textContent).not.toContain('Wrong prefix')
  })

  it('reports a failed Open without hiding the inspected grid and keeps following the current run', async () => {
    const { fixture, host, history, button } = await mount(true)
    await sample(history()[0], 1, { 0: [run(51)], 2: activity })
    await sample(history()[1], 1, { 0: [run(51)], 1: [step(51, 51)] })
    const report = vi.spyOn(fixture.commands, 'reportError')
    vi.spyOn(fixture.agentRuns, 'open').mockImplementationOnce(() => { throw new Error('This run is already opening.') })
    const grid = host.querySelector('.agent-last-run-grid')
    await act(async () => button('Open in tab').click())
    expect(report).toHaveBeenCalledWith('This run is already opening.')
    expect(host.querySelector('.agent-last-run-grid')).toBe(grid)
    expect(host.textContent).toContain('Message 51')
    expect(history()[1].disposed).toBe(true)
    await sample(history()[2], 1, { 0: [run(52, true)], 1: [step(51, 52), step(52, 52, true)] })
    expect(host.querySelector('.agent-last-run-status')?.textContent).toContain('has finished')
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.message).toContain('has finished')
  })

  it('hands the live reader to a fixed tab and offers Focus run without polling twice', async () => {
    const { fixture, id, history, button } = await mount(true)
    await sample(history()[0], 1, { 0: [run(51)], 2: activity })
    await sample(history()[1], 1, { 0: [run(51)], 1: [step(51, 51)] })
    await act(async () => button('Open in tab').click())
    const runTab = fixture.agentRuns.find('c1', { job, instance: 51 })!
    expect(runTab).toBeDefined()
    expect(history().every(handle => handle.disposed)).toBe(true)
    await act(async () => fixture.documents.activate(id))
    expect(history()).toHaveLength(2)
    await act(async () => button('Focus run').click())
    expect(fixture.documents.getSnapshot().activeId).toBe(runTab.id)
    expect(Object.keys(fixture.agentRuns.getSnapshot().documents)).toEqual([runTab.id])
  })

  it('restores a hidden last-run preview by the inspected identity after the list advances', async () => {
    const { fixture, host, list, history, button } = await mount()
    await sample(list, 1, { 1: [result(42, 'Original outcome')] })
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: false }))
    await sample(list, 2, { 1: [result(49, 'Later outcome')] })
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true }))
    expect(history()[0].spec.args).toMatchObject({ fixed: true, run: { job, instance: 42 } })
    expect(host.textContent).not.toContain('Later outcome')
    await sample(history()[0], 1, { 0: [run(42, true)], 1: [step(41, 42), step(42, 42, true)] })
    expect(host.textContent).toContain('Message 42')
    expect(history()[0].disposed).toBe(true)
    await act(async () => button('View latest').click())
    expect(host.textContent).toContain('Later outcome')
  })

  it('waits for a current row, confirms membership, then tracks the step into its outcome and releases the view', async () => {
    const { fixture, host, history, button } = await mount(true)
    const discovery = history()[0]
    await sample(discovery, 1, { 0: [run(11, true)], 2: activity })
    expect(host.textContent).toContain('Waiting for the first history row')
    expect(button('Open in tab').disabled).toBe(true)
    expect(discovery.spec.args).toEqual({ jobs: [job], discover: true })
    await sample(discovery, 2, { 0: [run(21)], 2: activity }, 'older')
    expect(discovery.disposed).toBe(true)
    expect(button('Open in tab').disabled).toBe(true)
    const exact = history()[1]
    expect(exact.spec.args).toEqual({ jobs: [job], fixed: true, run: { job, instance: 21 } })
    await sample(exact, 1, { 0: [run(21)], 1: [step(21, 21)] })
    expect(host.textContent).toContain('Message 21')
    expect(button('Open in tab').disabled).toBe(false)
    await sample(exact, 2, { 0: [run(22, true)], 1: [step(21, 22), step(22, 22, true)] })
    expect(exact.disposed).toBe(true)
    expect(host.textContent).toContain('The inspected run has finished.')
    const open = vi.spyOn(fixture.agentRuns, 'open').mockReturnValue('tab')
    await act(async () => button('Open in tab').click())
    expect(open).toHaveBeenCalledWith('c1', { job, instance: 22 }, name, 21)
    await act(async () => button('View current run').click())
    expect(history()).toHaveLength(3)
    expect(host.textContent).not.toContain('Message 21')
  })

  it.each([false, true])('announces once through hide, tab switch and reconnect (Current %s)', async current => {
    const { fixture, id, history, list } = await mount(current)
    const notify = vi.spyOn(fixture.notifications, 'notify')
    if (current) {
      await sample(history()[0], 1, { 0: [run(21)], 2: activity })
      await sample(history()[1], 1, { 0: [run(21)], 1: [step(21, 21)] })
    } else await sample(list, 1, { 1: [result(20, 'Inspected')] })
    const publish = async (seq: number) => {
      if (current) await sample(history().at(-1)!, seq, { 0: [run(22, true)], 1: [step(21, 22), step(22, 22, true)] })
      else await sample(list, seq, { 1: [result(22, 'Newer')] })
    }
    await publish(2)
    const message = current ? 'The inspected run has finished.' : 'Newer run available.'
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String), message: `${name} · ${message}` }))
    for (const editor of [false, true]) await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor }))
    await publish(3)
    await act(async () => { fixture.documents.newQuery() })
    await act(async () => fixture.documents.activate(id))
    await publish(4)
    await act(async () => fixture.connections.replace('c1', connectionInfo('c1', 2), connectionOptions))
    await publish(5)
    expect(notify.mock.calls.filter(([notice]) => notice.message.includes(message))).toHaveLength(1)
  })

  it('rejects wrong-run steps, retries by exact key and releases a hidden drawer', async () => {
    const { fixture, host, history, button } = await mount(true)
    await sample(history()[0], 1, { 0: [run(31)], 2: activity })
    await sample(history()[1], 1, { 0: [run(31)], 1: [step(31, 32)] })
    expect(host.textContent).not.toContain('Message 31')
    expect(button('Open in tab').disabled).toBe(true)
    await act(async () => button('Retry').click())
    expect(history()[2].spec.args).toMatchObject({ fixed: true, run: { job, instance: 31 } })
    await sample(history()[2], 1, { 0: [run(31)], 1: [step(31, 31)] })
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: false }))
    expect(history()[2].disposed).toBe(true)
    expect(host.textContent).not.toContain('Message 31')
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true }))
    expect(history()[3].spec.args).toMatchObject({ fixed: true, run: { job, instance: 31 } })
  })

  it('keeps a keyboard-selected step in the real grid across samples, promotion and hide/reveal', async () => {
    const { service, id, fixture, host, history, button } = await mount(true)
    const grid = () => host.querySelector<HTMLElement>('.agent-last-run-grid [role="grid"]')!
    const key = async (key: string) => act(async () => {
      grid().focus()
      grid().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    const selected = () => service.get(id)?.expanded?.step
    await sample(history()[0], 1, { 0: [run(71)], 2: activity })
    const exact = history()[1]
    await sample(exact, 1, { 0: [run(71, false, 2)], 1: [step(71, 71), step(72, 71)] })
    await key('ArrowDown')
    expect(selected()).toBe(72)
    expect(host.querySelector('.agent-last-run-message')?.textContent).toBe('Message 72')
    await sample(exact, 2, { 0: [run(71, false, 3)], 1: [step(71, 71), step(72, 71), step(73, 71)] })
    expect(selected()).toBe(72)
    await key('ArrowDown')
    expect(selected()).toBe(73)
    await key('ArrowUp')
    await sample(exact, 3, { 0: [run(74, true, 3)], 1: [step(71, 74), step(72, 74), step(73, 74), step(74, 74, true)] })
    expect(selected()).toBe(72)
    await key('ArrowDown')
    expect(selected()).toBe(73)
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: false }))
    await act(async () => fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true }))
    // The oldest step has been purged. Instance 73 is now the second row, previously the third.
    await sample(history()[2], 1, { 0: [run(74, true, 2)], 1: [step(72, 74), step(73, 74), step(74, 74, true)] })
    expect(selected()).toBe(73)
    await key('ArrowUp')
    expect(selected()).toBe(72)
    const beside = vi.spyOn(fixture.agentRuns, 'openBeside').mockReturnValue('tab')
    await act(async () => button('Open beside').click())
    expect(beside).toHaveBeenCalledWith(id, 'c1', { job, instance: 74 }, name, expect.any(Function), 72)
  })

  it.each(['stale', 'BUSY', 'BUDGET'] as const)('invalidates pending reads on %s and retries the same run', async reason => {
    const { history, host, button } = await mount(true)
    await sample(history()[0], 1, { 0: [run(81)], 2: activity })
    const exact = history()[1]
    await sample(exact, 1, { 0: [run(81)], 1: [step(81, 81)] })
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    await sample(exact, 2, { 0: [run(82, true)], 1: [step(81, 82), step(82, 82, true)] }, false, pending)
    const problem = reason === 'stale' ? { state: 'stale' } as const : { state: 'limited', reason, note: 'Live view limit' } as const
    await act(async () => exact.set({ probes: { [agentHistoryProbe]: { ...problem, intervalMs: 5000, effectiveIntervalMs: 5000 } } }))
    await act(async () => finish())
    expect(exact.disposed).toBe(true)
    expect(host.textContent).toContain(reason === 'stale' ? 'The run has stopped updating.' : 'Live view limit')
    expect(button('Open in tab').disabled).toBe(true)
    await act(async () => button('Retry').click())
    expect(history()[2].spec.args).toMatchObject({ fixed: true, run: { job, instance: 81 } })
  })

  it.each(['loss', 'replacement'])('waits for fresh last-run steps when the connection ID is reused after %s', async change => {
    const { fixture, service, id, host, list, history, button } = await mount()
    const clipped = 'x'.repeat(agentLimits.gridMessageChars - 1) + '…'
    const rows = [result(91, 'Outcome'), ['90', '1', 'Extract', 'Failed', stamp, '00:00:02', clipped, 'error']]
    const beside = vi.spyOn(fixture.agentRuns, 'openBeside').mockReturnValue('tab')
    const bindings: (number | undefined)[] = []
    const unsubscribe = list.owner.subscribe(() => bindings.push(list.owner.connectionGeneration?.()))
    expect(list.owner.connectionGeneration?.()).toBe(1)
    fixture.api.agentHistoryMessage
      .mockResolvedValueOnce({ ok: true, value: { message: clipped.slice(0, -1) + 'Old details', elapsedMs: 1 } })
      .mockResolvedValueOnce({ ok: true, value: { message: clipped.slice(0, -1) + 'Fresh details', elapsedMs: 1 } })
    await sample(list, 1, { 1: rows })
    expect(host.textContent).toContain('Old details')
    await act(async () => button('Open beside').click())
    const valid = beside.mock.calls[0][4]!
    expect(valid()).toBe(true)
    if (change === 'loss') {
      await act(async () => fixture.connections.markLostBefore(2))
      expect(service.get(id)?.lastRunPending).toBe(true)
    }
    await act(async () => fixture.connections.replace('c1', connectionInfo('c1', 2), connectionOptions))
    unsubscribe()
    expect(bindings.at(-1)).toBe(2)
    expect(service.isLive(id)).toBe(true)
    expect(service.get(id)?.expanded).toMatchObject({ run: { job, instance: 91 }, step: 90 })
    expect(valid()).toBe(false)
    const retained = list.table(agentJobsProbe, 1)!
    await act(async () => list.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{
      probe: agentJobsProbe, costMs: 0, effectiveIntervalMs: 5000, resorted: true,
      tables: [{ table: 1, revision: retained.revision!, descriptor: retained.descriptor }]
    }] }))
    expect(service.get(id)?.lastRunPending).toBe(true)
    expect(host.textContent).not.toContain('Old details')
    expect(host.querySelector('.agent-last-run-grid')).toBeNull()
    expect(button('Open in tab').disabled).toBe(true)
    expect(button('Open beside').disabled).toBe(true)
    expect(fixture.api.agentHistoryMessage).toHaveBeenCalledOnce()
    await sample(list, 3, { 1: rows })
    expect(service.get(id)?.lastRunPending).toBe(false)
    expect(host.textContent).toContain('Fresh details')
    expect(host.textContent).not.toContain('Old details')
    expect(button('Open in tab').disabled).toBe(false)
    expect(button('Open beside').disabled).toBe(false)
    expect(valid()).toBe(false)
    expect(history()).toHaveLength(0)
  })

  it('reopens the inspected Current run on a reused connection without waiting for a Last run sample', async () => {
    const { fixture, service, id, history, button } = await mount(true)
    await sample(history()[0], 1, { 0: [run(51)], 2: activity })
    await sample(history()[1], 1, { 0: [run(51)], 1: [step(51, 51)] })
    await act(async () => fixture.connections.replace('c1', connectionInfo('c1', 2), connectionOptions))
    expect(service.get(id)?.lastRunPending).toBe(false)
    expect(history()[1].disposed).toBe(true)
    expect(history()[2].spec.args).toMatchObject({ fixed: true, run: { job, instance: 51 } })
    expect(button('Open in tab').disabled).toBe(true)
    await sample(history()[2], 2, { 0: [run(51)], 1: [step(51, 51)] })
    expect(button('Open in tab').disabled).toBe(false)
  })

  it('opens Last run when View activity finds that a started job has already finished, while Current run still reports idle', async () => {
    const { service, id, host, list, history, button } = await mount(true)
    const idle = [[job, name, 'sa', 'No', 'Yes']]
    await sample(history()[0], 1, { 0: [run(11, true)], 2: idle })
    expect(service.get(id)?.expanded?.current).toBe(false)
    await sample(list, 1, { 1: [result(11, 'Completed run')] })
    expect(host.textContent).toContain('Completed run')
    expect(host.textContent).not.toContain('This job is not running.')
    // Choosing Current run explicitly still reports that the job is not running.
    await act(async () => button('Current run').click())
    expect(service.get(id)?.expanded?.current).toBe(true)
    await sample(history().at(-1)!, 2, { 0: [run(11, true)], 2: idle })
    expect(service.get(id)?.expanded?.current).toBe(true)
    expect(host.textContent).toContain('This job is not running.')
  })

  it('waits on Current run while a requested start has not begun, and never shows the run before it', async () => {
    const { fixture, service, id, host, list, history } = await mount()
    fixture.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await act(async () => {
      await fixture.starts.start({
        action: 'startJob', connectionId: 'c1', requestId: crypto.randomUUID(), target: { kind: 'agentJob', name }, agentIdentity: { jobId: job }
      }, stamp)
      service.viewRunActivity('c1', job, name)
    })
    expect(fixture.starts.pending('c1', job.toUpperCase())).toBe(true)
    // Agent has only taken the request: the job is not running yet, and its last run is the one before.
    const idle = [[job, name, 'sa', 'No', 'Yes']]
    await sample(list, 1, { 1: [result(11, 'The run before')] })
    await sample(history().at(-1)!, 1, { 0: [run(11, true)], 2: idle })
    await sample(history().at(-1)!, 2, { 0: [run(11, true)], 2: idle })
    expect(service.get(id)?.expanded?.current).toBe(true)
    expect(host.textContent).not.toContain('The run before')
    // Then it begins it, and the drawer has the run that was started.
    await sample(history().at(-1)!, 3, { 0: [run(21), run(11, true)], 2: activity })
    await sample(history().at(-1)!, 4, { 0: [run(21)], 1: [step(21, 21)] })
    expect(service.get(id)?.expanded).toMatchObject({ current: true, run: { job, instance: 21 } })
    expect(host.textContent).toContain('Message 21')
  })

  it('goes to Last run when the grid shows the end of the run, without another history sample', async () => {
    const { fixture, service, id, history } = await mount(true)
    let pending = true, ended: number | undefined
    vi.spyOn(fixture.starts, 'pending').mockImplementation(() => pending)
    vi.spyOn(fixture.starts, 'lastEnded').mockImplementation(() => ended)
    // Running, with no row yet: the sample does not call it idle.
    await sample(history()[0], 1, { 0: [run(11, true)], 2: activity })
    expect(service.get(id)?.expanded?.current).toBe(true)
    pending = false; ended = 20261115120004
    await act(async () => { (fixture.starts as unknown as { changed(): void }).changed() })
    expect(service.get(id)?.expanded?.current).toBe(false)
  })

  it('stays on Current run when a start is only acknowledged while the job waits for its first row', async () => {
    const { fixture, service, id, history } = await mount(true)
    const pending = vi.spyOn(fixture.starts, 'pending').mockReturnValue(true)
    await sample(history()[0], 1, { 0: [run(11, true)], 2: activity })
    pending.mockReturnValue(false)
    await act(async () => { (fixture.starts as unknown as { changed(): void }).changed() })
    expect(service.get(id)?.expanded?.current).toBe(true)
  })

  it('goes to Last run once the requested run has been seen to end', async () => {
    const { fixture, service, id, history } = await mount(true)
    const pending = vi.spyOn(fixture.starts, 'pending').mockReturnValue(true)
    const idle = [[job, name, 'sa', 'No', 'Yes']]
    await sample(history()[0], 1, { 0: [run(11, true)], 2: idle })
    expect(service.get(id)?.expanded?.current).toBe(true)
    pending.mockReturnValue(false)
    await sample(history()[0], 2, { 0: [run(11, true)], 2: idle })
    expect(service.get(id)?.expanded?.current).toBe(false)
  })

  it('cancels message reads and blocks drawer actions on a lost connection with its id retained', async () => {
    const { fixture, service, id, host, list, button } = await mount()
    const clipped = 'x'.repeat(agentLimits.gridMessageChars - 1) + '…'
    let finish!: () => void
    fixture.api.agentHistoryMessage.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: { message: clipped.slice(0, -1) + 'Late message', elapsedMs: 1 } })
    }))
    await sample(list, 1, { 1: [result(91, clipped)] })
    await act(async () => fixture.connections.markLostBefore(2))
    expect(service.get(id)?.connectionId).toBe('c1')
    expect(service.isLive(id)).toBe(false)
    expect(fixture.api.cancelObjectActions).toHaveBeenCalledWith([fixture.api.agentHistoryMessage.mock.calls[0][0].requestId])
    await act(async () => finish())
    expect(host.textContent).not.toContain('Late message')
    for (const label of ['Open in tab', 'Open beside', 'Open Job', 'Log File Viewer']) expect(button(label).disabled).toBe(true)
  })
})
