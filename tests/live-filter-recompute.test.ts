// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import BigQueryJobHistory from '../src/renderer/src/bigquery/JobHistory'
import SsisOperations from '../src/renderer/src/ssis/SsisOperations'
import { focusOperations } from '../src/renderer/src/ssis/SsisOperationsService'
import AgentJobHistory, { HistoryBarRing } from '../src/renderer/src/agent/JobHistory'
import { JobHistoryService } from '../src/renderer/src/agent/JobHistoryService'
import ProcessesPane from '../src/renderer/src/activity/panes/ProcessesPane'
import { usePendingFilter } from '../src/renderer/src/activity/panes/ResourcePanes'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { agentHistoryProbe } from '../src/shared/agent/history'
import type { ConnectionInfo } from '../src/shared/contracts'
import { jobHistoryProbe } from '../src/shared/bigquery/history'
import { liveProbes } from '../src/shared/live/catalog'
import type { SsisExecutionModel } from '../src/shared/ssis/schema'
import { fakeLive, type FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(fn => fn()) })

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const bqConnection = (): ConnectionInfo => ({
  ...connectionInfo('bq1'),
  providerId: 'bigquery',
  server: 'varia-alpha',
  database: '',
  login: 'ada@example.com'
})

function historyTable(tableIndex: number, rows: string[][]): LiveTable {
  const columns = liveProbes[agentHistoryProbe].tables![tableIndex].columns.map(col => ({ name: col.name, dataType: col.dataType }))
  const snapshot = { rowsAvailable: rows.length, rowsExpected: rows.length, state: 'complete', columns, truncated: false }
  return {
    handle: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number) => {
        const slice = rows.slice(first, first + count)
        return { first, count: slice.length, colStart: 0, colEnd: columns.length, text: slice.flat(), flags: new Uint8Array(slice.length * columns.length) }
      }
    },
    descriptor: { rowsAvailable: rows.length, truncated: false, columns }
  } as unknown as LiveTable
}

function historyRow(tableIndex: number, values: Record<string, string>): string[] {
  return liveProbes[agentHistoryProbe].tables![tableIndex].columns.map(col => values[col.id] ?? '')
}

describe('Live filter recompute & UI interaction regressions', () => {
  it('H12: BigQuery Job History Clear filters covers Search + uncommitted drafts and avoids blur-before-click double updates', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connections.add(bqConnection(), { provider: 'bigquery', project: 'varia-alpha', label: 'Analytics', authMode: 'bigqueryOAuth' } as never)
    const id = fixture.jobHistory.open('bq1')
    const handle = fixture.live.handles.at(-1) as FakeLiveHandle

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(BigQueryJobHistory, { documentId: id }) }))
      await settled()
    })

    // Until the first answer the page says it is reading, on the status line that keeps the grid in place and in the list.
    expect(host.querySelector('.bq-jobs-status > p')?.textContent).toBe('Reading jobs…')
    expect(host.querySelector('.agent-jobs-empty')?.textContent).toContain('Reading jobs…')

    const search = document.getElementById(`${id}-jobs-search`) as HTMLInputElement
    const statements = document.getElementById(`${id}-jobs-statements`) as HTMLInputElement
    const clearBtn = host.querySelector<HTMLButtonElement>('button.ssis-filter-clear')!
    expect(clearBtn.disabled).toBe(true)

    // Typing an uncommitted draft enables Clear filters; clicking Clear prevents blur-commit and never fires an intermediate search.
    const probesBefore = handle.probes.length
    await act(async () => {
      search.focus()
      setInputValue(search, 'orders')
    })
    expect(clearBtn.disabled).toBe(false)
    expect(fixture.jobHistory.get(id)?.text).toBe('')
    const clearMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      clearBtn.dispatchEvent(clearMouseDown)
      clearBtn.click()
    })
    expect(clearMouseDown.defaultPrevented).toBe(true)
    expect(search.value).toBe('')
    expect(fixture.jobHistory.get(id)?.text).toBe('')
    expect(handle.probes.slice(probesBefore).some(entry => (entry.patch.filter as { text?: string } | undefined)?.text === 'orders')).toBe(false)

    // Committed Search alone enables Clear filters and clicking Clear resets state.text.
    await act(async () => {
      setInputValue(search, 'billing')
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(fixture.jobHistory.get(id)?.text).toBe('billing')
    expect(clearBtn.disabled).toBe(false)
    await act(async () => { clearBtn.click() })
    expect(fixture.jobHistory.get(id)?.text).toBe('')
    expect(search.value).toBe('')

    // Clicking a State chip with an uncommitted Statements draft merges the draft into ONE service.update (preventing blur double-update).
    const updateSpy = vi.spyOn(fixture.jobHistory, 'update')
    await act(async () => {
      statements.focus()
      setInputValue(statements, 'MERGE')
    })
    const failedChip = [...host.querySelectorAll<HTMLButtonElement>('button.chip')].find(btn => btn.textContent?.includes('Failed'))!
    const chipMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      failedChip.dispatchEvent(chipMouseDown)
      failedChip.click()
    })
    expect(chipMouseDown.defaultPrevented).toBe(true)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(fixture.jobHistory.get(id)?.filters).toMatchObject({ states: ['failed'], statements: ['MERGE'] })
  })

  it('BigQuery Job History says what failed, what a pause left unread, and withdraws a question whose tab is hidden', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connections.add(bqConnection(), { provider: 'bigquery', project: 'varia-alpha', label: 'Analytics', authMode: 'bigqueryOAuth' } as never)
    const id = fixture.jobHistory.open('bq1'), service = fixture.jobHistory
    const handle = fixture.live.handles.at(-1) as FakeLiveHandle
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const show = (visible = true) => act(async () => {
      root.render(visible ? createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(BigQueryJobHistory, { documentId: id }) }) : null)
      await settled()
    })
    const line = () => host.querySelector('.bq-jobs-status > p')!.textContent
    const list = () => host.querySelector('.agent-jobs-empty')
    const press = (within: ParentNode | null, name: string) => act(async () => { [...within!.querySelectorAll('button')].find(button => button.textContent === name)!.click(); await settled() })
    const chip = () => host.querySelector<HTMLButtonElement>('.document-kept-chip')
    const paused = 'Paused before the jobs of this scope and range were read'
    await show()

    // Paused before the first sample: the list says so and goes on from there.
    await act(async () => { service.togglePause(id); await settled() })
    expect([line(), list()?.textContent]).toEqual([paused, 'Paused before the jobs were readResume'])
    expect(host.querySelector('.bq-jobs-status button')).toBeNull()
    await press(list(), 'Resume')
    expect([handle.paused, list()?.textContent]).toEqual([[true, false], 'Reading jobs…'])

    // A read that fails with no job to keep: the list's own area says why, with Retry, and no chip repeats it.
    const failing = { status: 'live', probes: { [jobHistoryProbe]: { state: 'failing', error: { code: 'QUOTA', message: 'BigQuery refused the listing.' } } } }
    await act(async () => { handle.set(failing as never); await settled() })
    expect([line(), chip()]).toEqual(['Jobs not read', null])
    expect(list()?.textContent).toContain('BigQuery refused the listing.')
    const asked = handle.refreshes
    await press(list(), 'Retry')
    expect(handle.refreshes).toBe(asked + 1)

    // With jobs on screen they stay, and the header's chip says it and offers Retry.
    const columns = liveProbes[jobHistoryProbe].tables![0].columns, snapshot = { rowsAvailable: 2, rowsExpected: 2, state: 'complete', columns, truncated: false }
    handle.tables.set(`${jobHistoryProbe}:0`, { handle: { getSnapshot: () => snapshot, subscribe: () => () => {}, getWindow: () => new Promise(() => {}) }, descriptor: { rowsAvailable: 2, truncated: false, columns } } as unknown as LiveTable)
    const sample = () => act(async () => {
      handle.deliver({ samples: [{ probe: jobHistoryProbe, status: [{ id: 'held', value: 2 }, { id: 'open', value: 0 }] }] } as never)
      await settled()
    })
    await sample()
    await act(async () => { handle.set({ ...failing } as never); await settled() })
    expect([line(), list(), chip()?.textContent]).toEqual(['2 jobs', null, 'Jobs not read'])
    await act(async () => { chip()!.click(); await settled() })
    const popover = document.querySelector('.state-chip-popover')
    expect(popover?.textContent).toContain('BigQuery refused the listing.')
    await press(popover, 'Retry')
    expect(handle.refreshes).toBe(asked + 2)
    await act(async () => { handle.set({ status: 'live', probes: {} }); await settled() })
    expect(chip()).toBeNull()

    // Another range while paused: the jobs under it are the last range's, so the status line says it was not read.
    await act(async () => { service.togglePause(id); await settled() })
    expect([line(), host.querySelector('.bq-jobs-status button')]).toEqual(['2 jobs', null])
    await act(async () => { service.update(id, current => ({ ...current, hours: 168 })); await settled() })
    expect([line(), host.querySelector('.bq-jobs-status [role="status"]')?.textContent, list()]).toEqual([paused, paused, null])
    const focus = vi.spyOn(service, 'focus')
    await press(host.querySelector('.bq-jobs-status'), 'Resume')
    expect([handle.paused.at(-1), line(), focus.mock.calls]).toEqual([false, 'Reading jobs…', [[id]]])

    // A sample of the last range that was already on its way brings its counts back neither now nor once the read fails; the
    // state filter changed since does not hold back the first sample of this range.
    handle.holdArgsApplied = true
    await sample()
    expect(line()).toBe('Reading jobs…')
    await act(async () => { handle.set({ ...failing } as never); await settled() })
    expect(line()).toBe('Jobs not read')
    await act(async () => { handle.set({ status: 'live', probes: {} }); await settled() })
    handle.holdArgsApplied = false
    await sample()
    expect(line()).toBe('2 jobs')
    handle.holdArgsApplied = true
    await act(async () => { service.update(id, current => ({ ...current, states: ['failed'] })); await settled() })
    await act(async () => { handle.deliver({ samples: [{ probe: jobHistoryProbe, status: [{ id: 'held', value: 3 }, { id: 'open', value: 0 }] }] } as never); await settled() })
    expect(line()).toBe('3 jobs')
    handle.holdArgsApplied = false

    // Pressing elsewhere answers no and leaves the focus where the press puts it; a question withdrawn while it has the focus
    // hands it to the jobs.
    const ask = (confirm?: object) => act(async () => { (service as unknown as { patch(id: string, change: object): void }).patch(id, { confirm }); await settled() })
    const question = { action: 'cancel', job: { jobId: 'job_1' }, question: 'Cancel job job_1?' }
    const refocused = vi.fn()
    ;(service as unknown as { options: { focus(id: string): void } }).options.focus = refocused
    await ask(question)
    await act(async () => { host.querySelector<HTMLInputElement>('input')!.focus(); service.answerConfirm(id, false, false); await settled() })
    expect([service.get(id)?.confirm, refocused.mock.calls]).toEqual([undefined, []])
    await ask(question)
    await act(async () => { document.querySelector<HTMLButtonElement>('.bq-jobs-confirm [data-autofocus]')!.focus(); await settled() })
    focus.mockClear()
    await ask()
    expect(focus.mock.calls).toEqual([[id]])

    // A question goes with its page: hidden, it is answered no and the job runs on.
    await sample()
    const answer = vi.spyOn(service, 'answerConfirm')
    await act(async () => { (service as unknown as { patch(id: string, change: object): void }).patch(id, { confirm: { action: 'cancel', job: { jobId: 'job_1' }, question: 'Cancel job job_1?' } }); await settled() })
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Cancel job job_1?')
    expect(answer).not.toHaveBeenCalled()
    await show(false)
    expect([service.get(id)?.confirm, document.querySelector('[role="alertdialog"]'), answer.mock.calls.every(call => call[1] === false), answer.mock.calls.length > 0]).toEqual([undefined, null, true, true])
  })

  it("chooses the highlighted operation as a row's menu opens, before the menu reads which commands work", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.operations.open('c1', 'operations')
    const pane = document.body.appendChild(document.createElement('div'))
    cleanups.push(() => pane.remove())
    fixture.menuTargets.register(pane, () => ({ kind: 'ssisOperations', tabId: id }))
    const chosen = vi.spyOn(fixture.operations, 'chooseHighlighted'), judged = vi.spyOn(fixture.commands, 'isEnabled')
    await act(async () => { fixture.menus.openForElement(pane, { keyboard: true }) })
    expect(chosen.mock.calls).toEqual([[id]])
    expect(judged).toHaveBeenCalled()
    expect(chosen.mock.invocationCallOrder[0]).toBeLessThan(judged.mock.invocationCallOrder[0]!)
    // The app's own menus are made with the same step.
    expect(readFileSync('src/renderer/src/core/workbench.ts', 'utf8')).toMatch(/new MenuService\(\{[^]*?opens: operations\.menuOpens/)
  })

  it('says on the paused Operations page that its filters wait, and that there is no match only once they are read', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.operations.open('c1', 'operations')
    const handle = fixture.live.handles.at(-1) as FakeLiveHandle
    handle.set({ status: 'live' })
    handle.tables.set('ssis.operations.list:0', { mode: 'snapshot', descriptor: { rowsAvailable: 0, truncated: false, columns: [] }, handle: { getSnapshot: () => ({ rowsAvailable: 0, state: 'complete' }), subscribe: () => () => {} } } as unknown as LiveTable)
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisOperations, { documentId: id }) })); await settled() })
    const said = () => [host.querySelector('.live-pill')?.textContent, host.querySelector('.ssis-operations-empty')?.textContent]
    await act(async () => { fixture.operations.togglePause(id) })
    expect(host.querySelector('button[data-command="ssis.refreshOperations"]')).toMatchObject({ disabled: true, title: expect.stringContaining('Resume first') })
    expect(said()[0]).toBe('Paused')
    // Rows the list holds may answer a filter, so nothing says that it waits until the backend has.
    await act(async () => { fixture.operations.update(id, filters => ({ ...filters, statuses: [4] })) })
    expect(said()).toEqual(['Paused', expect.stringContaining('No operations match the filters')])
    await act(async () => { fixture.operations.update(id, filters => ({ ...filters, folder: 'Sales' })); handle.argsWait('ssis.operations.list', true) })
    expect(said()).toEqual(['Paused · filters apply when you resume', expect.stringContaining('Operations are paused')])
    // Resume goes with the note it is in, so the list takes the keyboard.
    fixture.operations.focus = focusOperations
    const resume = [...host.querySelectorAll<HTMLButtonElement>('.ssis-operations-empty button')].find(button => button.textContent === 'Resume')!
    await act(async () => { resume.focus(); resume.click(); await settled() })
    expect(document.activeElement?.closest('.ssis-operations-grid') && document.activeElement?.getAttribute('role')).toBe('grid')
    await act(async () => { handle.argsWait('ssis.operations.list', false) })
    expect(said()[1]).toContain('No operations match the filters')
  })

  it('H14: SSIS Operations Clear filters covers uncommitted drafts and chip clicks merge drafts in a single update', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.operations.open('c1', 'operations')

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisOperations, { documentId: id }) }))
      await settled()
    })

    const folder = document.getElementById(`${id}-filter-folder`) as HTMLInputElement
    const clearBtn = host.querySelector<HTMLButtonElement>('button.ssis-filter-clear')!
    expect(clearBtn.getAttribute('aria-disabled')).toBe('true')

    // Uncommitted Folder draft enables Clear filters; clicking Clear prevents blur-commit and never sends the draft folder.
    const handle = fixture.live.handles.at(-1) as FakeLiveHandle
    const argsBefore = handle.args.length
    await act(async () => {
      folder.focus()
      setInputValue(folder, 'Finance')
    })
    expect(clearBtn.hasAttribute('aria-disabled')).toBe(false)
    const clearMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      clearBtn.dispatchEvent(clearMouseDown)
      clearBtn.click()
    })
    expect(clearMouseDown.defaultPrevented).toBe(true)
    expect(handle.args.slice(argsBefore).some(arg => (arg as { folder?: string }).folder === 'Finance')).toBe(false)
    expect(folder.value).toBe('')
    expect(fixture.operations.get(id)?.filters.folder).toBeUndefined()

    // Clicking a Status chip with an uncommitted Folder draft combines both into ONE update call.
    const updateSpy = vi.spyOn(fixture.operations, 'update')
    await act(async () => {
      folder.focus()
      setInputValue(folder, 'Finance')
    })
    const failedChip = [...host.querySelectorAll<HTMLButtonElement>('button.chip')].find(btn => btn.textContent?.includes('Failed'))!
    const chipMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      failedChip.dispatchEvent(chipMouseDown)
      failedChip.click()
    })
    expect(chipMouseDown.defaultPrevented).toBe(true)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(fixture.operations.get(id)?.filters).toMatchObject({ folder: 'Finance', statuses: [4] })

    // Clicking a KPI tile with an uncommitted Folder draft prevents blur and merges draft + tile into ONE update call.
    updateSpy.mockClear()
    await act(async () => {
      folder.focus()
      setInputValue(folder, 'Payroll')
    })
    const failedTile = [...host.querySelectorAll<HTMLButtonElement>('button.ssis-tile')].find(btn => btn.getAttribute('aria-label')?.startsWith('Failed'))!
    const tileMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      failedTile.dispatchEvent(tileMouseDown)
      failedTile.click()
    })
    expect(tileMouseDown.defaultPrevented).toBe(true)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(fixture.operations.get(id)?.filters).toMatchObject({ folder: 'Payroll' })
  })

  it('H8: finished untruncated SSIS execution keeps message chips enabled offline and filters messages in memory', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const execModel: SsisExecutionModel = {
      overview: {
        id: 77, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', executedAs: 'sa', caller: 'sa', use32bit: false, status: 4,
        created: '2026-11-15T02:30:58+00:00', started: '2026-11-15T02:31:00+00:00', ended: '2026-11-15T02:32:00+00:00', now: '2026-11-15T03:00:00+00:00'
      },
      counts: [{ type: 120, count: 1 }, { type: 70, count: 2 }],
      messages: [
        { id: 3, time: '2026-11-15T02:32:00+00:00', type: 120, source: 'Load facts', message: 'Error happened' },
        { id: 2, time: '2026-11-15T02:31:30+00:00', type: 70, source: 'Load facts', message: 'Info 1' },
        { id: 1, time: '2026-11-15T02:31:00+00:00', type: 70, source: 'Rebuild', message: 'Info 2' }
      ],
      truncated: false,
      tasks: [{ path: '\\Daily\\Load facts', name: 'Load facts', started: '2026-11-15T02:31:00+00:00', ended: '2026-11-15T02:32:00+00:00', durationMs: 60000, runs: 1, failed: true }],
      tasksTruncated: false,
      parameters: [],
      runs: [{ id: 77, status: 4, started: '2026-11-15T02:31:00+00:00', ended: '2026-11-15T02:32:00+00:00' }]
    }
    fixture.api.executionSsis.mockResolvedValue({ ok: true, value: { model: execModel, elapsedMs: 1 } })
    fixture.panes.set({ ...fixture.panes.getSnapshot(), editor: true })
    const id = fixture.operations.openExecution('c1', 77)
    await settled()
    // Disconnect the server: untruncated finished run messages are all local.
    fixture.connections.remove('c1')
    const sqlCallsBefore = fixture.api.executionSsis.mock.calls.length

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SsisOperations, { documentId: id }) }))
      await settled()
    })

    const errorChip = [...host.querySelectorAll<HTMLButtonElement>('button.chip')].find(btn => btn.textContent?.includes('Error'))!
    expect(errorChip.disabled).toBe(false)
    expect(host.querySelector('.ssis-run-note')?.textContent).toContain('3 messages, newest first.')
    await act(async () => { errorChip.click(); await settled() })
    expect(fixture.api.executionSsis).toHaveBeenCalledTimes(sqlCallsBefore)
    expect(host.querySelector('.ssis-run-note')?.textContent).toContain('1 message, newest first.')
  })

  it('M1: ProcessesPane FilterBox commits empty-string clears immediately without waiting 300 ms', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.activity.open('c1')
    fixture.activity.setProcessesFilter(id, { text: 'sa' })
    const handle = fixture.activity.handle(id)!

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(ProcessesPane, {
          state: fixture.activity.get(id)!, handle, snapshot: handle.getSnapshot(),
          facts: { facets: {}, status: {} }, labelledBy: 'sessions-tab'
        })
      }))
    })

    const input = document.getElementById(`activity-${id}-processes-filter`) as HTMLInputElement
    expect(input.value).toBe('sa')
    await act(async () => { setInputValue(input, '') })
    expect(fixture.activity.get(id)?.processes.text).toBe('')
  })

  it('M20: usePendingFilter ignores unrelated in-flight ticks and clears once argsState.appliedSeq reaches seq', () => {
    let latest = false
    function Probe({ filterKey, resultId, args }: { filterKey: string; resultId: number | undefined; args: { seq: number; appliedSeq: number } }) {
      latest = usePendingFilter(filterKey, resultId, args)
      return null
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()) })

    act(() => { root.render(createElement(Probe, { filterKey: 'all', resultId: 10, args: { seq: 0, appliedSeq: 0 } })) })
    expect(latest).toBe(false)
    // Filter changes and bumps args.seq to 1: pending becomes true.
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 10, args: { seq: 1, appliedSeq: 0 } })) })
    expect(latest).toBe(true)
    // Unrelated in-flight periodic tick advances resultId to 11 while appliedSeq is still 0: stays pending!
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 11, args: { seq: 1, appliedSeq: 0 } })) })
    expect(latest).toBe(true)
    // Backend recompute / post-ack tick advances appliedSeq to 1: clears pending!
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 12, args: { seq: 1, appliedSeq: 1 } })) })
    expect(latest).toBe(false)
    // Toggling to 'rows' then immediately back to already-applied 'log' while still pending clears pending immediately ONLY if table hasn't changed.
    act(() => { root.render(createElement(Probe, { filterKey: 'rows', resultId: 12, args: { seq: 2, appliedSeq: 1 } })) })
    expect(latest).toBe(true)
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 12, args: { seq: 3, appliedSeq: 1 } })) })
    expect(latest).toBe(false)
    // If B's table (resultId 13) ALREADY landed before toggling back to A (seq 5), pending stays true until appliedSeq catches up.
    act(() => { root.render(createElement(Probe, { filterKey: 'rows', resultId: 12, args: { seq: 4, appliedSeq: 3 } })) })
    expect(latest).toBe(true)
    act(() => { root.render(createElement(Probe, { filterKey: 'rows', resultId: 13, args: { seq: 4, appliedSeq: 4 } })) })
    expect(latest).toBe(false)
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 13, args: { seq: 5, appliedSeq: 4 } })) })
    expect(latest).toBe(true)
    act(() => { root.render(createElement(Probe, { filterKey: 'log', resultId: 14, args: { seq: 5, appliedSeq: 5 } })) })
    expect(latest).toBe(false)
  })

  it('P11: Agent JobHistory skips re-renders on unchanged 1,000-row live ticks, bounds getWindow by window size, and HistoryBarRing updates in place', async () => {
    const ring = new HistoryBarRing(1000)
    const sampleBar = (instance: number, seconds: number) => ({
      key: { job: '11111111-1111-1111-1111-111111111111', instance }, keyText: `11111111-1111-1111-1111-111111111111:${instance}`,
      started: '2026-11-01 02:00:00', outcome: 'succeeded' as const, outcomeLabel: 'Succeeded', seconds, duration: '00:00:10', height: 0.5, message: '', label: ''
    })
    ring.replace([sampleBar(1, 10), sampleBar(2, 20), sampleBar(3, 5)])
    expect(ring.length).toBe(3)
    expect(ring.revision).toBe(1)
    expect(ring.lastTime).toBe(2)
    expect(ring.value(1, 0)).toBe(20)
    expect(ring.minMax(0, 0, 3)).toEqual([5, 20])
    expect(ring.range(1, 2)).toEqual({ first: 1, count: 2 })
    ring.replace([sampleBar(4, 30)])
    expect(ring.length).toBe(1)
    expect(ring.revision).toBe(2)
    expect(ring.value(0, 0)).toBe(30)

    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const live = fakeLive()
    const history = new JobHistoryService({
      api: fixture.api, live, connectionOf: () => 'c1', visible: () => true, subscribe: () => () => {}, newId: () => 'req-1'
    })
    cleanups.push(() => history.dispose())
    const jobId = '11111111-1111-1111-1111-111111111111'
    const model: AgentJobDocumentModel = {
      job: {
        jobId, name: 'Nightly load', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
        netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1,
        lastRun: '2026-11-20T02:00:00', lastOutcome: 0
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: [uncategorizedCategory], owners: ['sa'], steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL' }],
      alerts: [], alertsEditable: true, mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Ops' }
    }
    const state = { id: 'doc-1', server: 'srv', label: 'srv', phase: 'ready' as const, model, section: 'history' as const } as never
    const service = { ...fixture.jobDocuments, history } as never
    const workbenchWithTheme = {
      ...fixture,
      theme: { getSnapshot: () => ({ active: { colors: { 'editor.background': '#1e1e1e', 'editor.foreground': '#d4d4d4', 'charts.blue': '#3794ff', 'charts.red': '#f14c4c', 'charts.orange': '#d18616', 'charts.gray': '#808080', 'charts.yellow': '#cca700', 'charts.purple': '#b180d7', 'charts.lines': '#444444', 'charts.foreground': '#cccccc' } } }), subscribe: () => () => {} }
    }
    let renders = 0
    let rowRenders = 0
    const onRowRender = () => { rowRenders++ }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: workbenchWithTheme as unknown as Workbench,
        children: createElement(Profiler, { id: 'jh', onRender: () => { renders++ } }, createElement(AgentJobHistory, { state, model, service, onRowRender }))
      }))
      await settled()
    })
    const handle = live.handles[0] as FakeLiveHandle
    const rows1000 = Array.from({ length: 1000 }, (_, i) => historyRow(0, {
      runKey: `${jobId}:${1000 - i}`,
      runDate: '2026-11-01 02:00:00',
      runOutcome: 'Succeeded',
      runDuration: '00:01:00',
      runMessage: 'The job succeeded.  The Job was invoked by Schedule 4 (Nightly).  The last step to run was step 1 (Extract).'
    }))
    const stepRows = [historyRow(1, { stepInstance: '1000', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded' })]
    const usualRows = [historyRow(3, { usualStep: '0', usualSeconds: '60', usualRuns: '10' })]
    const readBytes: { count: number; utf16Bytes: number }[] = []
    const makeMeasuredRunTable = (rows: ReturnType<typeof historyRow>[], revision: number) => {
      const base = historyTable(0, rows)
      return {
        ...base,
        revision,
        handle: {
          getWindow: async (first: number, count: number, opts?: unknown) => {
            const result = await (base.handle as { getWindow: (f: number, c: number, o?: unknown) => Promise<{ count: number; text: string[] }> }).getWindow(first, count, opts)
            const utf16Bytes = result.text.reduce((sum, cell) => sum + cell.length * 2, 0)
            readBytes.push({ count: result.count, utf16Bytes })
            return result
          }
        }
      }
    }
    const deliverBackendTick = async (seq: number, sampledAt: number, runRows: ReturnType<typeof historyRow>[]) => {
      handle.tables.set(`${agentHistoryProbe}:0`, makeMeasuredRunTable(runRows, seq) as never)
      handle.tables.set(`${agentHistoryProbe}:1`, { ...historyTable(1, stepRows), revision: seq } as never)
      handle.tables.set(`${agentHistoryProbe}:3`, { ...historyTable(3, usualRows), revision: seq } as never)
      await act(async () => {
        handle.deliver({
          type: 'live.tick',
          seq,
          sampledAt,
          samples: [{
            probe: agentHistoryProbe,
            costMs: 1,
            effectiveIntervalMs: 15000,
            tables: [
              { table: 0, revision: seq, rows: runRows.length },
              { table: 1, revision: seq, rows: stepRows.length },
              { table: 2, revision: seq, rows: 0 },
              { table: 3, revision: seq, rows: usualRows.length }
            ] as never
          }]
        })
        await settled()
      })
    }

    // Initial backend-shaped tick at default window 50 -> reads only 50 rows (~20x less than 1,000); follow-up tick loads step rows for selected run 1000.
    await deliverBackendTick(1, 1000, rows1000)
    await deliverBackendTick(2, 2000, rows1000)
    expect(readBytes[0]!.count).toBe(50)

    // Deliver 5 REAL backend-shaped unchanged ticks (fresh LiveTable + incremented revision + tables [0,1,2,3]) at default window 50:
    // 0 React renders and 0 row renders, with 1 bounded 50-row getWindow read per tick.
    const before50 = renders
    const readsBefore50 = readBytes.length
    rowRenders = 0
    for (let i = 0; i < 5; i++) {
      await deliverBackendTick(3 + i, 17000 + i * 15000, rows1000)
    }
    expect(renders).toBe(before50)
    expect(rowRenders).toBe(0)
    expect(readBytes.length - readsBefore50).toBe(5)
    expect(readBytes.slice(readsBefore50).every(r => r.count === 50)).toBe(true)

    // Switch to All -> reads 1,000 rows, chart stays 1 canvas (0 per-bar DOM buttons), and runs rail caps initial DOM rows at 200 with Show more.
    await act(async () => {
      history.setWindow('doc-1', 'all')
      await settled()
    })
    expect(readBytes.at(-1)!.count).toBe(1000)
    expect(readBytes.at(-1)!.utf16Bytes).toBeGreaterThan(readBytes[0]!.utf16Bytes * 15)
    expect(host.querySelectorAll('canvas')).toHaveLength(1)
    expect(host.querySelectorAll('.agent-job-history-bar')).toHaveLength(0)
    expect(host.querySelectorAll('.agent-job-history-runs > li')).toHaveLength(200)

    // Deliver 10 REAL backend-shaped unchanged ticks under All + 15 handle snapshot updates:
    // 0 React renders and 0 row renders; exactly 1 bounded 1,000-row getWindow read per backend sample (0 for snapshot updates).
    const beforeAll = renders
    const readsBeforeAll = readBytes.length
    rowRenders = 0
    for (let i = 0; i < 10; i++) {
      await deliverBackendTick(10 + i, 100000 + i * 15000, rows1000)
    }
    for (let i = 0; i < 15; i++) {
      await act(async () => {
        handle.set({ probes: { ...handle.getSnapshot().probes, [agentHistoryProbe]: { state: 'fresh', intervalMs: 15000, effectiveIntervalMs: 15000, lastSampleAt: 300000 + i * 1000, costMs: 5 } } })
      })
    }
    expect(readBytes.length - readsBeforeAll).toBe(10)
    expect(readBytes.slice(readsBeforeAll).every(r => r.count === 1000)).toBe(true)
    expect(renders).toBe(beforeAll)
    expect(rowRenders).toBe(0)

    // Changed backend-shaped tick under All (1 new run prepended to 1,000-row table): unchanged runs keep object identity
    // and HistoryRunRow renders stay bounded (new row + old selected row only, NOT all 200/1,000!).
    const prevRuns = history.get('doc-1')!.runs
    const rowsWithNew = [
      historyRow(0, {
        runKey: `${jobId}:1001`,
        runDate: '2026-11-02 02:00:00',
        runOutcome: 'In progress',
        runDuration: '00:00:05',
        runTone: 'running',
        runMessage: ''
      }),
      ...rows1000.slice(0, 999)
    ]
    rowRenders = 0
    await deliverBackendTick(20, 400000, rowsWithNew)
    const nextRuns = history.get('doc-1')!.runs
    expect(nextRuns).toHaveLength(1000)
    expect(nextRuns[0]!.key.instance).toBe(1001)
    for (let i = 1; i < 1000; i++) expect(nextRuns[i]).toBe(prevRuns[i - 1])
    expect(rowRenders).toBeLessThanOrEqual(2)

    // In-progress top row updates duration while already selected: ONLY that 1 row re-renders!
    const rowsUpdatedTop = [
      historyRow(0, {
        runKey: `${jobId}:1001`,
        runDate: '2026-11-02 02:00:00',
        runOutcome: 'In progress',
        runDuration: '00:00:20',
        runTone: 'running',
        runMessage: ''
      }),
      ...rows1000.slice(0, 999)
    ]
    rowRenders = 0
    await deliverBackendTick(21, 415000, rowsUpdatedTop)
    expect(rowRenders).toBe(1)

    // When the stream ends with a failure, JobHistory DOES re-render to display the error.
    const beforeEnd = renders
    await act(async () => {
      handle.set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'denied' } as never })
    })
    expect(renders).toBeGreaterThan(beforeEnd)
    expect(host.textContent).toContain("cannot read SQL Server Agent's job history")
  })
})
