// @vitest-environment happy-dom
// LogFileViewer Option A render tests: DocumentFrame body, Sources toggle + focus rescue, ResizableSplit persistence
// (agent.lfv.sources & agent.lfv.message), inline source search + counts + retention footer, single-row filter bar,
// mono timestamps, Copy -> Copied feedback, and truncation/banner preservation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import LogFileViewer from '../src/renderer/src/agent/LogFileViewer'
import type { LogViewerOpen } from '../src/renderer/src/agent/LogViewerService'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { agentHistoryProbe } from '../src/shared/agent/history'
import { agentServiceProbe } from '../src/shared/agent/jobs'
import { agentErrorLogProbe } from '../src/shared/agent/error-log'
import { liveProbes } from '../src/shared/live/catalog'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()) })
beforeEach(() => { window.localStorage.clear() })

const nightly = '11111111-1111-1111-1111-111111111111'
const backup = '22222222-2222-2222-2222-222222222222'

function tableOf(tableIndex: number, rows: string[][], truncated = false): LiveTable {
  const columns = liveProbes[agentHistoryProbe].tables![tableIndex].columns.map(col => ({ name: col.name, dataType: col.dataType }))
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

function errorLogTableOf(rows: string[][]): LiveTable {
  const columns = liveProbes[agentErrorLogProbe].tables![0].columns.map(col => ({ name: col.name, dataType: col.dataType }))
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

function errorRowFor(values: Record<string, string>): string[] {
  return liveProbes[agentErrorLogProbe].tables![0].columns.map(col => values[col.id] ?? '')
}

function rowFor(tableIndex: number, values: Record<string, string>): string[] {
  return liveProbes[agentHistoryProbe].tables![tableIndex].columns.map(col => values[col.id] ?? '')
}

async function mountViewer(options: {
  readonly openWith?: LogViewerOpen
  readonly errorLogs?: { readonly logs: readonly { archive: number; date: string; bytes: number }[]; readonly archives: boolean }
} = {}) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.api.agentProfile.mockResolvedValue({
    ok: true,
    value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true, purgeHistory: true } as never }
  })
  fixture.api.agentErrorLogs.mockResolvedValue({
    ok: true,
    value: {
      logs: options.errorLogs?.logs ?? [{ archive: 0, date: '2026-11-22T14:31:00', bytes: 120 }, { archive: 1, date: '2026-11-13T07:48:00', bytes: 80 }],
      archives: options.errorLogs?.archives ?? true,
      elapsedMs: 1
    }
  })
  fixture.api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { message: 'Step 2 failed on PK_SalesFact.', elapsedMs: 1 } })
  const id = fixture.logViewer.open('c1', options.openWith)
  const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
  handle.tables.set(`${agentHistoryProbe}:2`, tableOf(2, [
    [nightly, 'Nightly', 'sa', 'No', 'Yes'],
    [backup, 'Backup', 'sa', 'No', 'Yes']
  ]))
  handle.tables.set(`${agentHistoryProbe}:0`, tableOf(0, [
    rowFor(0, { runKey: `${nightly}:12`, jobName: 'Nightly', outcome: 'Failed', started: '2026-11-22 14:00:00', duration: '00:04:18', steps: '2', message: 'The job failed.' }),
    rowFor(0, { runKey: `${backup}:5`, jobName: 'Backup', outcome: 'Succeeded', started: '2026-11-22 13:00:00', duration: '00:01:02', steps: '1', message: 'Succeeded.' })
  ], true))
  const stepsTable = tableOf(1, [
    rowFor(1, { stepInstance: '12', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:00:00', stepDuration: '00:04:18' }),
    rowFor(1, { stepInstance: '11', stepId: '2', stepName: 'Merge SalesFact', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:01:12', stepDuration: '00:03:06' })
  ])
  handle.tables.set(`${agentHistoryProbe}:1`, stepsTable)
  handle.deliver({
    type: 'live.tick',
    seq: 1,
    sampledAt: 1,
    samples: [{
      probe: agentHistoryProbe,
      costMs: 1,
      effectiveIntervalMs: 15_000,
      status: [{ id: 'historyMaxRows', value: 10000 }, { id: 'historyMaxRowsPerJob', value: 500 }]
    }]
  })
  await settled()

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LogFileViewer, { documentId: id }) }))
    await settled()
  })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

  // Attach fake runs grid first so Run steps LiveGridPane mounts, then attach fake steps grid with row 1 selected.
  const runsSnapshot = { activeKey: `${nightly}:12` }
  await act(async () => {
    fixture.logViewer.attachRuns(id, {
      subscribe: () => () => {},
      getSnapshot: () => runsSnapshot
    } as never)
    await settled()
  })
  const stepsSnapshot = { activeKey: '11', table: stepsTable, selection: { active: { row: 1, col: 0 } } }
  await act(async () => {
    fixture.logViewer.attachSteps(id, {
      subscribe: () => () => {},
      getSnapshot: () => stepsSnapshot
    } as never)
    await settled()
  })
  return { fixture, host, id }
}

describe('LogFileViewer Option A', () => {
  const read = (seq: number) => ({ type: 'live.tick' as const, seq, sampledAt: seq, samples: [{ probe: agentHistoryProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })

  it('says that the history is loading, with the job checked, until the job a node named is read', async () => {
    const { fixture, host, id } = await mountViewer()
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const jobs = history.tables.get(`${agentHistoryProbe}:2`)!, runs = history.tables.get(`${agentHistoryProbe}:0`)!
    const area = () => host.querySelector('.lfv-grid')!.textContent
    const checked = () => [...host.querySelectorAll<HTMLInputElement>('.lfv-sources ul:not([aria-label]) input')].filter(input => input.checked).map(input => input.closest('label')!.textContent)
    history.holdArgsApplied = true
    history.tables.delete(`${agentHistoryProbe}:2`); history.tables.delete(`${agentHistoryProbe}:0`)
    await act(async () => { fixture.logViewer.show('c1', { jobName: 'Nightly' }); await settled() })
    expect(area()).toBe('Loading job history…')
    expect(checked()).toEqual(['Nightly'])
    expect(host.querySelector('.lfv-sources')!.textContent).toContain('Reading the jobs…')
    expect(fixture.logViewer.deleteUnavailable(id)).toBe('The jobs have not been read yet.')
    // The jobs are read, and the sample that named the job answered for the view before it: it says nothing of its runs.
    history.tables.set(`${agentHistoryProbe}:2`, jobs); history.tables.set(`${agentHistoryProbe}:0`, tableOf(0, []))
    await act(async () => { history.deliver(read(2)); await settled() })
    expect(fixture.logViewer.get(id)).toEqual(expect.objectContaining({ checked: [nightly] }))
    expect(fixture.logViewer.get(id)).not.toHaveProperty('pendingJob')
    expect(fixture.logViewer.deleteUnavailable(id)).not.toBe('The jobs have not been read yet.')
    expect(area()).toContain('Loading job history…')
    expect(area()).not.toContain('No runs')
    expect(checked()).toEqual(['Nightly'])
    expect(host.querySelector('.lfv-sources')!.textContent).not.toContain('Reading the jobs…')
    history.holdArgsApplied = false
    await act(async () => { history.deliver(read(3)); history.set({}); await settled() })
    expect(area()).toContain('No runs')
    expect(area()).not.toContain('Loading')
    history.tables.set(`${agentHistoryProbe}:0`, runs)
    await act(async () => { history.deliver(read(4)); history.set({}); await settled() })
    expect(area()).not.toMatch(/No runs|Loading/)
  })

  it('keeps Refresh and Delete History… while a query of another engine is active beside it, and neither without its server', async () => {
    const { fixture, host } = await mountViewer()
    const off = () => ['Refresh', 'Delete History…'].map(label => [...host.querySelectorAll<HTMLButtonElement>('.document-header button')].find(button => button.textContent === label)!.disabled)
    expect(off()).toEqual([false, false])
    await act(async () => { fixture.documents.newQuery('', undefined, null, undefined, false, 'bigquery'); await settled() })
    expect(fixture.context.get().activeDocumentProvider).toBe('bigquery')
    expect(off()).toEqual([false, false])
    await act(async () => { fixture.connections.markLostBefore(2); await settled() })
    expect(off()).toEqual([true, true])
  })

  it('stops saying that the history is loading once its view has ended, and keeps what is checked while it waits', async () => {
    const { fixture, host, id } = await mountViewer()
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const jobs = history.tables.get(`${agentHistoryProbe}:2`)!
    history.tables.delete(`${agentHistoryProbe}:2`)
    await act(async () => { fixture.logViewer.show('c1', { jobName: 'Nightly' }); await settled() })
    await act(async () => { history.set({ status: 'lost' }); await settled() })
    expect(host.querySelector('.lfv-grid')!.textContent).toContain('History not read')
    expect(host.querySelector('.lfv-grid')!.textContent).not.toContain('Loading')
    // Unchecked before the jobs are read, the job is not checked again when they are.
    expect(fixture.logViewer.allChecked(id)).toBe('mixed')
    await act(async () => { history.set({ status: 'live' }); fixture.logViewer.toggleSourceCategory(id, 'jobs'); await settled() })
    expect(fixture.logViewer.deleteUnavailable(id)).toContain('Check one or more jobs')
    expect(fixture.logViewer.get(id)).toEqual(expect.objectContaining({ checked: [] }))
    expect(fixture.logViewer.get(id)).not.toHaveProperty('pendingJob')
    history.tables.set(`${agentHistoryProbe}:2`, jobs)
    await act(async () => { history.set({ status: 'live' }); history.deliver(read(2)); await settled() })
    expect(fixture.logViewer.get(id)?.checked).toEqual([])
  })

  it.each([
    ['moves the focus to the runs once the jobs are read', false],
    ['leaves the focus alone once the user has pressed something', true]
  ])('opened for a job by its name, %s', async (_what, pressed) => {
    const { fixture, host, id } = await mountViewer()
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const jobs = history.tables.get(`${agentHistoryProbe}:2`)!
    // The app moves the focus on the frame after, once the change is drawn.
    const focusActive = fixture.documents.focusActive.bind(fixture.documents), frames: (() => void)[] = []
    const focusAfterRead = fixture.documents.focusAfterRead.bind(fixture.documents)
    vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { frames.push(focusActive) })
    vi.spyOn(fixture.documents, 'focusAfterRead').mockImplementation(tab => { frames.push(() => focusAfterRead(tab)) })
    const raised = vi.spyOn(window, 'focus')
    const drawn = () => { act(() => { frames.splice(0).forEach(frame => frame()) }) }
    // Twice, as someone who sees nothing happen does: the later one counts.
    history.tables.delete(`${agentHistoryProbe}:2`)
    const revision = vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(1)
    cleanups.push(() => revision.mockRestore())
    await act(async () => { fixture.logViewer.show('c1', { jobName: 'Nightly' }); await settled() })
    revision.mockReturnValue(2)
    await act(async () => { fixture.logViewer.show('c1', { jobName: 'Nightly' }); await settled() })
    drawn()
    // No list yet: a control of the viewer has the keyboard.
    const waiting = document.activeElement
    expect(host.querySelector('[role="grid"]')).toBeNull()
    expect(waiting?.closest('.document-actions')).not.toBeNull()
    if (pressed) revision.mockReturnValue(3)
    // Another application is in front by then: the window stays behind it.
    const away = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    cleanups.push(() => { away.mockRestore(); raised.mockRestore() })
    raised.mockClear()
    await act(async () => {
      history.tables.set(`${agentHistoryProbe}:2`, jobs)
      history.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentHistoryProbe, costMs: 1, effectiveIntervalMs: 15_000 }] })
      await settled()
    })
    expect(frames).toHaveLength(pressed ? 0 : 1)
    drawn()
    expect(fixture.logViewer.get(id)?.checked).toEqual([nightly])
    const grid = host.querySelector('.lfv-grid [role="grid"]')
    expect(grid).not.toBeNull()
    expect(document.activeElement).toBe(pressed ? waiting : grid)
    expect(raised).not.toHaveBeenCalled()
  })

  it('keeps the focus in the viewer when a refused read takes its list away', async () => {
    const { fixture, host } = await mountViewer()
    await act(async () => { fixture.logViewer.show('c1'); await settled() })
    expect(document.activeElement).toBe(host.querySelector('.lfv-grid [role="grid"]'))
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    await act(async () => { history.set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'Refused.', ticks: 0, elapsedMs: 1 } }); await settled() })
    expect(host.querySelector('[role="grid"]')).toBeNull()
    expect(document.activeElement?.closest('.document-actions')).not.toBeNull()
  })

  it('renders DocumentFrame body (no .document-content), header Sources toggle, single-row filters, counts, and retention footer', async () => {
    const { host } = await mountViewer()
    expect(host.querySelector('.document-frame > .document-content')).toBeNull()
    expect(host.querySelector('.document-frame > .document-body.lfv')).not.toBeNull()

    // Header actions: Sources toggle, Recycle menu, Refresh, Delete History…
    const sourcesBtn = host.querySelector<HTMLButtonElement>('.document-header .lfv-sources-toggle')!
    expect(sourcesBtn).not.toBeNull()
    expect(sourcesBtn.getAttribute('aria-pressed')).toBe('true')
    expect(sourcesBtn.textContent).toContain('Sources')
    expect(host.querySelector('.document-header')?.textContent).toContain('Delete History…')
    expect([...host.querySelectorAll('.document-actions > button')].map(button => button.textContent)).toEqual(['Sources', 'Recycle', 'Refresh', 'Delete History…'])

    // Single Select logs region (no duplicate region) + group eyebrow counts + retention footer
    expect(host.querySelectorAll('[role="region"][aria-label="Select logs"]')).toHaveLength(1)
    const sourcesRegion = host.querySelector('[role="region"][aria-label="Select logs"]')!
    expect(sourcesRegion.querySelectorAll('.agent-eyebrow')).toHaveLength(3)
    expect(sourcesRegion.textContent).toContain('2 / 2')
    expect(sourcesRegion.textContent).toContain('0 / 2')
    expect(sourcesRegion.querySelector('.lfv-rail-foot')?.textContent).toContain('Retention: 10,000 rows · 500/job')
    expect(sourcesRegion.querySelector('.lfv-rail-foot .agent-mono')).toBeNull()

    // Filter bar: Segmented Window radiogroup, Outcome select, Job, step or message, Step # mono input, Clear
    const toolbar = host.querySelector('[role="toolbar"][aria-label="History filters"]')!
    expect(toolbar.querySelector('[role="radiogroup"]')).not.toBeNull()
    expect(toolbar.querySelector<HTMLSelectElement>('select[aria-label="Outcome"]')?.options[0].textContent).toBe('Outcome: All')
    expect(toolbar.querySelector<HTMLInputElement>('input[aria-label="Job, step or message contains"]')?.placeholder).toBe('Filter runs')
    expect(toolbar.querySelector<HTMLInputElement>('input[aria-label="Step"]')?.className).toContain('agent-mono')
    expect(toolbar.querySelector('button[aria-label="Clear filters"]')).not.toBeNull()

    // Truncation note preserved
    expect(host.querySelector('.lfv-main > .lfv-note')?.textContent).toContain('10,000 history rows')
  })

  it('shows the removed last runs band with Agent Properties, explains a selected removed run, and drops it when the runs grid goes', async () => {
    const { host, id, fixture } = await mountViewer()
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const runs = tableOf(0, [
      rowFor(0, { runKey: `${nightly}:12`, runJob: 'Nightly', runOutcome: 'Failed', runDate: '2026-11-22 14:00:00' }),
      rowFor(0, { runKey: `${backup}:0`, runJob: 'Backup', runOutcome: 'Succeeded · history deleted', runDate: '2026-11-22 06:00:00' })
    ])
    handle.tables.set(`${agentHistoryProbe}:0`, runs)
    await act(async () => {
      handle.deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: agentHistoryProbe, costMs: 1, effectiveIntervalMs: 15_000,
        status: [{ id: 'historyMaxRows', value: 1000 }, { id: 'historyMaxRowsPerJob', value: 100 }, { id: 'historyRemovedRuns', value: 1 }] }] })
      await settled()
    })
    const band = host.querySelector('[role="note"][aria-label="Runs with deleted history"]')!
    expect(band.textContent).toContain('1 run has no history left in msdb')
    const button = Array.from(band.querySelectorAll('button')).find(item => item.textContent === 'Agent Properties…')!
    expect(button.title).toContain('at most 1,000 history rows, 100 per job')
    await act(async () => { button.click(); await settled() })
    expect(fixture.logViewerAgentProperties).toHaveBeenCalledWith('c1')
    fixture.logViewerAgentProperties.mockImplementationOnce(() => { throw new Error('No Agent node.') })
    await act(async () => { button.click(); await settled() })
    expect(band.querySelector('[role="alert"]')?.textContent).toBe('No Agent node.')
    // Selecting the removed row: no run is read (its key has instance 0), and Message details explains it.
    const snapshot = { activeKey: `${backup}:0`, table: runs, selection: { active: { row: 1, col: 0 } } }
    await act(async () => { fixture.logViewer.attachRuns(id, { subscribe: () => () => {}, getSnapshot: () => snapshot } as never); await settled() })
    expect(fixture.logViewer.get(id)?.run).toBeUndefined()
    expect(handle.args.at(-1)).not.toHaveProperty('run')
    const details = host.querySelector('section[aria-label="Selected run"]')!
    expect(details.textContent).toContain('Last run of Backup')
    expect(details.textContent).toContain('Succeeded · history deleted · 2026-11-22 06:00:00')
    expect(details.textContent).toContain("Its steps, duration and messages are no longer in msdb's job history.")
    // Selecting a normal run after it: that run is read, and the removed run's details go.
    const normal = { activeKey: `${nightly}:12`, table: runs, selection: { active: { row: 0, col: 0 } } }
    await act(async () => { fixture.logViewer.attachRuns(id, { subscribe: () => () => {}, getSnapshot: () => normal } as never); await settled() })
    expect(fixture.logViewer.get(id)?.removedRun).toBeUndefined()
    expect(fixture.logViewer.get(id)?.run).toEqual({ job: nightly, instance: 12 })
    expect(host.textContent).not.toContain('Last run of Backup')
    await act(async () => { fixture.logViewer.attachRuns(id, { subscribe: () => () => {}, getSnapshot: () => snapshot } as never); await settled() })
    expect(fixture.logViewer.get(id)?.removedRun?.job).toBe('Backup')
    // Other sources list other runs: unchecking a job drops the selected removed run.
    await act(async () => { fixture.logViewer.toggleJob(id, nightly); await settled() })
    expect(fixture.logViewer.get(id)?.removedRun).toBeUndefined()
    await act(async () => { fixture.logViewer.attachRuns(id, { subscribe: () => () => {}, getSnapshot: () => snapshot } as never); await settled() })
    expect(fixture.logViewer.get(id)?.removedRun?.job).toBe('Backup')
    // The runs grid going (no job checked, a failed read) takes the selected removed run with it.
    await act(async () => { fixture.logViewer.attachRuns(id, undefined); await settled() })
    expect(fixture.logViewer.get(id)?.removedRun).toBeUndefined()
    expect(host.querySelector('section[aria-label="Selected run"]')).toBeNull()
  })
  it('collapses Select logs rail, hides its separator, and rescues focus back to Sources toggle when focus was inside the rail', async () => {
    const { host } = await mountViewer()
    const sourcesBtn = host.querySelector<HTMLButtonElement>('.lfv-sources-toggle')!
    const searchInput = host.querySelector<HTMLInputElement>('.lfv-rail-search input[type="search"]')!
    expect(host.querySelector('[role="separator"][aria-label="Resize Select logs"]')).not.toBeNull()

    // Focus search box inside Select logs, then collapse Sources
    await act(async () => { searchInput.focus() })
    expect(document.activeElement).toBe(searchInput)

    await act(async () => { sourcesBtn.click() })
    expect(sourcesBtn.getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelector('[role="region"][aria-label="Select logs"]')).toBeNull()
    expect(host.querySelector('[role="separator"][aria-label="Resize Select logs"]')).toBeNull()
    expect(document.activeElement).toBe(sourcesBtn)
  })

  it('filters jobs and error logs via inline source search while keeping ARIA contracts', async () => {
    const { host } = await mountViewer()
    const sources = host.querySelector('[role="region"][aria-label="Select logs"]')!
    const search = sources.querySelector<HTMLInputElement>('input[type="search"]')!

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'Night')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const jobNames = [...sources.querySelectorAll('ul:not([aria-label]) li span')].map(el => el.textContent)
    expect(jobNames).toEqual(['Nightly'])
    expect(sources.querySelector('[aria-label="SQL Server Agent error logs"]')).not.toBeNull()
    expect(sources.textContent).toContain('No error logs match the filter.')
  })

  it('persists ResizableSplit widths under agent.lfv.sources and agent.lfv.message and shows mono timestamps + Copy feedback', async () => {
    const { host } = await mountViewer()
    const sourcesSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Select logs"]')!
    const messageSash = host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Message details"]')!
    expect(sourcesSash.getAttribute('aria-valuenow')).toBe('236')
    expect(messageSash.getAttribute('aria-valuenow')).toBe('430')

    await act(async () => {
      sourcesSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      messageSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(window.localStorage.getItem('varia.split.agent.lfv.sources')).toBe('248')
    expect(window.localStorage.getItem('varia.split.agent.lfv.message')).toBe('442')

    const details = host.querySelector('[role="region"][aria-label="Message details"]')!
    expect(details.querySelector('.lfv-details-meta .agent-mono')?.textContent).toContain('2026-11-22 14:01:12 · 00:03:06')
    const copyBtn = details.querySelector<HTMLButtonElement>('button[aria-label="Copy the message"]')!
    expect(copyBtn.textContent).toBe('Copy')

    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: { writeClipboardText: ReturnType<typeof vi.fn> } }).varia = {
      writeClipboardText: vi.fn(async () => ({ ok: true }))
    }
    cleanups.push(() => { (window as unknown as { varia?: unknown }).varia = prevVaria })

    await act(async () => { copyBtn.click(); await settled() })
    expect(copyBtn.textContent).toBe('Copied')
    expect(copyBtn.hasAttribute('data-copied')).toBe(true)
  })

  it('keeps its header buttons as logs are checked, and Recycle names each log with an icon that is not Refresh', async () => {
    const { fixture, host, id } = await mountViewer()
    const buttons = () => [...host.querySelectorAll('.document-actions > button')].map(button => button.textContent)
    const before = buttons()
    await act(async () => { fixture.logViewer.toggleLog(id, 0); fixture.logViewer.toggleServerLog(id, 0); await settled() })
    expect(fixture.logViewer.get(id)).toMatchObject({ logs: [0], serverLogs: [0] })
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Job, step or message contains"]')?.placeholder).toBe('Filter text')
    expect(buttons()).toEqual(before)
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Recycle"]')!
    expect(trigger.disabled).toBe(false)
    expect(trigger.querySelector('.codicon-refresh')).toBeNull()
    await act(async () => trigger.click())
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Recycle"] [role="menuitem"]')]
    expect(items.map(item => [item.textContent, item.disabled])).toEqual([['Agent log…', false], ['SQL Server log…', false]])
    await act(async () => items[0]!.click())
    expect(fixture.logViewer.get(id)?.recycle).toEqual({ running: false })
  })

  it('says in the header what a stopped Agent means for job history, moving nothing, and drops it once Agent runs', async () => {
    const { fixture, host } = await mountViewer()
    const service = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.jobs')!
    const sample = async (seq: number, agentXps: number, serviceState: number) => {
      await act(async () => {
        service.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: agentServiceProbe, costMs: 1, effectiveIntervalMs: 15_000,
          status: [{ id: 'agentXps', value: agentXps }, { id: 'serviceState', value: serviceState }, { id: 'startupType', value: 2 }] }] })
        await settled()
      })
    }
    const text = 'SQL Server Agent is not running, so no new job history is written.'
    const body = () => [...host.querySelector('.document-body.lfv')!.children].map(child => child.className), before = body()
    const chip = () => host.querySelector<HTMLButtonElement>('.document-header .state-chip-trigger'), said = () => host.querySelector('.document-header [role="status"]')?.textContent
    expect(chip()).toBeNull()
    expect(said()).toBe('')
    await sample(1, 0, 1)
    expect(chip()?.textContent).toBe('Agent stopped')
    expect(said()).toBe(text)
    expect(body()).toEqual(before)
    await act(async () => chip()!.click())
    expect(document.querySelector('.state-chip-popover[aria-label="SQL Server Agent"]')?.textContent).toBe(text)
    await sample(2, 1, 4)
    expect(chip()).toBeNull()
    expect(document.querySelector('.state-chip-popover')).toBeNull()
  })

  it('says in the header that the history could not be read, with Retry, and keeps the filters and lists in place', async () => {
    const { fixture, host } = await mountViewer()
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const main = () => [...host.querySelector('.lfv-main')!.children].map(child => child.className), before = main()
    await act(async () => { history.set({ probes: { [agentHistoryProbe]: { state: 'failing', intervalMs: 15_000, effectiveIntervalMs: 15_000, error: { probe: agentHistoryProbe, message: 'Lock request time out period exceeded.', code: 'SQL_ERROR', retryInMs: 0, terminal: false } } } }); await settled() })
    const chip = host.querySelector<HTMLButtonElement>('.document-header .state-chip-trigger')!
    expect(chip.textContent).toBe('History not read')
    expect(main()).toEqual(before)
    await act(async () => chip.click())
    const popover = document.querySelector('.state-chip-popover[aria-label="Job history"]')!
    expect(popover.textContent).toContain('Lock request time out period exceeded.')
    const asked = history.refreshes
    await act(async () => popover.querySelector('button')!.click())
    expect(history.refreshes).toBe(asked + 1)
    expect(document.querySelector('.state-chip-popover')).toBeNull()
  })

  it('shows a first read that failed where the runs would be, with Retry, and in no chip', async () => {
    const { fixture, host, id } = await mountViewer()
    const history = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const runs = history.tables.get(`${agentHistoryProbe}:0`)!
    const failing = { probes: { [agentHistoryProbe]: { state: 'failing' as const, intervalMs: 15_000, effectiveIntervalMs: 15_000, error: { probe: agentHistoryProbe, message: 'Lock request time out period exceeded.', code: 'SQL_ERROR' as const, retryInMs: 0, terminal: false } } } }
    const chip = () => host.querySelector('.document-header .state-chip-trigger'), area = () => host.querySelector('.lfv-grid')!
    await act(async () => { history.tables.delete(`${agentHistoryProbe}:0`); history.set(failing); await settled() })
    expect(area().querySelector('[role="grid"]')).toBeNull()
    expect(area().querySelector('.inline-error')?.textContent).toContain('Lock request time out period exceeded.')
    expect(chip()).toBeNull()
    expect(host.querySelector('.document-header [role="status"]')?.textContent).toBe('')
    const asked = history.refreshes
    await act(async () => { [...area().querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click() })
    expect(history.refreshes).toBe(asked + 1)
    // With no job checked there are no runs to miss: the area asks for one, and the header has the failure.
    await act(async () => { fixture.logViewer.toggleJob(id, undefined); history.set(failing); await settled() })
    expect(area().textContent).toContain('No job checked')
    expect(chip()?.textContent).toBe('History not read')
    // Once runs were read, a failure leaves them in place.
    await act(async () => { fixture.logViewer.toggleJob(id, undefined); history.tables.set(`${agentHistoryProbe}:0`, runs); history.set({ ...failing }); await settled() })
    expect(area().querySelector('.inline-error')).toBeNull()
    expect(area().querySelector('[role="grid"]')).not.toBeNull()
    expect(chip()?.textContent).toBe('History not read')
  })

  it("words Delete History for one job as one job's", async () => {
    const { fixture, host, id } = await mountViewer()
    const scope = async () => {
      await act(async () => { fixture.logViewer.askDelete(id); await settled() })
      const text = document.querySelector('.lfv-delete-scope label')!.textContent!.trim()
      await act(async () => fixture.logViewer.cancelDelete(id))
      return text
    }
    expect(host.isConnected).toBe(true)
    expect(await scope()).toBe('All of their history')
    await act(async () => { fixture.logViewer.toggleJob(id, backup); await settled() })
    expect(await scope()).toBe('All of its history')
  })

  it('does not count stale or missing error log archive IDs in ErrorLogSources count', async () => {
    const { host } = await mountViewer({
      openWith: { errorLog: 0 },
      errorLogs: { logs: [], archives: false }
    })
    const sources = host.querySelector('[role="region"][aria-label="Select logs"]')!
    const headers = [...sources.querySelectorAll('.lfv-group-hdr')]
    const errorLogHeader = headers.find(hdr => hdr.textContent?.includes('Agent Error Logs'))!
    expect(errorLogHeader.querySelector('.lfv-sources-count')?.textContent).toBe('0 / 0')
    expect(errorLogHeader.textContent).not.toContain('1 / 0')
  })

  it('rescues focus on Sources collapse from rail (incl. pointerdown blur) and does NOT hijack focus after .blur() to document.body', async () => {
    // (i) Focus inside rail -> blur to document.body -> Sources collapse does NOT move focus from document.body
    const first = await mountViewer()
    const firstToggle = first.host.querySelector<HTMLButtonElement>('.lfv-sources-toggle')!
    const firstSearch = first.host.querySelector<HTMLInputElement>('.lfv-rail-search input[type="search"]')!
    await act(async () => { firstSearch.focus() })
    expect(document.activeElement).toBe(firstSearch)
    await act(async () => { firstSearch.blur() })
    expect(document.activeElement).toBe(document.body)

    await act(async () => { firstToggle.click() })
    expect(firstToggle.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(document.body)

    // (ii) Focus inside rail -> macOS pointerdown on Sources toggle blurs rail to null -> click still rescues focus
    const second = await mountViewer()
    const secondToggle = second.host.querySelector<HTMLButtonElement>('.lfv-sources-toggle')!
    const secondSearch = second.host.querySelector<HTMLInputElement>('.lfv-rail-search input[type="search"]')!
    await act(async () => { secondSearch.focus() })
    expect(document.activeElement).toBe(secondSearch)
    await act(async () => {
      secondToggle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      secondSearch.blur()
      secondToggle.click()
    })
    expect(secondToggle.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(secondToggle)
  })

  it('ignores stale async Copy completion after switching to a different message', async () => {
    const { fixture, host, id } = await mountViewer()
    const details = host.querySelector('[role="region"][aria-label="Message details"]')!
    const copyBtn = details.querySelector<HTMLButtonElement>('button[aria-label="Copy the message"]')!

    let resolveCopy!: (value: { ok: boolean }) => void
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: { writeClipboardText: ReturnType<typeof vi.fn> } }).varia = {
      writeClipboardText: vi.fn(() => new Promise<{ ok: boolean }>(resolve => { resolveCopy = resolve }))
    }
    cleanups.push(() => { (window as unknown as { varia?: unknown }).varia = prevVaria })

    await act(async () => { copyBtn.click() })

    // Switch step selection while clipboard write is still pending
    const runsHandle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const stepsTable = runsHandle.tables.get(`${agentHistoryProbe}:1`)!
    fixture.api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { message: 'Second message.', elapsedMs: 1 } })
    await act(async () => {
      fixture.logViewer.attachSteps(id, {
        subscribe: () => () => {},
        getSnapshot: () => ({ activeKey: '12', table: stepsTable, selection: { active: { row: 0, col: 0 } } })
      } as never)
      await settled()
    })

    await act(async () => {
      resolveCopy({ ok: true })
      await settled()
    })
    expect(copyBtn.textContent).toBe('Copy')
    expect(copyBtn.hasAttribute('data-copied')).toBe(false)
  })

  it('ignores stale async Copy completion in ErrorLogPane after switching to a different log entry', async () => {
    const { fixture, host, id } = await mountViewer({ openWith: { errorLog: 0 } })
    const logHandle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.errorLog')!
    const entriesTable = errorLogTableOf([
      errorRowFor({ logKey: 'e1', logDate: '2026-11-22 14:31:00', logSource: '[000]', logType: 'Error', logMessage: 'First error' }),
      errorRowFor({ logKey: 'e2', logDate: '2026-11-22 14:32:00', logSource: '[000]', logType: 'Warning', logMessage: 'Second warning' })
    ])
    logHandle.tables.set(`${agentErrorLogProbe}:0`, entriesTable)
    await act(async () => {
      fixture.logViewer.attachEntries(id, {
        subscribe: () => () => {},
        getSnapshot: () => ({ activeKey: 'e1', table: entriesTable, selection: { active: { row: 0, col: 0 } } })
      } as never)
      await settled()
    })

    const logDetails = host.querySelector('[role="region"][aria-label="Log row details"]')!
    const copyBtn = logDetails.querySelector<HTMLButtonElement>('button[aria-label="Copy the log message"]')!
    let resolveCopy!: (value: { ok: boolean }) => void
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: { writeClipboardText: ReturnType<typeof vi.fn> } }).varia = {
      writeClipboardText: vi.fn(() => new Promise<{ ok: boolean }>(resolve => { resolveCopy = resolve }))
    }
    cleanups.push(() => { (window as unknown as { varia?: unknown }).varia = prevVaria })

    await act(async () => { copyBtn.click() })
    await act(async () => {
      fixture.logViewer.attachEntries(id, {
        subscribe: () => () => {},
        getSnapshot: () => ({ activeKey: 'e2', table: entriesTable, selection: { active: { row: 1, col: 0 } } })
      } as never)
      await settled()
    })

    await act(async () => {
      resolveCopy({ ok: true })
      await settled()
    })
    expect(copyBtn.textContent).toBe('Copy')
    expect(copyBtn.hasAttribute('data-copied')).toBe(false)
  })

  it('replaces the previous run steps grid with a loading skeleton when switching runs until the new run steps arrive', async () => {
    const { fixture, host, id } = await mountViewer()
    const historyHandle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    expect(host.querySelector('[data-live-table="1"]')).not.toBeNull()
    expect(host.querySelector('.lfv-run-loading')).toBeNull()

    // Switch selected run to Backup:5 while table 1 still holds Nightly:12's steps.
    await act(async () => {
      fixture.logViewer.attachRuns(id, {
        subscribe: () => () => {},
        getSnapshot: () => ({ activeKey: `${backup}:5` })
      } as never)
      await settled()
    })
    expect(host.querySelector('[data-live-table="1"]')).toBeNull()
    expect(host.querySelector('.lfv-run-loading .skeleton[role="status"]')?.textContent).toContain("Reading the run's steps")

    // Deliver Backup:5's steps: the loading skeleton disappears and Run steps mounts for the new run.
    const backupSteps = tableOf(1, [
      rowFor(1, { stepInstance: '5', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-22 13:00:00', stepDuration: '00:01:02', stepJobId: backup })
    ])
    historyHandle.tables.set(`${agentHistoryProbe}:1`, backupSteps)
    await act(async () => {
      historyHandle.deliver({
        type: 'live.tick',
        seq: 2,
        sampledAt: 2,
        samples: [{ probe: agentHistoryProbe, costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }]
      })
      await settled()
    })
    expect(host.querySelector('.lfv-run-loading')).toBeNull()
    expect(host.querySelector('[data-live-table="1"]')).not.toBeNull()
    expect(host.querySelector('[role="region"][aria-label="Message details"] .lfv-details-meta')?.textContent).toContain('Succeeded')
  })

  it('disables Outcome and Step # in error-log-only mode, debounces and clamps Step # > 1000, and prevents Clear filters blur-commit', async () => {
    const errorOnly = await mountViewer({ openWith: { errorLog: 0 } })
    const outcomeSelect = errorOnly.host.querySelector<HTMLSelectElement>('select[aria-label="Outcome"]')!
    const stepInput = errorOnly.host.querySelector<HTMLInputElement>('input[aria-label="Step"]')!
    expect(outcomeSelect.disabled).toBe(true)
    expect(stepInput.disabled).toBe(true)
    expect(errorOnly.host.querySelector<HTMLInputElement>('input[aria-label="Job, step or message contains"]')?.placeholder).toBe('Filter logs')

    const jobsView = await mountViewer()
    const jobsOutcome = jobsView.host.querySelector<HTMLSelectElement>('select[aria-label="Outcome"]')!
    const jobsStep = jobsView.host.querySelector<HTMLInputElement>('input[aria-label="Step"]')!
    const clearBtn = jobsView.host.querySelector<HTMLButtonElement>('button[aria-label="Clear filters"]')!
    expect(jobsOutcome.disabled).toBe(false)
    expect(jobsStep.disabled).toBe(false)

    // Typing > 1000 into Step # does not wipe the field or immediately commit; Enter clamps to 1000.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(jobsStep, '1500')
      jobsStep.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(jobsStep.value).toBe('1500')
    expect(jobsView.fixture.logViewer.get(jobsView.id)?.step).toBeUndefined()
    await act(async () => {
      jobsStep.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(jobsView.fixture.logViewer.get(jobsView.id)?.step).toBe(1000)
    expect(jobsStep.value).toBe('1000')

    // Clear filters prevents mousedown blur-commit and clears both committed and drafted filters.
    const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      clearBtn.dispatchEvent(mousedown)
      clearBtn.click()
    })
    expect(mousedown.defaultPrevented).toBe(true)
    expect(jobsView.fixture.logViewer.get(jobsView.id)?.step).toBeUndefined()
    expect(jobsStep.value).toBe('')

    // M1: clearing TextBox or StepBox to empty commits immediately without waiting 300 ms.
    const textInput = jobsView.host.querySelector<HTMLInputElement>('input[aria-label="Job, step or message contains"]')!
    await act(async () => {
      jobsView.fixture.logViewer.setText(jobsView.id, 'timeout')
      jobsView.fixture.logViewer.setStep(jobsView.id, 3)
    })
    expect(textInput.value).toBe('timeout')
    expect(jobsStep.value).toBe('3')
    await act(async () => {
      setter.call(textInput, '')
      textInput.dispatchEvent(new Event('input', { bubbles: true }))
      setter.call(jobsStep, '')
      jobsStep.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(jobsView.fixture.logViewer.get(jobsView.id)?.text).toBe('')
    expect(jobsView.fixture.logViewer.get(jobsView.id)?.step).toBeUndefined()
  })
})
