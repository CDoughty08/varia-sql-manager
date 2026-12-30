// @vitest-environment happy-dom
import { act, createElement, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { windows } from '../src/renderer/src/core/windows'
import { registerGridTarget } from '../src/renderer/src/grid/anchor'
import type { GridViewOptions } from '../src/renderer/src/grid/GridView'
import SsisOperations from '../src/renderer/src/ssis/SsisOperations'
import { focusOperations } from '../src/renderer/src/ssis/SsisOperationsService'
import { liveProbes } from '../src/shared/live/catalog'
import { ssisLimits } from '../src/shared/ssis/catalog'
import { executionText } from '../src/shared/ssis/execution'
import { startMostWidth } from '../src/renderer/src/grid/measure'
import { messagesMost } from '../src/renderer/src/ssis/run-page'
import { stylesheetRules } from './fixtures/css-rules'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { settle as settled } from './fixtures/settle'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
/** The options of every grid drawn, in order. */
const grids = vi.hoisted((): GridViewOptions[] => [])
vi.mock('../src/renderer/src/grid/GridView', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/grid/GridView')>()
  return { ...actual, GridView: class extends actual.GridView { constructor(options: GridViewOptions) { super(options); grids.push(options) } } }
})
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

function setup(options: Parameters<typeof workbenchFixture>[0] = {}) {
  const f = workbenchFixture(options)
  f.api.push(readyBackend())
  f.connect(connectionInfo('source'))
  // Exercise the document and place subscriptions without mounting twenty message grids.
  f.api.executionSsis.mockResolvedValue({ ok: false, code: 'TIMEOUT', error: 'Timed out' })
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); f.dispose() })
  const rendered = new Set<string>()
  const mount = async (ids: string[]) => {
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench: f as unknown as Workbench,
      children: ids.map(id => createElement(Profiler, {
        key: id, id, onRender: () => { rendered.add(id) }, children: createElement(SsisOperations, { documentId: id })
      }))
    })))
  }
  return { ...f, host, mount, rendered }
}

it('shows the fixed owner in Operations and lets Focus Run activate it', async () => {
  const { operations, documents, connections, host, mount } = setup()
  const id = operations.openExecution('source', 11)
  await operations.openSelectedTab(id)
  const fixed = documents.active!.id
  expect(fixed).not.toBe(id)
  documents.activate(id)
  await mount([id])
  expect(host.textContent).toContain('This execution is open in its own tab.')
  const focus = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Focus Run')
  expect(focus()).toBeDefined()
  expect(focus()!.disabled).toBe(false)
  await act(async () => focus()!.click())
  expect(documents.active?.id).toBe(fixed)
  await act(async () => { documents.activate(id); connections.remove('source') })
  expect(host.textContent).toContain('This execution is open in its own tab.')
  expect(focus()!.disabled).toBe(true)
})

const failingProbe = { status: 'live' as const, probes: { 'ssis.operations.list': { state: 'failing' as const, intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt: 1, series: [], error: { probe: 'ssis.operations.list' as const, code: 'TIMEOUT', message: 'The catalog did not answer in time.', retryInMs: 1000, terminal: false } } } }
/** The first table of a live view, with `rows` by its columns' ids. */
const liveTable = (probe: keyof typeof liveProbes, rows: readonly Readonly<Record<string, string>>[]) => {
  const columns = liveProbes[probe].tables![0]!.columns, cells = rows.map(row => columns.map(column => row[column.id] ?? ''))
  const snapshot = { rowsAvailable: rows.length, rowsExpected: rows.length, state: 'complete', columns, truncated: false }
  return {
    mode: 'snapshot', descriptor: snapshot,
    handle: {
      getSnapshot: () => snapshot, subscribe: () => () => {},
      getWindow: async (first: number, count: number) => ({ first, count: cells.slice(first, first + count).length, colStart: 0, colEnd: columns.length, text: cells.slice(first, first + count).flat(), flags: new Uint8Array(cells.length * columns.length) })
    }
  } as unknown as LiveTable
}
it('offers Refresh, the header\'s word, where the rows would be while operations keep failing to be read', async () => {
  const { operations, live, host, mount } = setup()
  const id = operations.open('source', 'operations')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle
  await act(async () => handle.set(failingProbe as never))
  const banner = host.querySelector('.inline-error')!
  expect(banner.closest('.ssis-operations-grid')).not.toBeNull()
  expect(banner.textContent).toContain('The catalog did not answer in time.')
  expect([...banner.querySelectorAll('button')].map(button => button.textContent)).toContain('Refresh')
  expect(banner.textContent).not.toContain('Retry')
  // Its own text is the announcement: the header adds nothing.
  expect(host.querySelector('.document-heading [role="status"].visually-hidden')!.textContent).toBe('')
})

/** The words of a chip that says since when what it is about is out of date. */
const staleSince = /^Stale since \d\d:\d\d:\d\d$/
it('keeps the rows it has while operations fail to be read: a chip in the header says so, aloud too, and holds Refresh', async () => {
  const { operations, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const id = operations.open('source', 'operations')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle
  handle.tables.set('ssis.operations.list:0', liveTable('ssis.operations.list', [{ operationId: '105', type: 'Create and start execution', status: 'Running' }]))
  await act(async () => handle.set({ status: 'live', probes: { 'ssis.operations.list': { state: 'ok', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt: 1, series: [] } } } as never))
  // A region that is there before it speaks is one assistive technology reads.
  const said = host.querySelector('.document-heading [role="status"].visually-hidden')!
  const chip = () => host.querySelector<HTMLButtonElement>('.document-heading .ssis-state-chip')
  expect(said.textContent).toBe('')
  expect(chip()).toBeNull()
  await act(async () => handle.set(failingProbe as never))
  expect(host.querySelector('.inline-error')).toBeNull()
  expect(host.querySelector('.ssis-operations-empty')).toBeNull()
  expect(said.isConnected && said.textContent).toBe('Operations are out of date')
  // Its words are the only ones in the header that say how old the rows are.
  expect(chip()!.textContent).toMatch(staleSince)
  expect(host.querySelector('.document-header')!.textContent!.match(/Stale/g)).toHaveLength(1)
  await act(async () => chip()!.click())
  const reason = document.querySelector('.ssis-state-popover')!
  expect(reason.textContent).toContain('The catalog did not answer in time.')
  // Tab past its last control closes it, back on the chip.
  expect(button(reason, 'Refresh')).toBeDefined()
  const last = [...reason.querySelectorAll('button')].at(-1)!
  last.focus()
  await act(async () => { last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
  expect(document.querySelector('.ssis-state-popover')).toBeNull()
  expect(document.activeElement).toBe(chip())
})

it('gives the columns of Operations and of a run\'s messages room for words that come after the first rows', async () => {
  const { operations, live, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const room = (label: string) => {
    const grid = grids.filter(options => options.label === label).at(-1)!
    return Object.fromEntries((grid.widest ?? []).flatMap((text, index) => text === undefined ? [] : [[grid.descriptor.columns[index]!.name, text]]))
  }
  const id = operations.open('source', 'operations')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle
  handle.tables.set('ssis.operations.list:0', liveTable('ssis.operations.list', [{ operationId: '105', status: 'Running' }]))
  await act(async () => { handle.set({ status: 'live' }); handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [] }) })
  const wholeTime = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d$/)
  expect(room('Operations')).toEqual({ Status: 'Ended unexpectedly', Start: wholeTime, End: wholeTime, Duration: expect.stringMatching(/^\d\d:\d\d:\d\d\.\d{3}$/) })
  // A finished run's list and a live one's, whose columns go by the catalogue's ids.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  await mount([operations.openExecution('source', 103)])
  await settle()
  expect(room('Messages')).toEqual({ Event: 'PostValidate' })
  expect((await liveMessages({ operations, api, live, mount })).filter(([, widest]) => widest)).toEqual([['Event', 'PostValidate', undefined]])
})

const packageRuns = [105, 104, 103, 102, 101]
/** A run of Daily.dtsx as the catalog answers it: the runs up to it, and the one after it. */
const run = (id: number, status = 7) => ({ ok: true as const, value: { elapsedMs: 1, model: {
  overview: { id, status, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', executedAs: 'etl', caller: 'ana', use32bit: false, now: '2026-05-01T10:00:05Z', created: '2026-05-01T10:00:00Z', started: '2026-05-01T10:00:00Z', ...status === 2 ? {} : { ended: '2026-05-01T10:00:05Z' } },
  counts: [{ type: 70, count: 1 }], messages: [{ id: id * 10, time: '2026-05-01T10:00:01Z', type: 70, message: `Message of ${id}` }], truncated: false, tasks: [], tasksTruncated: false, parameters: [], dataFlows: [],
  runs: packageRuns.filter(other => other <= id).map(other => ({ id: other, status: other === id ? status : 7, created: '2026-05-01T10:00:00Z', started: '2026-05-01T10:00:00Z', ended: '2026-05-01T10:00:05Z', errors: 0, warnings: 0, caller: 'ana' })),
  ...id < 105 ? { newer: id + 1 } : {}
} } })
/** Types `text` in a field, as a user does, without leaving it. */
const type = (field: HTMLInputElement, text: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text); field.dispatchEvent(new Event('input', { bubbles: true })) })
const button = (root: ParentNode, name: string) => [...root.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)!
const settle = () => act(() => settled(6))
/** How the page's title may shrink: the shared rule, or the last one after it that matches this title. */
const titleFlex = (host: HTMLElement) => {
  const title = host.querySelector('.document-title')!
  return stylesheetRules().filter(rule => rule.at.length === 0 && rule.selector.includes('.document-title') && title.matches(rule.selector))
    .flatMap(rule => rule.declarations).filter(({ property }) => property === 'flex').at(-1)!.value
}
/** Enter on the first row of a package's Runs. */
const openRow = async (host: HTMLElement) => {
  const rows = host.querySelector<HTMLElement>('[role="grid"][aria-label="Runs"]')!
  for (const key of ['Home', 'Enter']) await act(async () => { rows.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: key === 'Home', bubbles: true, cancelable: true })) })
  await settle()
}
/** The columns of a running execution's own messages grid: each one's name, the text it leaves room for and the most it takes. */
const liveMessages = async ({ operations, api, live, mount }: Pick<ReturnType<typeof setup>, 'operations' | 'api' | 'live' | 'mount'>) => {
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  const before = grids.length
  await mount([operations.openExecution('source', 105)])
  await settle()
  const handle = live.handles.at(-1) as FakeLiveHandle
  expect(handle.source).toBe('ssis.execution')
  handle.tables.set('ssis.execution.live:0', liveTable('ssis.execution.live', [{ id: '1', event: 'OnInformation', source: 'Load facts', message: 'Loading' }]))
  await act(async () => { handle.set({ status: 'live' }); handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [] }) })
  await settle()
  const grid = grids.slice(before).filter(options => options.label === 'Messages').at(-1)!
  return grid.descriptor.columns.map((column, index) => [column.name, grid.widest?.[index], grid.startMost?.[index]] as const)
}

it('keeps the run, its path and the focus on the page while the run stepped to is read, and steps again meanwhile', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const crumbs = () => host.querySelector('.ssis-crumbs')!.textContent
  const title = () => host.querySelector('.document-title')!.textContent
  const older = button(host, 'Older Run')
  expect(title()).toBe('Execution 105')
  // What acts on the shown run's own package, parameters and tasks: off while they are not those of the run in the title.
  const acting = () => ['Re-run…', 'Open in SSIS Studio'].map(name => button(host.querySelector('.document-header')!, name).disabled)
  expect(acting()).toEqual([false, false])
  // The answers wait, as a slow server's do.
  const waiting: (() => void)[] = []
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => waiting.push(() => resolve(run(executionId))))) as never)
  older.focus()
  await act(async () => older.click())
  expect(title()).toBe('Execution 104')
  expect(crumbs()).toContain('Daily.dtsx')
  const page = host.querySelector('.ssis-run')!
  expect(page.getAttribute('aria-busy')).toBe('true')
  expect(page.hasAttribute('inert')).toBe(true)
  expect(host.querySelector('.skeleton')).toBeNull()
  expect(acting()).toEqual([true, true])
  expect(document.activeElement).toBe(older)
  await act(async () => older.click())
  expect(title()).toBe('Execution 103')
  expect(acting()).toEqual([true, true])
  expect(document.activeElement).toBe(older)
  await act(async () => waiting.forEach(answer => answer()))
  await settle()
  expect(title()).toBe('Execution 103')
  expect(crumbs()).toContain('Daily.dtsx')
  expect(host.querySelector('.ssis-run')!.getAttribute('aria-busy')).toBeNull()
  expect(acting()).toEqual([false, false])
  expect(button(host, 'Older Run')).toBe(older)
  expect(document.activeElement).toBe(older)
  // At the oldest run it stays focusable and leads nowhere.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  for (const expected of ['Execution 102', 'Execution 101', 'Execution 101']) {
    await act(async () => older.click())
    await settle()
    expect(title()).toBe(expected)
  }
  expect(older.getAttribute('aria-disabled')).toBe('true')
  expect(older.disabled).toBe(false)
  expect(document.activeElement).toBe(older)
})

it('steps on as often as Newer Run is pressed, never saying there is no later run before the run shown is read', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const waiting: (() => void)[] = []
  const answer = async () => { for (const next of waiting.splice(0)) await act(async () => next()); await settle() }
  // As many runs as an answer lists, down to 76: there are older ones.
  const listed = (id: number) => {
    const read = run(id), one = read.value.model.runs[0]!
    Object.assign(read.value.model, { runs: Array.from({ length: Math.min(ssisLimits.executionRuns, id) }, (_, index) => ({ ...one, id: id - index })) })
    return read
  }
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => waiting.push(() => resolve(listed(executionId))))) as never)
  const id = operations.openExecution('source', 101)
  await mount([id])
  await answer()
  const title = () => host.querySelector('.document-title')!.textContent
  const older = button(host, 'Older Run'), newer = button(host, 'Newer Run')
  const says = (arrow: HTMLElement) => [title(), arrow.getAttribute('aria-disabled'), arrow.title]
  const press = async (arrow: HTMLElement, times: number) => { arrow.focus(); for (let at = 0; at < times; at++) await act(async () => arrow.click()) }
  await press(newer, 3)
  expect(says(newer)).toEqual(['Execution 102', null, 'Reading execution 102'])
  await answer()
  expect(says(newer)).toEqual(['Execution 103', null, 'Reading execution 103'])
  await answer()
  expect(says(newer)).toEqual(['Execution 104', null, 'Reading execution 104'])
  await answer()
  expect(says(newer)).toEqual(['Execution 104', null, 'Newer run: execution 105, the run of Daily.dtsx after this one'])
  // Older Run takes a press back: the runs go no further. Nor do they past the last one.
  await press(newer, 2)
  await press(older, 1)
  await answer()
  expect(title()).toBe('Execution 104')
  await press(newer, 4)
  await answer()
  await answer()
  expect(says(newer)).toEqual(['Execution 105', 'true', 'No later run'])
  expect(document.activeElement).toBe(newer)
  // The oldest run listed is not the package's first until its own answer says so.
  await act(async () => { operations.go(id, { kind: 'execution', executionId: 76 }) })
  expect(says(older)).toEqual(['Execution 76', null, 'Reading execution 76'])
  await press(older, 1)
  await answer()
  expect(title()).toBe('Execution 75')
})

it('keeps the path, the arrows and the focus without the server, offering no run it cannot read and saying so for one never read', async () => {
  const { operations, ssisPlaces, connections, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const daily = { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' }
  api.packageRunsSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, model: { ...daily, runs: run(105).value.model.runs, truncated: false, now: '2026-05-01T10:00:05Z' } } })) as never)
  const id = operations.openPackage('source', daily.folder, daily.project, daily.package)
  await mount([id])
  await settle()
  await openRow(host)
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 105')
  await act(async () => operations.step(id, -1))
  await act(async () => { operations.openExecution('source', 104) })
  await settle()
  await act(async () => { operations.openExecution('source', 105) })
  await settle()
  const shown = () => [host.querySelector('.document-title')!.textContent, host.querySelector('.document-heading .status-pill, .document-heading .ssis-state-chip')!.textContent]
  const older = button(host, 'Older Run')
  older.focus()
  await act(async () => connections.remove('source'))
  await settle()
  expect(document.activeElement).toBe(older)
  expect([older.getAttribute('aria-disabled'), older.title]).toEqual(['true', executionText.runsOffline(operations.get(id)!.label)])
  const bar = host.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="103"]')!
  expect(bar.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { older.click(); bar.click() })
  expect(shown()).toEqual(['Execution 105', 'Disconnected'])
  await act(async () => bar.focus())
  expect(host.querySelector('.ssis-history-card')!.textContent).toContain(older.title)
  // Back walks the history all the same, here to a run whose read was let go.
  ssisPlaces.keepOnly(new Set(), [operations.get(id)!.trail.places.at(-2)!.key])
  await act(async () => operations.step(id, -1))
  await settle()
  expect(shown()).toEqual(['Execution 104', 'Disconnected'])
  expect(host.querySelector('.skeleton')).toBeNull()
  expect(host.querySelector('.ssis-page')!.textContent).toContain('is not connected')
  expect(host.querySelector('.ssis-crumbs')!.textContent).toContain('Daily.dtsx')
  expect(button(host, 'Older Run').getAttribute('aria-disabled')).toBe('true')
  expect(host.querySelector('.ssis-document')!.contains(document.activeElement)).toBe(true)
  // The package's runs lead to none either, and a package never read is not on its way.
  await act(async () => operations.step(id, -1))
  await settle()
  expect(shown()).toEqual(['Daily.dtsx', 'Disconnected'])
  expect(button(host, 'Last Execution').disabled).toBe(true)
  const { trail } = operations.get(id)!
  await openRow(host)
  expect(operations.get(id)!.trail).toBe(trail)
  expect([...host.querySelectorAll('.ssis-history-bar')].filter(item => item.getAttribute('aria-disabled') !== 'true')).toEqual([])
  await act(async () => host.querySelector<HTMLButtonElement>('.ssis-history-bar')!.focus())
  expect(host.querySelector('.ssis-history-card')!.textContent).toContain(executionText.runsOffline(operations.get(id)!.label))
  await act(async () => { operations.go(id, { kind: 'package', ...daily, package: 'Other.dtsx' }) })
  expect(shown()).toEqual(['Other.dtsx', 'Disconnected'])
  expect(host.querySelector('.skeleton')).toBeNull()
})

it('never keeps a run read before a reconnect while the next one is read', async () => {
  const { operations, connections, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId)) })) as never)
  button(host, 'Older Run').focus()
  await act(async () => button(host, 'Older Run').click())
  expect(host.querySelector('.ssis-run')!.getAttribute('aria-busy')).toBe('true')
  await act(async () => { connections.replace('source', connectionInfo('source', 2), connectionOptions) })
  await settle()
  expect(operations.connected(id)).toBe(true)
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 104')
  expect(host.querySelector('.ssis-run')).toBeNull()
  expect(host.querySelector('.skeleton')).not.toBeNull()
  expect(button(host, 'Re-run…').disabled).toBe(true)
  // The arrow waits with the rest of the header, and keeps its focus.
  expect(document.activeElement).toBe(button(host, 'Older Run'))
  expect(button(host, 'Older Run').getAttribute('aria-disabled')).toBe('true')
  await act(async () => answer())
  await settle()
  expect(document.activeElement).toBe(button(host, 'Older Run'))
})

/** A running execution's page, read before it logged anything, over a live view that has sampled once. */
const running = async () => {
  const f = setup()
  document.body.append(f.host)
  cleanups.push(() => f.host.remove())
  const early = run(105, 2)
  Object.assign(early.value.model, { messages: [] })
  f.api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => executionId === 105 ? early : run(executionId)) as never)
  const id = f.operations.openExecution('source', 105)
  await f.mount([id])
  await settle()
  const views = () => f.live.handles.filter(({ source }) => source === 'ssis.execution')
  const sample = async () => {
    const handle = views().at(-1)!
    handle.tables.set('ssis.execution.live:0', liveTable('ssis.execution.live', [{ messageId: '7', event: 'OnInformation', source: 'Load facts', message: 'Streamed' }]))
    await act(async () => { handle.set({ status: 'live', probes: { 'ssis.execution.live': { state: 'ok', intervalMs: 1000, effectiveIntervalMs: 1000, lastSampleAt: 1, series: [] } } } as never); handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [] }) })
    await settle()
  }
  await sample()
  const messages = () => f.host.querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')!
  const isLive = () => !!messages().closest('.live-grid')
  const chip = () => f.host.querySelector<HTMLButtonElement>('.document-heading .ssis-state-chip:not(.fill)')
  const end = async () => { await act(async () => views().at(-1)!.set({ status: 'ended', ended: { ended: 'disconnected' } } as never)); await settle() }
  return { ...f, id, views, sample, messages, isLive, chip, end }
}

it('says why a running execution no longer updates and reads it again, with the focus on its messages throughout', async () => {
  const { operations, api, host, id, views, sample, messages, isLive, chip, end } = await running()
  expect(isLive()).toBe(true)
  expect(chip()).toBeNull()
  expect(host.querySelector('.document-heading .live-pill')).not.toBeNull()
  const interval = () => host.querySelector<HTMLSelectElement>('[aria-label="Live Update Interval"]')!
  expect(interval().disabled).toBe(false)
  await act(async () => messages().focus())
  await end()
  expect(isLive()).toBe(false)
  // There is nothing left to set the pace of; it stays where it is.
  expect(interval().disabled).toBe(true)
  expect(document.activeElement).toBe(messages())
  expect(chip()!.textContent).toBe('Live updates stopped')
  // Said aloud as well: the chip itself is no announcement.
  const said = () => [...host.querySelectorAll('.document-heading [role="status"].visually-hidden')].map(item => item.textContent)
  expect(said()).toContain('Live updates stopped')
  expect(host.querySelector('.document-heading .live-pill')).toBeNull()
  // The page's own read has none of the messages counted since: it does not blame the filter.
  expect(host.querySelector('.ssis-run-messages')!.textContent).toContain(executionText.unread)
  await act(async () => chip()!.click())
  const reason = document.querySelector('.ssis-state-popover')!
  expect(reason.textContent).toContain(executionText.running)
  // Refresh takes the chip away, so the app gives its focus to the page's rows; the next live view replaces those.
  operations.focus = () => messages().focus()
  const reads = api.executionSsis.mock.calls.length, refresh = button(reason, 'Refresh')
  refresh.focus()
  await act(async () => refresh.click())
  await settle()
  expect(api.executionSsis.mock.calls.slice(reads).map(([request]) => (request as { executionId: number }).executionId)).toEqual([105])
  expect(views()).toHaveLength(2)
  await sample()
  expect(isLive()).toBe(true)
  expect(chip()).toBeNull()
  expect(document.activeElement).toBe(messages())
  // The run ends while it is read: the same rows, no longer live.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  await act(async () => operations.refreshPlace(id))
  await settle()
  expect(isLive()).toBe(false)
  expect(document.activeElement).toBe(messages())
  // A focus outside the messages is left where it is.
  const older = button(host, 'Older Run')
  older.focus()
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  await act(async () => operations.refreshPlace(id))
  await settle()
  expect(isLive()).toBe(true)
  expect(document.activeElement).toBe(older)
})

it('says that the server is not connected, not that a Refresh would help, once a running execution whose updates stopped lost it too', async () => {
  const { operations, connections, id, chip, end } = await running()
  await end()
  expect(chip()!.textContent).toBe('Live updates stopped')
  await act(async () => connections.replace('source', { ...connectionInfo('source'), lost: true } as never, connectionOptions))
  await settle()
  expect(operations.connected(id)).toBe(false)
  expect(chip()!.textContent).toBe('Disconnected')
  await act(async () => chip()!.click())
  const reason = document.querySelector('.ssis-state-popover')!
  expect(reason.textContent).toContain('is not connected')
  expect(reason.textContent).not.toContain(executionText.running)
  expect(button(reason, 'Refresh')).toBeUndefined()
})

it('shows a failed refresh of a running execution in place of its live pill, with Retry', async () => {
  const { api, host, isLive, chip } = await running()
  api.executionSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'Timed out', retryable: true } } })) as never)
  await act(async () => button(host, 'Refresh').click())
  await settle()
  expect(isLive()).toBe(true)
  expect(host.querySelector('.document-heading .live-pill')).toBeNull()
  await act(async () => chip()!.click())
  const reason = document.querySelector('.ssis-state-popover')!
  expect(reason.textContent).toContain('Timed out')
  expect(button(reason, 'Retry')).toBeDefined()
})

it('keeps the messages a running execution streamed while the run stepped to is read, then lets their view go', async () => {
  const { api, host, views, messages, isLive } = await running()
  const grid = messages(), view = views()[0]!
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId)) })) as never)
  await act(async () => button(host, 'Older Run').click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 104')
  expect(host.querySelector('.ssis-run')!.hasAttribute('inert')).toBe(true)
  expect(messages()).toBe(grid)
  expect(view.disposed).toBe(false)
  // Out of the page's sight, it samples no more than a hidden tab's.
  expect(view.owner.visible()).toBe(false)
  // A second step before the first is read keeps them too.
  await act(async () => button(host, 'Older Run').click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 103')
  expect(messages()).toBe(grid)
  await act(async () => answer())
  await settle()
  expect(host.querySelector('.ssis-run')!.hasAttribute('inert')).toBe(false)
  expect(isLive()).toBe(false)
  expect(view.disposed).toBe(true)
  expect(views()).toHaveLength(1)
})

it('lets a running execution\'s live view go at once when the page left it for no other run', async () => {
  const { operations, api, id, views } = await running()
  await act(async () => operations.step(id, -1))
  expect(operations.place(id)!.kind).toBe('list')
  expect(views()[0]!.disposed).toBe(true)
  await act(async () => operations.step(id, 1))
  await settle()
  expect(views()).toHaveLength(2)
  // Nor does one stay when the next run cannot be read.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => executionId === 105 ? run(105, 2) : { ok: false, code: 'TIMEOUT', error: 'Timed out' }) as never)
  await act(async () => { operations.openExecution('source', 104) })
  await settle()
  expect(views()[1]!.disposed).toBe(true)
  // Nor when the next run is shown in a tab of its own, so is never read here.
  await act(async () => operations.step(id, -1))
  await settle()
  expect(views()).toHaveLength(3)
  await act(async () => { operations.openRunTab('source', 104) })
  await act(async () => operations.step(id, 1))
  expect(operations.shadowed(id)).toBe(true)
  expect(views()[2]!.disposed).toBe(true)
})

it('leads on from a run that cannot be read, and moves the focus to the bar of the run opened from the run history', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => executionId === 104 ? { ok: false, code: 'TIMEOUT', error: 'Timed out' } : run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const older = button(host, 'Older Run')
  older.focus()
  await act(async () => older.click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 104')
  expect(host.querySelector('.ssis-page .inline-error')!.textContent).toContain('Timed out')
  expect(document.activeElement).toBe(older)
  // Which run comes before it is known, and so is the one after it: the run stepped from.
  expect([older.title, button(host, 'Newer Run').title].map(title => title.split(',')[0])).toEqual(['Older run: execution 103', 'Newer run: execution 105'])
  await act(async () => older.click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 103')
  // Stepped to from before it, only its own answer names the run after it: that is not known, rather than none.
  const newer = button(host, 'Newer Run')
  await act(async () => { newer.focus(); newer.click() })
  await settle()
  expect([host.querySelector('.document-title')!.textContent, newer.getAttribute('aria-disabled'), newer.title]).toEqual(['Execution 104', 'true', 'Execution 104 was not read, so the run after it is not known'])
  await act(async () => older.click())
  await settle()
  const bar = host.querySelector<HTMLButtonElement>('.ssis-history-bar[data-run="102"]')!
  await act(async () => bar.focus())
  await act(async () => bar.click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 102')
  expect((document.activeElement as HTMLElement).dataset.run).toBe('102')
})

it('keeps the focus in the page across Alt+Left and Alt+Right: on the same control of the run stepped to', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  await act(async () => button(host, 'Older Run').click())
  await settle()
  const title = () => host.querySelector('.document-title')!.textContent
  const step = async (delta: -1 | 1) => { await act(async () => operations.step(id, delta)); await settle() }
  const controls: readonly [string, () => HTMLElement][] = [
    ['a tab', () => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent!.startsWith('Details'))!],
    ['the messages', () => host.querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')!],
    ['a chip', () => host.querySelector<HTMLElement>('.ssis-run-messages-bar .chip')!],
    ['a section', () => host.querySelector<HTMLElement>('.ssis-run-section-toggle')!]
  ]
  for (const [name, control] of controls) {
    for (const [delta, expected] of [[-1, 'Execution 105'], [1, 'Execution 104']] as const) {
      const before = control()
      await act(async () => before.focus())
      expect(document.activeElement, name).toBe(before)
      await step(delta)
      expect(title()).toBe(expected)
      expect(document.activeElement, name).toBe(control())
    }
  }
  // A bar of the run history is the run's own.
  await act(async () => host.querySelector<HTMLElement>('.ssis-history-bar[aria-current]')!.focus())
  await step(-1)
  expect((document.activeElement as HTMLElement).dataset.run).toBe('105')
  // Enter held on an arrow steps once.
  const older = button(host, 'Older Run'), enter = (repeat: boolean) => new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
  expect([false, true].map(repeat => older.dispatchEvent(enter(repeat)))).toEqual([true, false])
  // While the next run is read, the page it was in is inert: the document holds the focus, not the page's body.
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId)) })) as never)
  await act(async () => controls[1]![1]().focus())
  await act(async () => operations.openExecution('source', 101))
  expect(document.activeElement).toBe(host.querySelector('.ssis-document'))
  await act(async () => answer())
  await settle()
  expect(title()).toBe('Execution 101')
  expect(document.activeElement).toBe(controls[1]![1]())
})

it('gives the focus of the page left to the rows of the list or package gone to, once they are there, and never takes it from elsewhere', async () => {
  const { operations, api, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const rows = () => host.querySelector<HTMLElement>('.ssis-document [role="grid"]')
  const show = async () => {
    const handle = live.handles.at(-1) as FakeLiveHandle
    handle.tables.set('ssis.operations.list:0', liveTable('ssis.operations.list', [{ operationId: '105', type: 'Create and start execution', status: 'Succeeded' }]))
    await act(async () => { handle.set({ status: 'live' }); handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [] }) })
    await settle()
  }
  const id = operations.open('source', 'operations')
  await mount([id])
  await show()
  // Drawn first, a document leaves the focus to what opened it.
  expect(document.activeElement).toBe(document.body)
  rows()!.focus()
  await act(async () => { operations.openExecution('source', 105) })
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 105')
  expect(document.activeElement).toBe(host.querySelector('.ssis-run-messages [role="grid"]'))
  // The package's runs take a while: the document has the focus until they are drawn.
  let answer = () => {}
  api.packageRunsSsis.mockImplementation((() => new Promise(resolve => { answer = () => resolve({ ok: true, value: { elapsedMs: 1, model: { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', runs: run(105).value.model.runs, truncated: false, now: '2026-05-01T10:00:05Z' } } }) })) as never)
  await act(async () => { operations.openPackage('source', 'Finance', 'Loads', 'Daily.dtsx') })
  await settle()
  expect(document.activeElement).toBe(host.querySelector('.ssis-document'))
  await act(async () => answer())
  await settle()
  expect(document.activeElement).toBe(host.querySelector('[data-ssis-page="package"] [role="grid"]'))
  const step = async (delta: -1 | 1) => { await act(async () => operations.step(id, delta)); await settle() }
  await step(-1)
  expect(document.activeElement).toBe(host.querySelector('.ssis-run-messages [role="grid"]'))
  await step(-1)
  if (!rows()) { expect(document.activeElement).toBe(host.querySelector('.ssis-document')); await show() }
  expect(operations.place(id)!.kind).toBe('list')
  expect(document.activeElement).toBe(rows())
  // A focus outside the document stays where it is.
  const elsewhere = document.body.appendChild(document.createElement('button'))
  cleanups.push(() => elsewhere.remove())
  elsewhere.focus()
  await step(1)
  expect(document.activeElement).toBe(elsewhere)
})

it('takes the focus along from a run\'s own tab: to the same arrow or bar of the run in the next tab, and to the rows of any other page', async () => {
  const { operations, documents, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => executionId === 101 ? { ok: false, code: 'TIMEOUT', error: 'Timed out' } : run(executionId)) as never)
  api.packageRunsSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, model: { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', runs: run(105).value.model.runs, truncated: false, now: '2026-05-01T10:00:05Z' } } })) as never)
  // The editor draws only the tab in front.
  const show = async () => { await mount([documents.active!.id]); await settle() }
  const title = () => host.querySelector('.document-title')!.textContent
  const press = async (control: HTMLElement) => { await act(async () => { control.focus(); control.click() }); await show() }
  const first = operations.openRunTab('source', 104)
  await show()
  // Opened, it leaves the focus to what opened it.
  expect(document.activeElement).toBe(document.body)
  button(host, 'Older Run').focus()
  for (const expected of ['Execution 103', 'Execution 102']) {
    await press(document.activeElement as HTMLElement)
    expect(title()).toBe(expected)
    expect(document.activeElement).toBe(button(host, 'Older Run'))
  }
  // A tab already open takes it the same way, and does not take it again when it is only shown.
  await press(button(host, 'Newer Run'))
  expect(title()).toBe('Execution 103')
  expect(document.activeElement).toBe(button(host, 'Newer Run'))
  await act(async () => documents.activate(first))
  await show()
  expect(document.activeElement).toBe(document.body)
  await press(host.querySelector<HTMLElement>('.ssis-history-bar[data-run="102"]')!)
  expect(title()).toBe('Execution 102')
  expect((document.activeElement as HTMLElement).dataset.run).toBe('102')
  // A run that cannot be read has no run beside it to step to: its first button that works.
  await press(button(host, 'Older Run'))
  expect(title()).toBe('Execution 101')
  expect(document.activeElement).toBe(button(host, 'Refresh'))
  await act(async () => documents.activate(first))
  await show()
  await press(button(host, 'All Runs'))
  expect(document.activeElement).toBe(host.querySelector('[data-ssis-page="package"] [role="grid"]'))
  // While the run is read, its document holds the focus; a tab left meanwhile does not take it when it is shown again.
  const list = documents.active!.id
  await act(async () => documents.activate(first))
  await show()
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId)) })) as never)
  await press(button(host, 'Newer Run'))
  const newer = documents.active!.id
  expect(document.activeElement).toBe(host.querySelector('.ssis-document'))
  await act(async () => documents.activate(first))
  await show()
  await act(async () => answer())
  await act(async () => documents.activate(newer))
  await show()
  expect(title()).toBe('Execution 105')
  expect(document.activeElement).toBe(document.body)
  await act(async () => { await documents.close(newer) })
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  await act(async () => documents.activate(list))
  await show()
  // From Operations to a run's own tab, in front of it or beside it: the run is the tab the user is in either way.
  await act(async () => { operations.go(list, { kind: 'execution', executionId: 105 }) })
  await settle()
  for (const verb of ['Open in Tab', 'Open Beside']) {
    await press(button(host, verb))
    const own = documents.active!.id
    expect(own).not.toBe(list)
    expect(title()).toBe('Execution 105')
    expect(document.activeElement).toBe(host.querySelector('.ssis-run-messages [role="grid"]'))
    await act(async () => { await documents.close(own) })
    await act(async () => documents.activate(list))
    await show()
  }
  // To a run that has its own tab already.
  await press(button(host, 'Older Run'))
  expect(documents.active!.id).toBe(first)
  expect(document.activeElement).toBe(button(host, 'Older Run'))
  // In another group the document left stays in view, with the focus until the step takes it; a focus elsewhere is not taken.
  await mount([first, list])
  const inside = (id: string) => host.querySelector<HTMLElement>(`[data-ssis-operations="${id}"]`)!
  await act(async () => { const all = button(inside(first), 'All Runs'); all.focus(); all.click() })
  await settle()
  expect(document.activeElement).toBe(inside(list).querySelector('[role="grid"]'))
  const elsewhere = document.body.appendChild(document.createElement('button'))
  cleanups.push(() => elsewhere.remove())
  await act(async () => { elsewhere.focus(); operations.go(first, { kind: 'execution', executionId: 103 }) })
  await show()
  expect(title()).toBe('Execution 103')
  expect(document.activeElement).toBe(elsewhere)
})

it('leaves the focus with a document gone back to while the run opened from it is read in another group', async () => {
  const { operations, documents, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const source = operations.openRunTab('source', 104)
  await mount([source])
  await settle()
  const inside = (id: string) => host.querySelector<HTMLElement>(`[data-ssis-operations="${id}"]`)!
  const messages = (id: string) => inside(id).querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')!
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId)) })) as never)
  for (const [executionId, back] of [[103, true], [102, false]] as const) {
    messages(source).focus()
    await act(async () => { operations.go(source, { kind: 'execution', executionId }) })
    const opened = documents.active!.id
    await mount([source, opened])
    await settle()
    // The run being read holds the focus, though its source is still in view.
    expect(document.activeElement).toBe(inside(opened).closest('.ssis-document'))
    if (back) messages(source).focus()
    await act(async () => answer())
    await settle()
    expect(document.activeElement).toBe(messages(back ? source : opened))
  }
})

it('shows a run whose answer names no data flows, from its first read on, as one without any', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const read = run(103)
  delete (read.value.model as { dataFlows?: unknown }).dataFlows
  let answer = () => {}
  api.executionSsis.mockImplementation((() => new Promise(resolve => { answer = () => resolve(read) })) as never)
  const id = operations.openExecution('source', 103)
  await mount([id])
  await settle()
  expect(host.querySelector('.skeleton')).not.toBeNull()
  await act(async () => answer())
  await settle()
  await act(async () => operations.setRunView(id, 'dataFlows'))
  await settle()
  expect(host.querySelector('.ssis-run-dataflows [role="grid"]')).not.toBeNull()
  expect(host.querySelector('.ssis-run-dataflows')!.textContent).toContain('No data flow statistics were recorded')
})

it('reads the chosen message only for its own run: the next run stepped to starts with none', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const none = 'Select a message to read it whole.', detail = () => host.querySelector('.ssis-run-messages')!.textContent
  expect(detail()).toContain(none)
  await act(async () => grids.filter(({ label }) => label === 'Messages').at(-1)!
    .onSelection({ entry: 'document', active: { row: 0, column: 1 }, anchor: { row: 0, column: 1 }, blocks: [{ anchor: { row: 0, column: 1 }, focus: { row: 0, column: 1 } }] } as never))
  expect(detail()).toContain('Message of 105')
  await act(async () => button(host, 'Older Run').click())
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Execution 104')
  expect(detail()).toContain(none)
})

it('asks before a stop, and shows one on its way, over the page rather than in it', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  let answer = (_result: unknown) => {}
  api.executeSsis.mockImplementation((() => new Promise(resolve => { answer = resolve })) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const flow = () => [...host.querySelector('.ssis-page')!.children].map(child => child.className)
  const verbs = () => [...host.querySelectorAll('.document-actions .document-verb')].map(verb => verb.textContent)
  const before = flow(), actions = verbs()
  expect(actions).toContain('Stop Operation')
  await act(async () => operations.requestStop(id))
  const question = () => document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Stop Operation"]')
  expect(question()).not.toBeNull()
  expect(host.contains(question())).toBe(false)
  expect(document.activeElement!.textContent).toBe('Keep Running')
  expect(document.getElementById(question()!.getAttribute('aria-describedby')!)!.textContent).toContain('Daily.dtsx')
  expect(flow()).toEqual(before)
  // A press elsewhere leaves the run alone, as Escape does. The page has the focus before the press lands, so what is
  // pressed takes it from there, and what takes none (a count, a chip) leaves it there; nothing takes it later.
  const rows = host.querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')!
  rows.getClientRects = () => [new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList
  const focused: unknown[] = []
  Object.assign((operations as unknown as { readonly options: object }).options, { focus: (...to: unknown[]) => { focused.push(to) } })
  await act(async () => { host.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(question()).toBeNull()
  expect(operations.get(id)!.confirm).toBeUndefined()
  expect(document.activeElement).toBe(rows)
  expect(focused).toEqual([])
  // Its own button is off while it is asked, so the page has the focus next, where it was scrolled to: also from the
  // question's words, once pressed, and when the run it asks about goes from under it.
  const page = [id, { preventScroll: true }]
  const escape = () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }
  const other = run(105, 2)
  other.value.model.overview.package = 'Other.dtsx'
  const replaced = async () => {
    api.executionSsis.mockImplementationOnce((async () => other) as never)
    operations.refreshPlace(id)
    await settled(6)
  }
  for (const [end, from] of [[escape], [escape, () => question()!], [replaced], [() => button(question()!, 'Keep Running').click()]] as const) {
    await act(async () => { operations.refreshPlace(id); await settled(6) })
    await act(async () => operations.requestStop(id))
    expect(button(host, 'Stop Operation').disabled).toBe(true)
    if (from) from().focus()
    focused.length = 0
    await act(async () => { await end() })
    expect(question()).toBeNull()
    expect(focused).toEqual([page])
  }
  expect(api.executeSsis).not.toHaveBeenCalled()
  await act(async () => operations.requestStop(id))
  focused.length = 0
  await act(async () => button(question()!, 'Stop Operation').click())
  expect(focused).toEqual([page])
  await settle()
  const chip = [...host.querySelectorAll<HTMLButtonElement>('.document-heading button')].find(item => item.textContent === 'Stopping operation 105…')!
  expect(chip).toBeDefined()
  expect([...host.querySelectorAll('.document-heading [role="status"].visually-hidden')].map(item => item.textContent)).toContain('Stopping operation 105…')
  expect(flow()).toEqual(before)
  expect(verbs()).toEqual(actions)
  await act(async () => chip.click())
  await act(async () => button(document, 'Cancel Stopping Operation 105').click())
  expect(api.cancelSsis).toHaveBeenCalled()
  await act(async () => answer({ ok: true, value: { steps: [{ status: 'done', title: 'Stop' }], elapsedMs: 1 } }))
  await settle()
  expect(host.querySelector('.document-heading button')).toBeNull()
  expect(flow()).toEqual(before)
  expect(verbs()).toEqual(actions)
})

it('takes the Stop question back when another tab covers the document, and asks again on the way back', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const question = () => document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Stop Operation"]')
  await act(async () => operations.requestStop(id))
  expect(question()).not.toBeNull()
  // The editor draws only the tab in front.
  await mount([])
  expect(question()).toBeNull()
  expect(operations.get(id)!.confirm).toBeUndefined()
  await mount([id])
  await settle()
  expect(question()).toBeNull()
  const stop = button(host, 'Stop Operation')
  expect(stop.disabled).toBe(false)
  await act(async () => stop.click())
  expect(question()).not.toBeNull()
  expect(api.executeSsis).not.toHaveBeenCalled()
  // One asked before its document is drawn is drawn with it, at a place of the document's.
  await act(async () => operations.answerStop(id, false))
  await mount([])
  await act(async () => operations.requestStop(id))
  await mount([id])
  expect(question()).not.toBeNull()
  expect(question()!.style.left).toMatch(/^\d+px$/)
})

it('keeps room in the heading for a stop on its way, so its chip moves nothing that is there', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  let answer = (_result: unknown) => {}
  api.executeSsis.mockImplementation((() => new Promise(resolve => { answer = resolve })) as never)
  const room = () => host.querySelector('.document-heading .ssis-stopping-room'), chip = () => host.querySelector<HTMLElement>('.document-heading .ssis-state-chip.fill')
  const list = operations.open('source', 'operations')
  await mount([list])
  expect(room()).not.toBeNull()
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  expect(room()).not.toBeNull()
  await act(async () => operations.requestStop(id))
  await act(async () => button(document.querySelector('[role="alertdialog"]')!, 'Stop Operation').click())
  await settle()
  expect(room()).toBeNull()
  // Its words may be cut, so its tip says them.
  expect(chip()!.title).toContain('Stopping operation 105…')
  await act(async () => answer({ ok: true, value: { steps: [{ status: 'done', title: 'Stop' }], elapsedMs: 1 } }))
  await settle()
  expect(chip()).toBeNull()
  expect(room()).not.toBeNull()
  const css = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.at.length === 0 && rule.selector.split(', ').includes(selector)).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
  const least = css('.document-heading .state-chip-trigger.ssis-state-chip.fill')
  expect(least).toMatchObject({ flex: '1 1 0', 'max-width': 'max-content' })
  expect(css('.document-heading .ssis-stopping-room')).toMatchObject({ flex: 'none', width: least['min-width'] })
  for (const heading of ['.ssis-monitor-list .document-heading', '.document-frame[data-ssis-run] .document-heading']) expect(css(heading)['flex-wrap']).toBe('nowrap')
  // In a narrow page the live state's words give way, never the name of the list or run.
  expect(titleFlex(host)).toBe('none')
  expect(css('.ssis-run-state-pills > .live-pill')).toMatchObject({ flex: '0 1 auto' })
  expect(css('.ssis-run-state-pills > .live-pill > span:last-child')).toMatchObject({ 'min-width': '0', 'text-overflow': 'ellipsis' })
})

it('keeps a run whose refresh fails on the page, with the reason and Retry behind a chip in its header', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  const flow = () => [...host.querySelector('.ssis-page')!.children].map(child => child.className)
  const before = flow()
  api.executionSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'Timed out', retryable: true } } })) as never)
  await act(async () => button(host, 'Refresh').click())
  await settle()
  expect(flow()).toEqual(before)
  expect(host.querySelector('.inline-error')).toBeNull()
  expect(host.querySelector('.document-heading .ssis-state-chip')!.textContent).toMatch(staleSince)
  await act(async () => host.querySelector<HTMLButtonElement>('.document-heading .ssis-state-chip')!.click())
  const reason = document.querySelector('.ssis-state-popover')!
  expect(reason.textContent).toContain('Timed out')
  // Reading again brings the chip's end, and the focus in its popover goes to the page, which stays as it was scrolled.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const focused: unknown[] = []
  operations.focus = (...to) => { focused.push(to) }
  const retry = button(reason, 'Retry')
  retry.focus()
  await act(async () => retry.click())
  await settle()
  expect(host.querySelector('.document-heading .ssis-state-chip')).toBeNull()
  expect(document.querySelector('.ssis-state-popover')).toBeNull()
  expect(focused).toEqual([[id, { preventScroll: true }]])
  // Where the app's focus(id) goes.
  expect(host.querySelector(`[data-ssis-operations="${id}"] [role="grid"]`)).not.toBeNull()
})

it('gives the focus of a chip that goes to the first control of a page without a grid: a comparison all of whose parameters match', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const read = async ({ executionId }: { executionId: number }) => {
    const answer = run(executionId)
    Object.assign(answer.value.model, { parameters: [{ objectType: 20, name: 'BatchSize', dataType: 'Int32', value: '100', sensitive: false, required: false, valueSet: true, runtimeOverride: false }] })
    return answer
  }
  api.executionSsis.mockImplementation(read as never)
  // As the app does, once what is drawn next is there.
  Object.assign((operations as unknown as { readonly options: object }).options, { focus: (...to: Parameters<typeof focusOperations>) => { void Promise.resolve().then(() => focusOperations(...to)) } })
  const id = operations.openCompare('source', 104, 105)
  await mount([id])
  await settle()
  expect(host.querySelectorAll('[role="grid"]')).toHaveLength(1)
  await act(async () => host.querySelector<HTMLInputElement>('.ssis-cmp-toggle input')!.click())
  expect(host.querySelectorAll('[role="grid"]')).toHaveLength(0)
  api.executionSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'Timed out', retryable: true } } })) as never)
  await act(async () => button(host, 'Refresh').click())
  await settle()
  await act(async () => host.querySelector<HTMLButtonElement>('.document-heading .ssis-state-chip')!.click())
  api.executionSsis.mockImplementation(read as never)
  const retry = button(document.querySelector('.ssis-state-popover')!, 'Retry')
  retry.focus()
  await act(async () => retry.click())
  await settle()
  expect(host.querySelector('.document-heading .ssis-state-chip')).toBeNull()
  expect(host.querySelectorAll('[role="grid"]')).toHaveLength(0)
  expect(document.activeElement).toBe(button(host, 'Refresh'))
})

it('keeps the preview\'s place in All Executions, and opens the run a double-click chose wherever its second press lands', async () => {
  const { operations, api, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  const monitor = () => host.querySelector<HTMLElement>('.ssis-monitor')!
  expect(monitor().dataset.preview).toBe('true')
  expect(host.querySelector('.ssis-monitor-detail')!.textContent).toContain('No preview open')
  await act(async () => operations.preview(id, 103))
  await settle()
  const refresh = () => button(host.querySelector('.ssis-monitor-detail')!, 'Refresh')
  const press = (target: Element, detail: number) => {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail }))
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail }))
  }
  // Two presses that never began on a row are the button's own.
  await act(async () => { press(refresh(), 1); press(refresh(), 2) })
  await settle()
  expect(operations.place(id)?.kind).toBe('list')
  let row: Element
  Object.assign(document, { elementsFromPoint: () => [row] })
  cleanups.push(() => { delete (document as { elementsFromPoint?: unknown }).elementsFromPoint })
  const rowIn = (pane: string) => {
    const grid = document.createElement('div')
    grid.setAttribute('role', 'grid')
    grid.innerHTML = '<div role="row" data-row="0"></div>'
    host.querySelector(pane)!.append(grid)
    registerGridTarget(grid, () => ({ row: 0 }))
    return grid.firstElementChild!
  }
  // A message's row is not a run's: a double-click there reads the message where it is.
  row = rowIn('.ssis-monitor-detail')
  await act(async () => { press(row, 1); press(row, 2) })
  await settle()
  expect(operations.place(id)?.kind).toBe('list')
  row = rowIn('.ssis-monitor-list')
  // Beside the preview the list stays where it is: its row's own double-click opens it, not the run previewed before.
  await act(async () => { press(row, 1); press(row, 2) })
  await settle()
  expect(operations.place(id)?.kind).toBe('list')
  const reads = api.executionSsis.mock.calls.length
  await act(async () => { press(row, 1); press(refresh(), 2) })
  await settle()
  expect(operations.place(id)).toMatchObject({ kind: 'execution', executionId: 103 })
  expect(api.executionSsis).toHaveBeenCalledTimes(reads)
  // With the run in a tab of its own the list stays: in a wide group its placeholder stays beside it, and only that press's own click is not the preview's.
  await act(async () => operations.step(id, -1))
  await act(async () => operations.preview(id, 103))
  await settle()
  await act(async () => { operations.openRunTab('source', 103) })
  row = rowIn('.ssis-monitor-list')
  const close = () => button(host, 'Close Preview')
  await act(async () => { press(row, 1); press(close(), 2) })
  expect(operations.place(id)?.kind).toBe('list')
  expect(operations.get(id)!.preview?.executionId).toBe(103)
  // A click with no press before it, as assistive technology and Enter on a button make, is the button's own.
  const released = (detail = 0) => close().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }))
  await act(async () => { released(1) })
  expect(operations.get(id)!.preview).toBeUndefined()
  await act(async () => operations.preview(id, 103))
  await act(async () => { row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 })); close().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 2 })) })
  await act(async () => { released() })
  expect(operations.get(id)!.preview).toBeUndefined()
  // A list that stopped has none to offer, and other lists have no preview to keep a place for.
  expect(monitor().dataset.preview).toBe('true')
  const handle = live.handles.findLast(({ source }) => source === 'ssis.operations') as FakeLiveHandle
  await act(async () => handle.set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'No access.', ticks: 0, elapsedMs: 1 } } as never))
  expect(monitor().dataset.preview).toBe('false')
  expect(host.textContent).not.toContain('No preview open')
  await act(async () => handle.set({ status: 'live', ended: undefined } as never))
  expect(monitor().dataset.preview).toBe('true')
  await act(async () => operations.open('source', 'operations'))
  expect(monitor().dataset.preview).toBe('false')
})

it('says in the preview\'s place why it shows no run: none chosen, a row that is no execution, or no server', async () => {
  const { operations, connections, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const id = operations.open('source', 'executions')
  await mount([id])
  const said = () => host.querySelector('.ssis-monitor-detail .empty-state')!.textContent
  expect(said()).toContain('Click an execution, or press Space on the selected one')
  const columns = liveProbes['ssis.operations.list'].tables![0]!.columns.map(column => column.id)
  const grid = new class extends SnapshotStore<LiveGridSnapshot> { show(next: unknown) { this.publish(next as LiveGridSnapshot) } }({ newRows: 0, following: true, lost: false })
  operations.attachGrid(id, grid as unknown as LiveGrid)
  const text = columns.map(column => ({ operationId: '44', type: 'Validate project', status: 'Succeeded', project: 'Loads' } as Record<string, string>)[column] ?? '')
  const select = async (key: string, row: string[]) => {
    await act(async () => grid.show({ activeKey: key, selection: { active: { row: 0 } }, table: { mode: 'snapshot', handle: { getWindow: async () => ({ count: 1, text: row }) } } }))
    operations.choosePreview(id, 'context')
    await act(() => vi.waitFor(() => expect(operations.get(id)!.selected).toMatchObject({ id: Number(key), type: expect.any(Number) })))
  }
  // An execution selected with its preview closed, as Close and Back leave it: nothing says that none is.
  await select('43', columns.map(column => ({ operationId: '43', type: 'Create and start execution', status: 'Succeeded', project: 'Loads' } as Record<string, string>)[column] ?? ''))
  expect(operations.get(id)!.selected).toMatchObject({ id: 43 })
  expect(said()).toContain('No preview open')
  await select('44', text)
  expect(operations.get(id)!.selected).toMatchObject({ id: 44 })
  expect(said()).toContain('Nothing to preview')
  expect(said()).toContain('Operation 44')
  await act(async () => connections.remove('source'))
  expect(said()).toContain('again to preview its executions.')
  expect(said()).not.toContain('press Space')
})

it('previews the run a press on the list chooses, wherever it is, but none behind the menu that a right press opens', async () => {
  for (const [platform, press, previews] of [
    ['win32', { button: 0 }, true], ['win32', { button: 2 }, false], ['win32', { button: 0, ctrlKey: true }, true],
    ['darwin', { button: 0 }, true], ['darwin', { button: 2 }, false], ['darwin', { button: 0, ctrlKey: true }, false]
  ] as const) for (const at of ['header', 'row'] as const) {
    const { operations, host, mount } = setup({ platform })
    document.body.append(host)
    cleanups.push(() => host.remove())
    const id = operations.open('source', 'executions')
    await mount([id])
    const cells = ['108', 'Create and start execution', 'Running', 'F', 'P', 'Load.dtsx', '']
    const table = { mode: 'snapshot', descriptor: { rowsAvailable: 2, truncated: true }, handle: { getWindow: async () => ({ count: 1, text: cells }) } }
    const grid = new class extends SnapshotStore<LiveGridSnapshot> { show(next: object) { this.publish({ newRows: 0, following: true, lost: false, table, ...next } as unknown as LiveGridSnapshot) } }({ newRows: 0, following: true, lost: false })
    // As the user's own filter leaves the list: nothing in it is chosen.
    operations.gridState(id).cleared = true
    operations.attachGrid(id, grid as unknown as LiveGrid)
    grid.show({})
    const root = document.createElement('div')
    root.setAttribute('role', 'grid')
    root.append(document.createElement('div'))
    host.querySelector('.ssis-operations-grid')!.append(root)
    registerGridTarget(root, () => at === 'row' ? { row: 0 } : { column: 1 })
    // The grid selects as it handles the press; the row's key is read after it.
    root.addEventListener('pointerdown', () => { operations.gridState(id).cleared = undefined; grid.show({ selection: { active: { row: 0 } } }) })
    Object.assign(document, { elementsFromPoint: () => [root.firstElementChild] })
    cleanups.push(() => { delete (document as { elementsFromPoint?: unknown }).elementsFromPoint })
    vi.useFakeTimers()
    try {
      await act(async () => {
        root.firstElementChild!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, ...press }))
        if (!previews) operations.menuOpens({ kind: 'ssisOperations', tabId: id })
        await vi.advanceTimersByTimeAsync(10)
        grid.show({ activeKey: '108', selection: { active: { row: 0 } } })
        await vi.advanceTimersByTimeAsync(400)
      })
    } finally { vi.useRealTimers() }
    // Chosen either way, so Open and Stop Operation act on it.
    expect([platform, press, at, operations.get(id)!.selected?.id, operations.get(id)!.preview?.executionId]).toEqual([platform, press, at, 108, previews ? 108 : undefined])
  }
})

it('gives a run\'s page its whole header before it is read, so its arrival moves none of it', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  let answer = () => {}
  api.executionSsis.mockImplementation((({ executionId }: { executionId: number }) => new Promise(resolve => { answer = () => resolve(run(executionId, executionId === 105 ? 2 : 7)) })) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  const detail = () => host.querySelector<HTMLElement>('.ssis-monitor-detail')!
  const controls = () => [...detail().querySelectorAll('.document-actions button, .document-actions select')].map(control => control.getAttribute('aria-label') ?? control.textContent)
  const facts = () => [...detail().querySelectorAll('.document-facts dt')].map(fact => fact.textContent)
  const enabled = () => [...detail().querySelectorAll<HTMLButtonElement>('.document-actions button')].filter(control => !control.disabled && control.getAttribute('aria-disabled') !== 'true').map(control => control.textContent)
  await act(async () => operations.preview(id, 103))
  expect(detail().querySelector('.skeleton')).not.toBeNull()
  const awaited = [controls(), facts()]
  expect(awaited[0]!.slice(0, 5)).toEqual(['Re-run…', 'Open in SSIS Studio', 'Older Run', 'Newer Run', 'Open'])
  expect(enabled()).toEqual(['Open', 'Open in Tab', 'Open Beside'])
  // Each dash has the room of what it stands for, so the facts wrap as they will.
  expect([...detail().querySelectorAll('.document-facts dd')].every(fact => fact.textContent === '—' && fact.hasAttribute('data-reserve'))).toBe(true)
  await act(async () => answer())
  await settle()
  expect(detail().querySelector('.skeleton')).toBeNull()
  expect([controls(), facts()]).toEqual(awaited)

  // The row it was chosen in says which package runs, and that it does: the live controls are there from the start too.
  const row = liveProbes['ssis.operations.list'].tables![0]!.columns.map(column => ({ operationId: '105', type: 'Create and start execution', status: 'Running', folder: 'Finance', project: 'Loads', package: 'Daily.dtsx' } as Record<string, string>)[column.id] ?? '')
  const grid = new class extends SnapshotStore<LiveGridSnapshot> { show(next: unknown) { this.publish(next as LiveGridSnapshot) } }({ newRows: 0, following: true, lost: false })
  await act(async () => { operations.closePreview(id); operations.attachGrid(id, grid as unknown as LiveGrid) })
  await act(async () => grid.show({ activeKey: '105', selection: { active: { row: 0 } }, table: { mode: 'snapshot', handle: { getWindow: async () => ({ count: 1, text: row }) } } }))
  await act(() => vi.waitFor(() => expect(operations.get(id)!.selected).toMatchObject({ id: 105, status: 2 })))
  await act(async () => operations.preview(id, 105))
  expect(detail().querySelector('.skeleton')).not.toBeNull()
  expect(detail().querySelector('.document-subtitle')!.textContent).toBe('Finance \\ Loads \\ Daily.dtsx')
  const running = controls()
  expect(running).toEqual(['Live Update Interval', 'Re-run…', 'Open in SSIS Studio', 'Older Run', 'Newer Run', 'Open', 'Open in Tab', 'Open Beside', 'Stop Operation', 'Pause', 'Refresh'])
  await act(async () => answer())
  await settle()
  expect(controls()).toEqual(running)
})

it('heads a preview as the run\'s own page: its name once, the page\'s verbs on this run, and Close at the heading\'s end', async () => {
  const { operations, documents, api, commands, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, executionId === 105 ? 2 : 7)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  const detail = () => host.querySelector<HTMLElement>('.ssis-monitor-detail')!
  const verbs = () => [...detail().querySelectorAll<HTMLButtonElement>('.document-actions .document-verb')].map(verb => `${verb.textContent}${verb.disabled ? ' (off)' : ''}`)
  await act(async () => operations.preview(id, 103))
  await settle()
  expect(detail().textContent!.match(/Execution 103/g)).toHaveLength(1)
  expect(detail().textContent).not.toContain('Preview')
  expect(detail().querySelector('.document-heading')!.lastElementChild!.getAttribute('aria-label')).toBe('Close Preview')
  expect(verbs()).toEqual(['Open', 'Open in Tab', 'Open Beside', 'Refresh'])
  // Where the run stands against the list is in the heading too, before Close.
  const note = () => detail().querySelector('.document-heading .ssis-preview-note')?.textContent
  expect(note()).toBeUndefined()
  await act(async () => operations.update(id, filters => ({ ...filters, statuses: [4] })))
  expect(note()).toBe('Outside current filters')
  await act(async () => operations.clearFilters(id))
  expect(note()).toBeUndefined()
  // Nothing is selected in the list, so the list's own verb could not run; the preview's acts on its run.
  const executed: string[] = []
  const execute = commands.execute.bind(commands)
  commands.execute = ((command, ...rest) => { executed.push(command); return execute(command, ...rest) }) as typeof commands.execute
  const reads = api.executionSsis.mock.calls.length
  await act(async () => button(detail(), 'Refresh').click())
  await settle()
  expect(executed).toEqual(['ssis.refreshOperations'])
  expect(api.executionSsis.mock.calls.slice(reads).map(([request]) => (request as { executionId: number }).executionId)).toEqual([103])
  // A run still on its way offers what its page does, Stop Operation as the danger it is there.
  await act(async () => operations.preview(id, 105))
  await settle()
  expect(verbs().map(verb => verb.replace(' (off)', ''))).toEqual(['Open', 'Open in Tab', 'Open Beside', 'Stop Operation', 'Pause', 'Refresh'])
  const stop = button(detail(), 'Stop Operation')
  expect(stop.disabled).toBe(false)
  expect(stop.classList.contains('danger')).toBe(true)
  // Pause says whether this run is paused, which the list beside it is not: by its words, so it is no pressed toggle too.
  const pause = () => [...host.querySelectorAll<HTMLButtonElement>('[data-command="ssis.pauseOperations"]')].map(verb => [!!verb.closest('.ssis-monitor-detail'), verb.textContent, verb.getAttribute('aria-pressed')])
  expect(pause()).toEqual([[false, 'Pause', 'false'], [true, 'Pause', null]])
  await act(async () => operations.executionHandle(id)!.setUserPaused(true))
  await act(async () => operations.focusPreview(id, false))
  expect(pause()).toEqual([[false, 'Pause', 'false'], [true, 'Resume', null]])
  await act(async () => operations.executionHandle(id)!.setUserPaused(false))
  // The list's header has the verb too: the question is beside the one that was pressed.
  const verbsDrawn = [...host.querySelectorAll<HTMLElement>('[data-command="ssis.stopOperation"]')]
  expect(verbsDrawn).toHaveLength(2)
  for (const verb of verbsDrawn) {
    const box = new DOMRect(verb === stop ? 640 : 40, 20, 90, 26)
    verb.getBoundingClientRect = () => box
    verb.getClientRects = () => [box] as unknown as DOMRectList
  }
  await act(async () => stop.click())
  expect(operations.get(id)!.confirm).toMatchObject({ id: 105 })
  expect(document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Stop Operation"]')!.style.left).toBe('640px')
  await act(async () => operations.answerStop(id, false))
  // One open in its own tab keeps the same heading, and leads there.
  await act(async () => operations.preview(id, 103))
  await act(async () => { await operations.openSelectedTab(id) })
  await act(async () => documents.activate(id))
  await settle()
  expect(detail().querySelector('.document-title')!.textContent).toBe('Execution 103')
  expect(detail().textContent).toContain('This execution is open in its own tab.')
  expect(verbs()).toEqual(['Focus Run'])
  await act(async () => button(detail(), 'Close Preview').click())
  expect(operations.get(id)!.preview).toBeUndefined()
})

/** Draws Operations `width` px wide, and returns what makes it another. */
function monitorWidth(width: number, valueWidth = (_width: number) => 0): (to: number) => Promise<void> {
  const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')!
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('ssis-monitor') ? width : this.classList.contains('tile-value') ? valueWidth(width) : 0 } })
  const resized = new Set<() => void>(), observer = globalThis.ResizeObserver
  globalThis.ResizeObserver = class { constructor(private readonly run: () => void) { resized.add(run) } observe() {} unobserve() {} disconnect() { resized.delete(this.run) } } as unknown as typeof ResizeObserver
  cleanups.push(() => { Object.defineProperty(HTMLElement.prototype, 'clientWidth', own); globalThis.ResizeObserver = observer })
  return async to => { width = to; await act(async () => { for (const run of [...resized]) run() }) }
}

it('keeps measuring both the preview breakpoint and the count width when Operations changes windows', async () => {
  const { operations, host, mount } = setup()
  monitorWidth(1039, () => 173)
  await mount([operations.open('source', 'executions')])
  const child = document.implementation.createHTMLDocument('Operations')
  const observed = new Set<Element>()
  class PopoutObserver {
    private readonly elements = new Set<Element>()
    observe(node: Element) { this.elements.add(node); observed.add(node) }
    unobserve(node: Element) { this.elements.delete(node); observed.delete(node) }
    disconnect() { for (const node of this.elements) observed.delete(node) }
  }
  const popout = Object.create(window, { ResizeObserver: { value: PopoutObserver }, document: { value: child } })
  Object.defineProperty(child, 'defaultView', { configurable: true, value: popout })
  const monitor = host.querySelector('.ssis-monitor')!, figure = host.querySelector('.tile-value')!
  await act(async () => { child.body.appendChild(host); windows.adopted() })
  expect(observed.has(monitor)).toBe(true)
  expect(observed.has(figure)).toBe(true)
  await act(async () => { document.createDocumentFragment().appendChild(host); windows.adopted() })
  expect(observed.has(monitor)).toBe(false)
  expect(observed.has(figure)).toBe(false)
})

it('shortens large counts in a split while naming the exact count', async () => {
  const { operations, live, host, mount } = setup()
  // A wider monitor can have a narrower list when the preview takes its place beside it.
  const resize = monitorWidth(480, width => width < 600 ? 76 : width < 1040 ? 173 : width < 1200 ? 60 : width < 1360 ? 90 : 140)
  const id = operations.open('source', 'executions')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle
  await act(async () => {
    handle.set({ status: 'live' })
    handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'ssis.operations.list', costMs: 1, effectiveIntervalMs: 2000, metrics: [1, 2, 3, 1_000_001, 0] }] })
  })
  const succeeded = () => host.querySelector<HTMLButtonElement>('.ssis-tile[aria-label^="Succeeded:"]')!
  expect(succeeded().textContent).toContain('1M')
  expect(succeeded().getAttribute('aria-label')).toContain('1,000,001')
  expect(succeeded().title).toContain('1,000,001')
  await resize(1039)
  expect(succeeded().textContent).toContain('1,000,001')
  await resize(1040)
  expect(succeeded().textContent).toContain('1M')
  expect(succeeded().getAttribute('aria-label')).toContain('1,000,001')
  expect(succeeded().title).toContain('1,000,001')
  await resize(1200)
  expect(succeeded().textContent).toContain('1M')
  await resize(1400)
  expect(succeeded().textContent).toContain('1,000,001')
})

it('gives a narrow tab\'s rows the room: filters fold behind a button, and the way back to the list shows only with a preview', async () => {
  const { operations, connections, api, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1000)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'operations')
  await mount([id])
  const picker = () => host.querySelector<HTMLButtonElement>('.ssis-preview-picker'), popover = () => document.querySelector('.ssis-filters-popover')
  expect(host.querySelector<HTMLElement>('.ssis-monitor')!.dataset.compact).toBe('true')
  expect(picker()).toBeNull()
  expect(host.querySelector('.ssis-filters')).toBeNull()
  // The empty list's Choose window opens the filters at Window.
  const handle = live.handles.at(-1) as FakeLiveHandle
  handle.tables.set('ssis.operations.list:0', liveTable('ssis.operations.list', []))
  await act(async () => { handle.set({ status: 'live' }); handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [] }) })
  await act(async () => button(host, 'Choose window').click())
  expect(document.activeElement!.tagName).toBe('SELECT')
  expect(popover()!.contains(document.activeElement)).toBe(true)
  await act(async () => button(host, 'Filters').click())
  expect(popover()).toBeNull()
  // The button says how many filters are on, and what is typed in the popover applies when it closes.
  await act(async () => button(host, 'Filters').click())
  await act(async () => button(popover()!, 'Failed').click())
  const folder = popover()!.querySelector<HTMLInputElement>('.ssis-filter-field input')!
  await type(folder, 'Finance')
  await act(async () => button(host, 'Filters, 1 on').click())
  expect(popover()).toBeNull()
  expect(operations.get(id)!.filters).toMatchObject({ folder: 'Finance' })
  expect(button(host, 'Filters, 2 on')).toBeDefined()
  // Cleared from the keyboard, the filters stay open with the focus where it was, and there is nothing left to clear.
  await act(async () => button(host, 'Filters, 2 on').click())
  const clear = button(popover()!, 'Clear Filters')
  await act(async () => { clear.focus(); clear.click() })
  expect(button(host, 'Filters')).toBeDefined()
  expect(popover()).not.toBeNull()
  expect(clear.disabled).toBe(false)
  expect(clear.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(clear)
  // Tab from this last control goes back to the Filters button, with the popover closed.
  await act(async () => { clear.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })) })
  expect(popover()).toBeNull()
  expect(document.activeElement).toBe(button(host, 'Filters'))
  // Opening a preview hides the list, so the focus in it goes to the button that leads back; it is not lost when that goes.
  host.querySelector<HTMLElement>('.ssis-tile')!.focus()
  await act(async () => operations.preview(id, 103))
  await settle()
  expect(picker()!.textContent).toBe('Choose Another Execution')
  expect(document.activeElement).toBe(picker())
  const focused: string[] = [], scrolls: unknown[] = []
  const focus = operations.focus.bind(operations)
  operations.focus = (target, options) => { focused.push(target); if (!options?.preventScroll) scrolls.push(target); focus(target, options) }
  await resize(1400)
  expect(picker()).toBeNull()
  expect(focused).toEqual([id])
  expect(host.querySelector('.ssis-filters')).not.toBeNull()
  // Widened with the popover open, the tab shows the filters in place, with what was typed; narrow again, they are folded.
  await act(async () => operations.closePreview(id))
  await resize(700)
  await act(async () => button(host, 'Filters').click())
  const typed = popover()!.querySelector<HTMLInputElement>('.ssis-filter-field input')!
  typed.focus()
  await type(typed, 'Sales')
  await resize(1400)
  expect(popover()).toBeNull()
  expect(operations.get(id)!.filters).toMatchObject({ folder: 'Sales' })
  expect(focused).toEqual([id, id])
  // Made narrow, the tab folds away the field typed in: the name applies, and the focus is on the button that has it now.
  const inline = host.querySelector<HTMLInputElement>('.ssis-filter-field input')!
  inline.focus()
  await type(inline, 'Finance')
  await resize(700)
  expect(document.activeElement).toBe(button(host, 'Filters, 1 on'))
  expect(operations.get(id)!.filters).toMatchObject({ folder: 'Finance' })
  // Made wide, it has no such button: the focus on it goes to the list. One elsewhere is left there.
  await resize(1400)
  expect(focused).toEqual([id, id, id])
  const elsewhere = document.body.appendChild(document.createElement('button'))
  cleanups.push(() => elsewhere.remove())
  elsewhere.focus()
  for (const width of [700, 1400]) await resize(width)
  expect(document.activeElement).toBe(elsewhere)
  expect(focused).toEqual([id, id, id])
  await resize(700)
  // A count takes no focus when pressed: one in the popover, which the press closes, goes to the button.
  await act(async () => button(host, 'Filters, 1 on').click())
  popover()!.querySelector<HTMLInputElement>('.ssis-filter-field input')!.focus()
  const tile = host.querySelector<HTMLElement>('.ssis-tile')!
  await act(async () => { tile.dispatchEvent(new Event('pointerdown', { bubbles: true })); if (tile.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))) tile.focus() })
  expect(popover()).toBeNull()
  expect(document.activeElement).toBe(button(host, 'Filters, 1 on'))
  expect(button(host, 'Filters, 1 on')).toBeDefined()
  expect(popover()).toBeNull()
  // Cleared where the rows would be, which takes that button away, the focus goes to the rows.
  focused.length = 0
  await act(async () => button(host.querySelector('.ssis-operations-empty')!, 'Clear filters').click())
  expect(operations.get(id)!.filters.folder).toBeUndefined()
  expect(focused).toEqual([id])
  // None of these moves the page under what is read.
  expect(scrolls).toEqual([])
  // Without the server there is nothing to filter: the popover closes, and stays closed once it is back.
  await act(async () => button(host, 'Filters').click())
  const unfinished = popover()!.querySelector<HTMLInputElement>('.ssis-filter-field input')!
  unfinished.focus()
  await type(unfinished, 'Fina')
  await act(async () => connections.replace('source', { ...connectionInfo('source'), lost: true } as never, connectionOptions))
  expect(operations.connected(id)).toBe(false)
  expect(popover()).toBeNull()
  // A name still being typed was not left by the user: it filters nothing, then or by a count pressed while it is out of sight.
  expect(operations.get(id)!.filters.folder).toBeUndefined()
  await act(async () => connections.replace('source', connectionInfo('source', 2), connectionOptions))
  expect(operations.connected(id)).toBe(true)
  expect(popover()).toBeNull()
  expect(button(host, 'Filters')).toBeDefined()
  await act(async () => host.querySelector<HTMLButtonElement>('.ssis-tile')!.click())
  expect(operations.get(id)!.filters.statuses).toBeDefined()
  expect(operations.get(id)!.filters.folder).toBeUndefined()
  // It waits in its field, and applies as any other once that is left.
  await act(async () => button(host, 'Filters, 1 on').click())
  expect(popover()!.querySelector<HTMLInputElement>('.ssis-filter-field input')!.value).toBe('Fina')
  await act(async () => button(host, 'Filters, 1 on').click())
  expect(operations.get(id)!.filters.folder).toBe('Fina')
  expect(handle.args.at(-1)).toMatchObject({ folder: 'Fina' })
})

it('shows a stop on its way once: in the list\'s header, or in a narrow tab in the header of the preview in its place', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1400)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 2)) as never)
  api.executeSsis.mockImplementation((() => new Promise(() => {})) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  await act(async () => operations.preview(id, 105))
  await settle()
  await act(async () => button(host.querySelector('.ssis-monitor-detail')!, 'Stop Operation').click())
  await act(async () => button(document.querySelector('[role="alertdialog"]')!, 'Stop Operation').click())
  await settle()
  const chips = () => [...host.querySelectorAll<HTMLButtonElement>('.ssis-state-chip')].filter(chip => chip.textContent === 'Stopping operation 105…')
  expect(chips().map(chip => !!chip.closest('.ssis-monitor-list'))).toEqual([true])
  await resize(700)
  expect(host.querySelector('.ssis-monitor-list')!.hasAttribute('inert')).toBe(true)
  const shown = chips().filter(chip => !chip.closest('[inert]'))
  expect(shown).toHaveLength(1)
  await act(async () => shown[0]!.click())
  expect(button(document, 'Cancel Stopping Operation 105')).toBeDefined()
})

it('keeps the list visible in a narrow group when the previewed run is open in its own tab, keeps Focus Run wide, and still keeps the list when that tab closes', async () => {
  const { operations, documents, connections, connect, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1400)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  const monitor = () => host.querySelector<HTMLElement>('.ssis-monitor')!
  const list = () => host.querySelector<HTMLElement>('.ssis-monitor-list')!
  const detail = () => host.querySelector<HTMLElement>('.ssis-monitor-detail')
  const picker = () => host.querySelector<HTMLButtonElement>('.ssis-preview-picker')
  // The stylesheet hides the list in compact mode only while data-preview="true" and data-picker="false".
  expect(stylesheetRules().some(rule =>
    rule.selector.includes('.ssis-monitor[data-compact="true"][data-preview="true"][data-picker="false"] .ssis-monitor-list')
    && rule.declarations.some(({ property, value }) => property === 'display' && value === 'none')
  )).toBe(true)

  await act(async () => operations.preview(id, 103))
  await settle()
  await act(async () => operations.focusPreview(id, true))
  const fixed = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await settle()

  // Wide group (>= 1040 px) keeps the Focus Run placeholder beside the list.
  expect([monitor().dataset.compact, monitor().dataset.preview]).toEqual(['false', 'true'])
  expect(list().hasAttribute('inert')).toBe(false)
  expect(picker()).toBeNull()
  expect(detail()!.textContent).toContain('This execution is open in its own tab.')
  expect(button(detail()!, 'Focus Run')).toBeDefined()

  // Narrowing a wide group while focus is on Focus Run drops the placeholder, keeps the list visible and moves focus back to it after DOM commit.
  const focused: unknown[] = [], atFocus: unknown[] = []
  const focus = operations.focus.bind(operations)
  operations.focus = (...args) => {
    focused.push(args)
    atFocus.push([monitor().dataset.compact, monitor().dataset.preview, list().hasAttribute('inert'), picker()])
    focus(...args)
  }
  await act(async () => { button(detail()!, 'Focus Run').focus() })
  for (const width of [820, 580]) {
    await resize(width)
    expect([monitor().dataset.compact, monitor().dataset.preview]).toEqual(['true', 'false'])
    expect(list().hasAttribute('inert')).toBe(false)
    expect(picker()).toBeNull()
    expect(detail()).toBeNull()
    expect(host.textContent).not.toContain('This execution is open in its own tab.')
    expect(operations.actionPlace(id)?.kind).toBe('list')
  }
  expect(focused).toEqual([[id, { preventScroll: true }]])
  expect(atFocus).toEqual([['true', 'false', false, null]])

  // Previewing another run that has no tab of its own still uses compact preview + picker toggle.
  await act(async () => operations.preview(id, 102))
  await settle()
  expect([monitor().dataset.compact, monitor().dataset.preview, monitor().dataset.picker]).toEqual(['true', 'true', 'false'])
  expect(list().hasAttribute('inert')).toBe(true)
  expect(picker()!.textContent).toBe('Choose Another Execution')
  expect(detail()!.querySelector('.document-title')!.textContent).toBe('Execution 102')
  expect(operations.actionPlace(id)).toMatchObject({ kind: 'execution', executionId: 102 })
  // Widening while PreviewPicker has focus restores focus only after compact/inert/picker updates have committed.
  focused.length = atFocus.length = 0
  await act(async () => { picker()!.focus() })
  await resize(1400)
  expect(focused).toEqual([[id, { preventScroll: true }]])
  expect(atFocus).toEqual([['false', 'true', false, null]])
  await resize(580)
  await act(async () => picker()!.click())
  expect([monitor().dataset.picker, list().hasAttribute('inert'), picker()!.textContent]).toEqual(['true', false, 'Return to Execution #102'])

  // Choosing the already-owned run again in a narrow group while focus is inside the unowned preview keeps the list visible and returns focus after DOM commit.
  await act(async () => picker()!.click())
  expect(monitor().dataset.picker).toBe('false')
  focused.length = atFocus.length = 0
  await act(async () => { button(detail()!, 'Refresh').focus() })
  await act(async () => operations.preview(id, 103))
  await settle()
  expect([monitor().dataset.compact, monitor().dataset.preview]).toEqual(['true', 'false'])
  expect(list().hasAttribute('inert')).toBe(false)
  expect(picker()).toBeNull()
  expect(detail()).toBeNull()
  expect(focused).toEqual([[id, { preventScroll: true }]])
  expect(atFocus).toEqual([['true', 'false', false, null]])

  // Losing or removing the connection while narrow with an open standalone tab keeps shadowing run 103 so the list stays visible.
  await act(async () => connections.replace('source', { ...connectionInfo('source'), lost: true } as never, connectionOptions))
  await settle()
  expect(operations.shadowed(id)).toBe(true)
  expect([monitor().dataset.compact, monitor().dataset.preview, list().hasAttribute('inert'), detail()]).toEqual(['true', 'false', false, null])
  const readsBeforeReconnect = api.executionSsis.mock.calls.length
  await act(async () => connections.replace('source', connectionInfo('source', 2), connectionOptions))
  await settle()
  expect(operations.shadowed(id)).toBe(true)
  expect([monitor().dataset.preview, list().hasAttribute('inert'), detail()]).toEqual(['false', false, null])
  // Only the standalone tab re-reads run 103; the shadowed Operations preview must not issue a redundant read.
  expect(api.executionSsis.mock.calls.length - readsBeforeReconnect).toBe(1)

  // Closing the standalone tab while still narrow keeps the list and the focus in it, and the picker offers run 103.
  const listStays = () => {
    expect([monitor().dataset.compact, monitor().dataset.preview, monitor().dataset.picker, list().hasAttribute('inert')]).toEqual(['true', 'true', 'true', false])
    expect(picker()!.textContent).toBe('Return to Execution #103')
    expect(operations.actionPlace(id)?.kind).toBe('list')
  }
  const inList = list().querySelector<HTMLElement>('button:not(:disabled)')!
  await act(async () => inList.focus())
  expect(document.activeElement).toBe(inList)
  await act(async () => { await documents.close(fixed) })
  await settle()
  listStays()
  expect(document.activeElement).toBe(inList)
  await act(async () => picker()!.click())
  expect([monitor().dataset.picker, list().hasAttribute('inert'), picker()!.textContent]).toEqual(['false', true, 'Choose Another Execution'])
  expect(detail()!.querySelector('.document-title')!.textContent).toBe('Execution 103')
  expect(detail()!.textContent).not.toContain('This execution is open in its own tab.')

  // Opening a standalone tab while PreviewPicker has focus must not steal focus back to Operations when PreviewPicker unmounts.
  focused.length = 0
  picker()!.focus()
  expect(document.activeElement).toBe(picker())
  const fromPicker = await act(async () => operations.openRunTab('source', 103))
  await settle()
  expect(documents.active?.id).toBe(fromPicker)
  expect(picker()).toBeNull()
  expect(focused).toEqual([])
  await act(async () => { await documents.close(fromPicker) })
  await act(async () => documents.activate(id))
  await settle()
  listStays()

  // The list chosen through the picker stays too, while the run has its own tab and after it.
  const fromPicked = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await settle()
  expect([monitor().dataset.preview, list().hasAttribute('inert'), detail()]).toEqual(['false', false, null])
  await act(async () => { await documents.close(fromPicked) })
  await settle()
  listStays()
  expect(detail()!.querySelector('.document-title')!.textContent).toBe('Execution 103')

  // Reopening the standalone tab and closing it as the group widens back restores the wide side-by-side preview.
  const reopened = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await settle()
  expect([monitor().dataset.preview, list().hasAttribute('inert'), detail()]).toEqual(['false', false, null])
  await act(async () => { await documents.close(reopened) })
  await resize(1400)
  await settle()
  expect([monitor().dataset.compact, monitor().dataset.preview]).toEqual(['false', 'true'])
  expect(list().hasAttribute('inert')).toBe(false)
  expect(picker()).toBeNull()
  expect(detail()!.querySelector('.document-title')!.textContent).toBe('Execution 103')
  expect(detail()!.textContent).not.toContain('This execution is open in its own tab.')

  // Closing the standalone tab in a wide group while Focus Run has the focus: the run's page takes its place, and the focus goes to the list.
  const wide = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await settle()
  await act(async () => { button(detail()!, 'Focus Run').focus() })
  focused.length = 0
  await act(async () => { await documents.close(wide) })
  await settle()
  expect(detail()!.textContent).not.toContain('This execution is open in its own tab.')
  expect(focused).toEqual([[id, { preventScroll: true }]])

  // Explicit disconnect (connections.remove) also keeps the narrow list visible while the standalone tab stays open, without cross-server shadowing.
  await resize(700)
  await act(async () => { connect(connectionInfo('other')) })
  const otherRun = await act(async () => operations.openRunTab('other', 103))
  const kept = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await settle()
  await act(async () => { connections.remove('source'); connections.remove('other') })
  await settle()
  expect(operations.shadowed(id)).toBe(true)
  expect([monitor().dataset.preview, list().hasAttribute('inert'), detail()]).toEqual(['false', false, null])
  await act(async () => { await documents.close(kept) })
  await settle()
  expect(operations.shadowed(id)).toBe(false)
  await act(async () => { await documents.close(otherRun) })
})

it('keeps the part of a wide group worked in, with its focus, when the group turns narrow after the run\'s own tab closed', async () => {
  const { operations, documents, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1400)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  await act(async () => operations.preview(id, 103))
  await settle()
  const monitor = () => host.querySelector<HTMLElement>('.ssis-monitor')!
  /** Open Beside makes the group narrow, and closing that tab makes it wide again. */
  const besideAndBack = async () => {
    const fixed = await act(async () => operations.openRunTab('source', 103))
    await act(async () => documents.activate(id))
    await resize(580)
    await act(async () => { await documents.close(fixed) })
    await resize(1400)
    await settle()
    expect([monitor().dataset.compact, monitor().dataset.preview]).toEqual(['false', 'true'])
  }
  await besideAndBack()
  const refresh = button(host.querySelector('.ssis-monitor-detail')!, 'Refresh')
  await act(async () => refresh.focus())
  await resize(580)
  expect([monitor().dataset.compact, monitor().dataset.preview, monitor().dataset.picker]).toEqual(['true', 'true', 'false'])
  expect(document.activeElement).toBe(refresh)
  expect(operations.actionPlace(id)).toMatchObject({ kind: 'execution', executionId: 103 })
  // The list worked in stays instead, with its focus.
  await resize(1400)
  await besideAndBack()
  const inList = host.querySelector<HTMLElement>('.ssis-monitor-list button:not(:disabled)')!
  await act(async () => inList.focus())
  await resize(580)
  expect([monitor().dataset.picker, host.querySelector('.ssis-monitor-list')!.hasAttribute('inert')]).toEqual(['true', false])
  expect(document.activeElement).toBe(inList)
  expect(operations.actionPlace(id)?.kind).toBe('list')
})

it('keeps the list when Open Beside, chosen in it for another run than the one previewed, makes the group narrow', async () => {
  const { operations, documents, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1400)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  await act(async () => operations.preview(id, 105))
  await settle()
  // A right-click chooses the row of 103 and leaves the preview of 105.
  const table = { mode: 'snapshot', descriptor: { rowsAvailable: 2, truncated: true }, handle: { getWindow: async () => ({ count: 1, text: ['103', 'Create and start execution', 'Succeeded', 'Finance', 'Loads', 'Daily.dtsx', ''] }) } }
  const grid = new SnapshotStore<LiveGridSnapshot>({ newRows: 0, following: true, lost: false, table, activeKey: '103', selection: { active: { row: 1 } } } as unknown as LiveGridSnapshot)
  await act(async () => operations.attachGrid(id, grid as unknown as LiveGrid))
  await act(async () => operations.choosePreview(id, 'context'))
  await settle()
  expect([operations.actionPlace(id)?.kind, operations.get(id)!.selected?.id, operations.get(id)!.preview?.executionId]).toEqual(['list', 103, 105])
  await act(async () => { await operations.openSelectedTab(id, true) })
  expect(operations.get(documents.active!.id)?.fixedExecutionId).toBe(103)
  await resize(580)
  await settle()
  const monitor = host.querySelector<HTMLElement>('.ssis-monitor')!, list = host.querySelector('.ssis-monitor-list')!
  expect([monitor.dataset.compact, monitor.dataset.picker, list.hasAttribute('inert')]).toEqual(['true', 'true', false])
  expect(operations.actionPlace(id)?.kind).toBe('list')
  expect(button(list, 'Return to Execution #105')).toBeDefined()
  await act(async () => button(list, 'Return to Execution #105').click())
  expect([monitor.dataset.picker, list.hasAttribute('inert')]).toEqual(['false', true])
})

it('moves no row of a narrow list as the way back to the preview comes and goes, and keeps the list while the tab is not drawn', async () => {
  const { operations, documents, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  monitorWidth(580)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  const monitor = () => host.querySelector<HTMLElement>('.ssis-monitor')!, picker = () => host.querySelector<HTMLButtonElement>('.ssis-preview-picker')
  /** What the list shows beside its Filters button, once it is sure that the list shows with nothing above it but its own parts. */
  const wayBack = () => {
    const list = host.querySelector('.ssis-monitor-list')!, page = list.querySelector('.ssis-operations')!
    expect([list.hasAttribute('inert'), monitor().children.length, monitor().firstElementChild!.className]).toEqual([false, 1, 'ssis-monitor-body'])
    expect([...page.children].map(part => part.className)).toEqual(['ssis-tiles', 'ssis-filter-fold', 'ssis-operations-grid'])
    expect([null, page.children[1]]).toContain(picker()?.parentElement ?? null)
    return picker()?.textContent
  }
  expect(wayBack()).toBeUndefined()
  await act(async () => operations.preview(id, 102))
  await settle()
  expect(monitor().firstElementChild).toBe(picker())
  // Each way leads the focus on, though its button goes with what it stood by.
  const focused = vi.spyOn(operations, 'focus')
  await act(async () => { picker()!.focus(); picker()!.click() })
  expect(wayBack()).toBe('Return to Execution #102')
  // The row may be too narrow for either text: the tooltips have them whole.
  expect([host.querySelector<HTMLElement>('.ssis-filter-window')!.title, picker()!.title]).toEqual(['Last 24 hours', 'Return to Execution #102'])
  await act(async () => { picker()!.focus(); picker()!.click() })
  expect(picker()!.textContent).toBe('Choose Another Execution')
  expect(focused.mock.calls).toEqual([[id, { preventScroll: true }], [id, { preventScroll: true }]])
  await act(async () => picker()!.click())
  // A run with its own tab is chosen, and that tab closes: the button in the filter row goes and comes.
  const fixed = await act(async () => operations.openRunTab('source', 103))
  await act(async () => documents.activate(id))
  await act(async () => operations.preview(id, 103))
  await settle()
  expect(wayBack()).toBeUndefined()
  // Another tab of the group covers Operations, which is then not drawn, while the run's own closes.
  await mount([])
  await act(async () => { await documents.close(fixed) })
  await mount([id])
  await settle()
  expect(wayBack()).toBe('Return to Execution #103')
  // Another run starts over from its preview.
  await act(async () => operations.preview(id, 102))
  await settle()
  expect(picker()!.textContent).toBe('Choose Another Execution')
  // The way back stays, with its focus, while the list has stopped, without its filters, and when the list comes back.
  await act(async () => picker()!.click())
  const back = picker()!
  back.focus()
  focused.mockClear()
  const handle = operations.handle(id) as unknown as FakeLiveHandle
  await act(async () => handle.set({ status: 'ended', ended: { ended: 'failed', code: 'PERMISSION_DENIED', message: 'No access.', ticks: 0, elapsedMs: 1 } } as never))
  expect([picker()!.textContent, picker() === back, document.activeElement === back, host.querySelector('.ssis-filter-window')]).toEqual(['Return to Execution #102', true, true, null])
  await act(async () => handle.set({ status: 'live', ended: undefined } as never))
  expect([wayBack(), picker() === back, document.activeElement === back]).toEqual(['Return to Execution #102', true, true])
  expect(focused).not.toHaveBeenCalled()
  await act(async () => picker()!.click())
  expect(monitor().dataset.picker).toBe('false')
})

it('brings the previewed run back over a narrow list for a click or Space on its row, not for a drag across its cells or a key along it', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  monitorWidth(580)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.open('source', 'executions')
  await mount([id])
  await act(async () => operations.preview(id, 102))
  await settle()
  const table = { mode: 'snapshot', descriptor: { rowsAvailable: 2, truncated: true }, handle: { getWindow: async () => ({ count: 1, text: ['102', 'Create and start execution', 'Succeeded', 'Finance', 'Loads', 'Daily.dtsx', ''] }) } }
  const grid = new SnapshotStore<LiveGridSnapshot>({ newRows: 0, following: true, lost: false, table, activeKey: '102', selection: { active: { row: 0 } } } as unknown as LiveGridSnapshot)
  await act(async () => operations.attachGrid(id, grid as unknown as LiveGrid))
  const root = document.createElement('div')
  root.setAttribute('role', 'grid')
  root.append(document.createElement('div'))
  host.querySelector('.ssis-operations-grid')!.append(root)
  registerGridTarget(root, () => ({ row: 0 }))
  Object.assign(document, { elementsFromPoint: () => [root.firstElementChild] })
  cleanups.push(() => { delete (document as { elementsFromPoint?: unknown }).elementsFromPoint })
  const pointer = (type: string, clientX: number, init: PointerEventInit = {}) => root.firstElementChild!.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY: 50, ...init }))
  const press = (xs: readonly number[], init?: PointerEventInit) => () => {
    pointer('pointerdown', xs[0]!, init)
    for (const x of xs.slice(1)) pointer('pointermove', x, init)
    // The press is held longer than a click's preview takes to come.
    vi.advanceTimersByTime(200)
    pointer('click', xs.at(-1)!, init)
  }
  const key = (name: string, init: KeyboardEventInit = {}) => () => { root.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })) }
  vi.useFakeTimers()
  try {
    for (const [name, gesture, returns] of [
      ['End', key('End'), false], ['Home', key('Home'), false], ['PageDown', key('PageDown'), false], ['ArrowDown', key('ArrowDown'), false], ['Shift+Space', key(' ', { shiftKey: true }), false],
      ['drag', press([50, 120]), false], ['drag there and back', press([50, 120, 50]), false], ['Shift+click', press([50], { shiftKey: true }), false],
      ['Space', key(' '), true], ['click', press([50]), true], ['click by an unsteady hand', press([50, 52]), true]
    ] as const) {
      await act(async () => operations.showList(id, true))
      await act(async () => { gesture(); await vi.advanceTimersByTimeAsync(400) })
      expect([name, host.querySelector<HTMLElement>('.ssis-monitor')!.dataset.picker]).toEqual([name, String(!returns)])
      expect(operations.get(id)!.preview?.executionId).toBe(102)
    }
  } finally { vi.useRealTimers() }
})

it('re-reads and renders the preview cleanly after a sequential target reconnect and closing the standalone run tab', async () => {
  const { operations, documents, connections, live, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const resize = monitorWidth(1400)
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, executionId === 105 ? 2 : 7)) as never)
  const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const conn1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const conn2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const accept = (handleId: string, generation: number) => {
    const attempt = connections.beginConnect(connectionOptions, generation, targetId)!
    expect(connections.accept(
      connectionInfo(handleId, generation),
      connectionOptions,
      targetId,
      { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } },
      attempt
    ).status).toBe('accepted')
  }
  await act(async () => { accept(conn1, 1) })
  const ops = operations.open(conn1, 'executions')
  await mount([ops])
  await act(async () => operations.preview(ops, 103))
  await settle()
  const fixed = await act(async () => operations.openRunTab(conn1, 103))
  await act(async () => documents.activate(ops))
  await resize(700)
  await settle()

  // Detach both documents on disconnect, then reattach sequentially (Operations first, standalone tab second), as TargetService.attachTarget does.
  await act(async () => {
    connections.remove(conn1)
    documents.update(ops, { connectionId: undefined })
    documents.update(fixed, { connectionId: undefined })
  })
  await settle()
  await act(async () => { accept(conn2, 2) })
  await act(async () => { documents.update(ops, { connectionId: conn2 }) })
  await act(async () => { documents.update(fixed, { connectionId: conn2 }) })
  await settle()
  expect(operations.shadowed(ops)).toBe(true)

  // Closing the standalone tab must re-read and render execution 103 (not stall on a model-less aborted stub).
  await act(async () => { await documents.close(fixed) })
  await resize(1400)
  await settle()
  const detail = host.querySelector<HTMLElement>('.ssis-monitor-detail')!
  expect(detail.querySelector('.document-title')!.textContent).toBe('Execution 103')
  expect(detail.querySelector('.ssis-run')).not.toBeNull()
  expect(detail.textContent).toContain('Daily.dtsx')

  // For a running execution whose Operations preview briefly reattaches before its standalone tab, becoming shadowed clears failedStreamKey and confirm so live updates resume after the tab closes.
  const conn3 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  await act(async () => operations.preview(ops, 105))
  await settle()
  const runningFixed = await act(async () => operations.openRunTab(conn2, 105))
  await act(async () => documents.activate(ops))
  await settle()
  await act(async () => {
    connections.remove(conn2)
    documents.update(ops, { connectionId: undefined })
    documents.update(runningFixed, { connectionId: undefined })
  })
  await settle()
  await act(async () => { accept(conn3, 3) })
  await act(async () => { documents.update(ops, { connectionId: conn3 }) })
  await settle()
  const execHandle = live.handles.filter(handle => handle.source === 'ssis.execution').at(-1) as FakeLiveHandle
  expect(execHandle).toBeDefined()
  await act(async () => { execHandle.set({ status: 'ended', ended: { ended: 'disconnected' } } as never) })
  await settle()
  await act(async () => { operations.focusPreview(ops, true); await operations.requestStop(ops) })
  expect(operations.get(ops)!.failedStreamKey).toBe(operations.get(ops)!.preview!.key)
  expect(operations.get(ops)!.confirm).toMatchObject({ id: 105 })
  await act(async () => { documents.update(runningFixed, { connectionId: conn3 }) })
  await settle()
  expect(operations.shadowed(ops)).toBe(true)
  expect(operations.get(ops)!.failedStreamKey).toBeUndefined()
  expect(operations.get(ops)!.liveExecution).toBeUndefined()
  expect(operations.get(ops)!.confirm).toBeUndefined()
  await act(async () => { await documents.close(runningFixed) })
  await settle()
  expect(operations.executionHandle(ops)).toBeDefined()

  // Opening a standalone tab directly from a preview whose live stream ended also shadows it, which clears failedStreamKey, so closing the tab resumes live updates.
  const resumedHandle = live.handles.filter(handle => handle.source === 'ssis.execution').at(-1) as FakeLiveHandle
  await act(async () => { resumedHandle.set({ status: 'ended', ended: { ended: 'disconnected' } } as never) })
  await settle()
  expect(operations.get(ops)!.failedStreamKey).toBe(operations.get(ops)!.preview!.key)
  const directFixed = await act(async () => operations.openRunTab(conn3, 105))
  expect(operations.get(ops)!.failedStreamKey).toBeUndefined()
  await act(async () => { await documents.close(directFixed) })
  await settle()
  expect(operations.executionHandle(ops)).toBeDefined()

  // A list-scoped Stop confirmation survives following() pass 2 clearing liveExecution/failedStreamKey on a newly shadowed preview.
  const conn4 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const listFixed = await act(async () => operations.openRunTab(conn3, 105))
  await act(async () => documents.activate(ops))
  await settle()
  await act(async () => {
    connections.remove(conn3)
    documents.update(ops, { connectionId: undefined })
    documents.update(listFixed, { connectionId: undefined })
  })
  await settle()
  await act(async () => { accept(conn4, 4) })
  await act(async () => { documents.update(ops, { connectionId: conn4 }) })
  await settle()
  const listColumns = liveProbes['ssis.operations.list'].tables![0]!.columns.map(column => column.id)
  const listRow = listColumns.map(column => ({ operationId: '205', type: 'Create and start execution', status: 'Running', folder: 'Finance', project: 'Loads', package: 'Other.dtsx' } as Record<string, string>)[column] ?? '')
  const fakeGrid = new class extends SnapshotStore<LiveGridSnapshot> { show(next: unknown) { this.publish(next as LiveGridSnapshot) } }({ newRows: 0, following: true, lost: false })
  operations.attachGrid(ops, fakeGrid as unknown as LiveGrid)
  await act(async () => fakeGrid.show({ activeKey: '205', selection: { active: { row: 0 } }, table: { mode: 'snapshot', handle: { getWindow: async () => ({ count: 1, text: listRow }) } } }))
  operations.choosePreview(ops, 'context')
  await act(() => vi.waitFor(() => expect(operations.get(ops)!.selected).toMatchObject({ id: 205, status: 2 })))
  await act(async () => { operations.focusPreview(ops, false); await operations.requestStop(ops) })
  const listConfirm = operations.get(ops)!.confirm
  expect(listConfirm).toMatchObject({ id: 205, placeKey: operations.place(ops)!.key })
  const stream4 = live.handles.filter(handle => handle.source === 'ssis.execution').at(-1) as FakeLiveHandle
  await act(async () => { stream4.set({ status: 'ended', ended: { ended: 'disconnected' } } as never) })
  await settle()
  expect(operations.get(ops)!.failedStreamKey).toBe(operations.get(ops)!.preview!.key)
  await act(async () => { documents.update(listFixed, { connectionId: conn4 }) })
  await settle()
  expect(operations.shadowed(ops)).toBe(true)
  expect(operations.get(ops)!.failedStreamKey).toBeUndefined()
  expect(operations.get(ops)!.confirm).toBe(listConfirm)

  // A Stop confirmation on the preview goes as it becomes shadowed, also before its stream has sent anything.
  const conn5 = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  await act(async () => {
    connections.remove(conn4)
    documents.update(ops, { connectionId: undefined })
    documents.update(listFixed, { connectionId: undefined })
  })
  await settle()
  await act(async () => { accept(conn5, 5) })
  await act(async () => { documents.update(ops, { connectionId: conn5 }) })
  await settle()
  await act(async () => { operations.focusPreview(ops, true); await operations.requestStop(ops) })
  expect(operations.get(ops)!.confirm).toMatchObject({ id: 105, placeKey: operations.get(ops)!.preview!.key })
  expect([operations.get(ops)!.liveExecution, operations.get(ops)!.failedStreamKey]).toEqual([undefined, undefined])
  await act(async () => { documents.update(listFixed, { connectionId: conn5 }) })
  await settle()
  expect(operations.shadowed(ops)).toBe(true)
  expect(operations.get(ops)!.confirm).toBeUndefined()
})

it('says as of when its counts are once the server is disconnected, and turns the filters off where they are', async () => {
  const { operations, connections, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const id = operations.open('source', 'operations')
  await mount([id])
  const handle = live.handles.at(-1) as FakeLiveHandle, probe = 'ssis.operations.list' as const
  const lastSampleAt = new Date(2026, 11, 23, 9, 41, 7).getTime()
  handle.tables.set('ssis.operations.list:0', liveTable(probe, []))
  await act(async () => handle.set({ status: 'live', probes: { [probe]: { state: 'ok', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt, series: [] } } } as never))
  expect(host.querySelector('.ssis-operations-grid')!.textContent).toContain('No operations in the last 24 hours')
  const contexts = () => [...host.querySelectorAll('.ssis-tile')].map(tile => tile.textContent!.split('—').at(-1))
  const controls = () => [...host.querySelectorAll<HTMLButtonElement>('.ssis-tile, .ssis-filters button, .ssis-filters input, .ssis-filters select')]
  expect(contexts()).toEqual(['Now', 'Now', 'Last 24 hours', 'Last 24 hours', 'Last 24 hours'])
  const shown = controls(), folder = host.querySelector<HTMLInputElement>('.ssis-filters input')!
  folder.focus()
  await type(folder, 'Fina')
  const focused: unknown[] = []
  const focus = operations.focus.bind(operations)
  operations.focus = (...to) => { focused.push(to); focus(...to) }
  // Counts already out of date said so beside the live pill, which goes with the server, and so do those words.
  await act(async () => handle.set({ status: 'live', probes: { [probe]: { state: 'stale', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt, series: [] } } } as never))
  expect(host.querySelector('.document-header')!.textContent).toContain('Stale since 09:41:07')
  await act(async () => connections.remove('source'))
  expect(host.querySelector('.document-header')!.textContent).not.toContain('Stale')
  expect(contexts()).toEqual(['As of 09:41', 'As of 09:41', '24 h to 09:41', '24 h to 09:41', '24 h to 09:41'])
  expect(host.querySelector('.document-header .status-pill')!.textContent).toBe('Disconnected')
  expect(host.querySelector<HTMLElement>('.document-header .status-pill')!.dataset.tone).toBe('warning')
  expect(host.querySelector('.ssis-operations-grid')!.textContent).toContain('is not connected. Connect to it again to refresh these operations.')
  expect(host.querySelector('.ssis-operations-grid')!.textContent).not.toContain('This live view stopped')
  // Nor does it say what the last hours held, which it no longer knows.
  expect(host.querySelector('.ssis-operations-grid')!.textContent).not.toContain('No operations')
  // The same controls, off; the focus on one goes to the list.
  expect(controls()).toEqual(shown)
  expect(controls().filter(control => !control.disabled)).toEqual([])
  expect(focused).toEqual([[id, { preventScroll: true }]])
  // The name being typed there stays, but filters nothing: only leaving the field does that.
  await act(async () => folder.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  expect(folder.value).toBe('Fina')
  expect(operations.get(id)!.filters.folder).toBeUndefined()
  // A count says which read it is from.
  expect(host.querySelector<HTMLElement>('.ssis-tile')!.title).toBe(`Read at 09:41:07, before ${operations.get(id)!.label} was disconnected`)
})

it('moves no chip when a task narrows the messages, and names a warning in its own colour', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const answer = run(103, 4)
  Object.assign(answer.value.model, {
    counts: [{ type: 110, count: 1 }, { type: 120, count: 1 }],
    messages: [{ id: 2, time: '2026-05-01T10:00:02Z', type: 110, message: 'Slow', source: 'Load facts' }, { id: 1, time: '2026-05-01T10:00:01Z', type: 120, message: 'Broken', source: 'Load facts' }]
  })
  api.executionSsis.mockImplementation((async () => answer) as never)
  const id = operations.openExecution('source', 103)
  await mount([id])
  await settle()
  const group = host.querySelector('.ssis-run-messages-bar .chip-group')!, before = group.innerHTML
  // The callout keeps the first error, so nothing under it moves either.
  const callout = host.querySelector('.ssis-callout')!, said = callout.textContent
  expect(said).toContain('Broken')
  await act(async () => operations.setRunFilters(id, { source: 'Load facts' }))
  await settle()
  expect(group.innerHTML).toBe(before)
  expect(callout.textContent).toBe(said)
  const tag = button(host, 'Task: Load facts')
  expect(group.nextElementSibling).toBe(tag)
  expect(tag.hasAttribute('aria-pressed')).toBe(false)
  expect([...tag.querySelectorAll('.codicon')].map(icon => (icon as HTMLElement).dataset.icon)).toEqual(['close'])
  // Taken off with the focus on it, the focus stays beside it.
  tag.focus()
  await act(async () => tag.click())
  await settle()
  expect(button(host, 'Task: Load facts')).toBeUndefined()
  expect(document.activeElement!.textContent).toMatch(/^Messages/)
  const select = (row: number) => act(async () => grids.filter(({ label }) => label === 'Messages').at(-1)!
    .onSelection({ entry: 'document', active: { row, column: 1 }, anchor: { row, column: 1 }, blocks: [{ anchor: { row, column: 1 }, focus: { row, column: 1 } }] } as never))
  const head = () => host.querySelector<HTMLElement>('.ssis-message-head')!.dataset.tone
  await select(1)
  expect(head()).toBe('error')
  await select(0)
  expect(head()).toBe('warning')
  const icon = (selector: string) => stylesheetRules().find(rule => rule.selector === selector)!.declarations.find(({ property }) => property === 'color')!.value
  expect(icon('.ssis-message-head[data-tone="warning"] > .codicon')).toBe('var(--varia-warningForeground)')
})

it('leaves the messages room beside a long source name, in the page\'s grid as in a live run\'s', async () => {
  const { operations, api, live, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  const id = operations.openExecution('source', 103)
  await mount([id])
  await settle()
  const messages = grids.filter(({ label }) => label === 'Messages').at(-1)!
  expect(messages.startMost!.map((most, index) => most === undefined ? undefined : [messages.descriptor.columns[index]!.name, most]).filter(Boolean)).toEqual([['Source', messagesMost.Source]])
  expect((await liveMessages({ operations, api, live, mount })).filter(([, , most]) => most)).toEqual([['Source', undefined, messagesMost.Source]])
  // As much as its own page needs, and in the narrow preview at a usual window's width what still leaves words of the message in view.
  const before = 224 + 98, narrow = 520 - before
  expect(startMostWidth(messagesMost.Source, 900 - before)).toBe(200)
  expect(narrow - startMostWidth(messagesMost.Source, narrow)!).toBeGreaterThanOrEqual(100)
})

it('keeps the title of Operations whole, and lets a long package name end in an ellipsis before the buttons', async () => {
  const { operations, api, host, mount } = setup()
  const name = `${'ReconcileCarrierInvoices'.repeat(4)}.dtsx`
  api.packageRunsSsis.mockImplementation((async () => ({ ok: true, value: { elapsedMs: 1, model: { folder: 'Finance', project: 'Loads', package: name, runs: run(105).value.model.runs, truncated: false, now: '2026-05-01T10:00:05Z' } } })) as never)
  const id = operations.openPackage('source', 'Finance', 'Loads', name)
  await mount([id])
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe(name)
  expect(titleFlex(host)).toBe('0 1 auto')
  await act(async () => operations.go(id, { kind: 'list' }))
  await settle()
  expect(host.querySelector('.document-title')!.textContent).toBe('Operations')
  expect(titleFlex(host)).toBe('none')
})

it('makes room in a package\'s runs for a status and a caller a refresh brings, and leads to a run with its path', async () => {
  const { operations, ssisPlaces, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const answer = (over: object) => ({ ok: true, value: { elapsedMs: 1, model: { folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', runs: run(105).value.model.runs.map(item => ({ ...item, ...over })), truncated: false, now: '2026-05-01T10:00:05Z' } } })
  api.packageRunsSsis.mockImplementation((async () => answer({})) as never)
  const id = operations.openPackage('source', 'Finance', 'Loads', 'Daily.dtsx')
  await mount([id])
  await settle()
  const drawn = grids.filter(({ label }) => label === 'Runs').at(-1)!
  expect(drawn.widest!.map((text, index) => text === undefined ? undefined : [drawn.descriptor.columns[index]!.name, text]).filter(Boolean))
    .toEqual([['Status', 'Ended unexpectedly'], ['Started', expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d$/)], ['Duration', '00:00:00']])
  const { grid } = ssisPlaces.package(operations.place(id)!.key)!
  const refresh = async (over: object) => {
    grid.sized = true
    api.packageRunsSsis.mockImplementation((async () => answer(over)) as never)
    await act(async () => button(host, 'Refresh').click())
    await settle()
    return grid.sized
  }
  expect(await refresh({ caller: 'bob' })).toBe(true)
  expect(await refresh({ caller: 'CONTOSO\\a-much-longer-login' })).toBe(false)
  // A run opened from here has its whole path before it is read.
  api.executionSsis.mockImplementation((() => new Promise(() => {})) as never)
  await act(async () => operations.go(id, { kind: 'execution', executionId: 103 }))
  await settle()
  expect(host.querySelector('.skeleton')).not.toBeNull()
  const path = () => [...host.querySelectorAll('.ssis-crumb')].map(crumb => crumb.textContent).slice(1)
  expect(path()).toEqual(['SSISDB', 'Finance', 'Loads', 'Daily.dtsx', 'Execution 103'])
  // A run that is not among the package's says no package until it is read.
  await act(async () => operations.go(id, { kind: 'execution', executionId: 999 }))
  await settle()
  expect(path()).toEqual(['SSISDB', 'Execution 999'])
})

it('makes room among a run\'s messages and data flows for longer names a refresh brings, never for a filter', async () => {
  const { operations, ssisPlaces, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const answer = (name: string) => {
    const read = run(103)
    Object.assign(read.value.model, {
      counts: [{ type: 70, count: 1 }, { type: 110, count: 1 }], messages: [70, 110].map((type, index) => ({ id: index, time: '2026-05-01T10:00:01Z', type, message: 'Loading', source: index ? 'Load' : name })),
      dataFlows: [{ task: name, path: 'Path', sourceComponent: 'A', destinationComponent: 'B', rowsSent: 1, buffers: 1 }]
    })
    api.executionSsis.mockImplementation((async () => read) as never)
  }
  answer('Load')
  const id = operations.openExecution('source', 103)
  await mount([id])
  await settle()
  const { grids: kept } = ssisPlaces.run(operations.place(id)!.key)!
  const refresh = async (name: string) => { answer(name); await act(async () => button(host, 'Refresh').click()); await settle() }
  kept.messages.sized = true
  await refresh('Load every warehouse')
  expect(kept.messages.sized).toBe(false)
  kept.messages.sized = true
  await act(async () => operations.setRunFilters(id, { types: [110] }))
  await act(async () => operations.setRunFilters(id, { types: null }))
  expect(kept.messages.sized).toBe(true)
  // A run whose messages are not all here is read again for a filter: its columns stay too, until the same part brings longer names.
  const reread = async (source: string, change: () => void) => {
    const read = run(103)
    Object.assign(read.value.model, { truncated: true, messages: [{ id: 1, time: '2026-05-01T10:00:01Z', type: 110, message: 'Loading', source }] })
    api.executionSsis.mockImplementation((async () => read) as never)
    await act(async () => change())
    await settle()
    return kept.messages.sized
  }
  const again = () => button(host, 'Refresh').click(), filter = (types: number[] | null) => () => operations.setRunFilters(id, { types })
  const whole = 'Load every warehouse', part = `${whole} and what it holds`
  await reread(whole, again)
  kept.messages.sized = true
  expect(await reread(part, filter([110]))).toBe(true)
  expect(ssisPlaces.run(operations.place(id)!.key)!.fetchedTypes).toEqual([110])
  expect(await reread(part, again)).toBe(true)
  expect(await reread(whole, filter(null))).toBe(true)
  expect(await reread(part, filter([110]))).toBe(true)
  expect(await reread(`${part} and more`, again)).toBe(false)
  await refresh(whole)
  await act(async () => operations.setRunView(id, 'dataFlows'))
  kept.dataFlows.sized = true
  await refresh('Load every warehouse of the north')
  expect(kept.dataFlows.sized).toBe(false)
})

it('marks a section heading under the pointer by its fill alone, not a line under its arrow and another under its name', async () => {
  const { operations, api, host, mount } = setup()
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId)) as never)
  await mount([operations.openExecution('source', 105)])
  await settle()
  const parts = [...host.querySelectorAll('.ssis-run-section-toggle')].flatMap(heading => [heading, ...heading.children])
  expect(parts.length).toBeGreaterThan(2)
  const underlining = stylesheetRules().filter(rule => rule.selector.includes(':hover') && rule.declarations.some(({ property, value }) => property.startsWith('text-decoration') && value.includes('underline')))
    .map(rule => rule.selector.replaceAll(':hover', ''))
  expect(underlining.filter(selector => parts.some(part => part.matches(selector)))).toEqual([])
})

it('lists an execution\'s details as the properties pages list theirs', async () => {
  const { operations, api, host, mount } = setup()
  const named = run(105)
  Object.assign(named.value.model.overview, { stoppedBy: 'ben', server: 'source', machine: 'worker-1' })
  api.executionSsis.mockImplementation((async () => named) as never)
  const id = operations.openExecution('source', 105)
  await mount([id])
  await settle()
  await act(async () => operations.setRunView(id, 'details'))
  const details = host.querySelector('dl[aria-label="Details"]')!
  expect(details.className).toBe('fact-grid compact')
  expect([...details.querySelectorAll('dt')].map(term => term.textContent)).toContain('Executed As')
  expect(button(details, 'Copy Package')).toBeDefined()
  const row = (label: string) => [...details.querySelectorAll('.fact-grid-row')].find(item => item.querySelector('dt')!.textContent === label)!
  expect(row('Environment').textContent).toContain('None')
  // Names are in the code font, numbers and words in the page's own.
  const names = () => [...details.querySelectorAll('.fact-grid-row')].filter(item => item.querySelector('.fact-grid-val.mono')).map(item => item.querySelector('dt')!.textContent)
  expect(names()).toEqual(['Folder', 'Project', 'Package', 'Executed As', 'Caller', 'Stopped By', 'Server', 'Machine'])
  Object.assign(named.value.model.overview, { environment: 'Production' })
  await act(async () => operations.refreshPlace(id))
  await settle()
  expect(names()).toContain('Environment')
})

it('limits renders to the changed document when patching a tab or refreshing its place', async () => {
  const { operations, ssisPlaces, mount, rendered } = setup()
  const ids = Array.from({ length: 20 }, (_, i) => operations.openRunTab('source', i + 1))
  const id = ids[4]!
  await mount(ids)
  expect(rendered.size).toBe(ids.length)
  rendered.clear()
  await act(async () => operations.setRunView(id, 'details'))
  expect([...rendered]).toEqual([id])
  rendered.clear()
  await act(async () => ssisPlaces.refresh(operations.place(id)!.key))
  expect([...rendered]).toEqual([id])
})

it('focuses a document\'s rows, or the way back to its list in a narrow tab, without scrolling a page that asks for none', () => {
  document.body.innerHTML = '<div class="ssis-monitor"><button class="ssis-preview-picker"></button><div data-ssis-operations="d1"><div role="grid" tabindex="0"></div></div></div>'
  cleanups.push(() => { document.body.innerHTML = '' })
  const grid = document.querySelector<HTMLElement>('[role="grid"]')!, picker = document.querySelector<HTMLElement>('button')!
  let drawn = [{}]
  grid.getClientRects = () => drawn as unknown as DOMRectList
  const focus = [grid, picker].map(element => vi.spyOn(element, 'focus'))
  focusOperations('d1', { preventScroll: true })
  drawn = []
  focusOperations('d1', { preventScroll: true })
  expect(focus.map(spy => spy.mock.calls)).toEqual([[[{ preventScroll: true }]], [[{ preventScroll: true }]]])
})

it('focuses the first control in use of a page without rows, once it is read and unless one has the focus', () => {
  document.body.innerHTML = '<div data-ssis-operations="d1"><div class="document-actions"><button disabled></button><button></button><button></button></div><div class="ssis-page"><div class="skeleton"></div></div></div>'
  cleanups.push(() => { document.body.innerHTML = '' })
  const page = document.querySelector<HTMLElement>('[data-ssis-operations]')!, [off, first, next] = document.querySelectorAll('button')
  // The page being read, or the run stepped from while the next one is, leaves it to what the read brings.
  focusOperations('d1')
  expect(document.activeElement).toBe(document.body)
  document.querySelector('.skeleton')!.remove()
  page.dataset.ssisReading = ''
  focusOperations('d1')
  expect(document.activeElement).toBe(document.body)
  delete page.dataset.ssisReading
  const focus = vi.spyOn(first!, 'focus')
  focusOperations('d1', { preventScroll: true })
  expect(document.activeElement).toBe(first)
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
  next!.focus()
  focusOperations('d1')
  expect(document.activeElement).toBe(next)
  // A control turned off under the focus has lost it.
  off!.disabled = false
  next!.disabled = true
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => next })
  cleanups.push(() => { delete (document as { activeElement?: unknown }).activeElement })
  const again = vi.spyOn(off!, 'focus')
  focusOperations('d1')
  expect(again).toHaveBeenCalledTimes(1)
})

it('shows what is off, on its way or picked: dimmed, or outlined where a theme leaves no colours', () => {
  const css = (selector: string, at: string[] = []) => Object.fromEntries(stylesheetRules().filter(rule => rule.at.join() === at.join() && rule.selector === selector).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
  expect(css('.document-frame[data-ssis-reading] .ssis-page, .document-frame[data-ssis-reading] .document-facts').opacity).toBe('.5')
  expect(css('.ssis-filters input:disabled, .ssis-filters select:disabled').opacity).toBe('.5')
  const forced = ['@media (forced-colors: active)'], off = ':is(.ssis-filter-clear, .ssis-step)[aria-disabled="true"]'
  // As dim as the disabled buttons beside them, but for the focus ring one can have.
  expect(css(`${off}, ${off}:hover`)).toMatchObject({ opacity: css('button:disabled').opacity, cursor: 'default' })
  expect(css(`${off}:focus-visible`)).toEqual({ opacity: '1', color: 'var(--varia-disabledForeground)' })
  expect(css(`${off}:focus-visible > .codicon`, ['@media (forced-colors: none)']).opacity).toBe('.5')
  expect(css(`${off}, ${off}:hover, ${off}:focus-visible`, forced)).toEqual({ opacity: '1', color: 'GrayText', 'border-color': 'GrayText' })
  expect(css('.ssis-history-bar[data-compare-selected]:not(:focus-visible)', forced).outline).toBe('2px solid CanvasText')
  // What stops a run is in red, a state's chip and a task's delta in their tone's colour.
  expect(css('.ssis-stop-actions button.danger, .ssis-stop-actions button.danger:hover:not(:disabled)').color).toBe('var(--varia-errorForeground)')
  for (const tone of ['info', 'warning', 'critical']) {
    const chip = `.state-chip-trigger.ssis-state-chip[data-pill="${tone}"]`
    expect(css(`${chip}, ${chip}:is(:hover, [aria-expanded="true"])`)).toEqual({ background: `var(--varia-statusPill-${tone}Background)`, color: `var(--varia-statusPill-${tone}Foreground)` })
  }
  expect(css('.ssis-cmp-delta[data-direction="regression"]').color).toBe('var(--varia-warningForeground)')
  expect(css('.ssis-cmp-delta[data-direction="improvement"]').color).toBe('var(--varia-notificationsSuccessIcon-foreground)')
  // A narrow tab's tiles give their height to the rows, and a caption is written as its words are.
  expect(css('.ssis-monitor[data-compact="true"] .ssis-tile .tile').padding).toBe('var(--varia-space-1) var(--varia-space-2)')
  expect(css('.ssis-cmp-delta-hero-caption')).toMatchObject({ 'font-size': 'var(--varia-size-xs)' })
  expect(stylesheetRules().filter(rule => rule.selector.includes('.ssis-cmp-delta-hero') && rule.declarations.some(({ property }) => property === 'text-transform'))).toEqual([])
})

it('shows warning Not loaded when a preview, run tab, package or comparison cannot be read, and keeps red Failed for runs that failed', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const timedOut = 'The SQL backend did not answer within 50 seconds'
  api.executionSsis.mockResolvedValue({ ok: false, code: 'TIMEOUT', error: timedOut })
  api.packageRunsSsis.mockResolvedValue({ ok: false, code: 'TIMEOUT', error: timedOut })

  // All Executions preview pane whose read times out says Not loaded in warning tone, never Failed.
  const list = operations.open('source', 'executions')
  await mount([list])
  await act(async () => operations.preview(list, 102))
  await settle()
  const previewPill = host.querySelector<HTMLElement>('.ssis-monitor-detail .document-heading .status-pill')!
  expect(previewPill.textContent).toBe('Not loaded')
  expect(previewPill.dataset.tone).toBe('warning')
  expect(previewPill.title).toBe(timedOut)
  expect(host.querySelector('.ssis-monitor-detail .inline-error')!.textContent).toContain(timedOut)

  // Execution's own tab whose read times out also says Not loaded in warning tone.
  let runTab = ''
  await act(async () => { runTab = operations.openRunTab('source', 102) })
  await mount([runTab])
  await settle()
  const runTabPill = host.querySelector<HTMLElement>('.document-heading .status-pill')!
  expect(runTabPill.textContent).toBe('Not loaded')
  expect(runTabPill.dataset.tone).toBe('warning')
  expect(runTabPill.title).toBe(timedOut)

  // Package runs page and Compare page whose initial read fails also say Not loaded in warning tone.
  let pkg = ''
  await act(async () => { pkg = operations.openPackage('source', 'Finance', 'Loads', 'Daily.dtsx') })
  await mount([pkg])
  await settle()
  const pkgPill = host.querySelector<HTMLElement>('.document-heading .status-pill')!
  expect(pkgPill.textContent).toBe('Not loaded')
  expect(pkgPill.dataset.tone).toBe('warning')
  expect(pkgPill.title).toBe(timedOut)

  let cmp = ''
  await act(async () => { cmp = operations.openCompare('source', 101, 102) })
  await mount([cmp])
  await settle()
  const cmpPill = host.querySelector<HTMLElement>('.document-heading .status-pill')!
  expect(cmpPill.textContent).toBe('Not loaded')
  expect(cmpPill.dataset.tone).toBe('warning')
  expect(cmpPill.title).toBe(timedOut)

  // An actual failed run still shows Failed in critical tone, in both preview and its own tab.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 4)) as never)
  await act(async () => { operations.go(list, { kind: 'list' }) })
  await mount([list])
  await act(async () => operations.preview(list, 103))
  await settle()
  const failedPreviewPill = host.querySelector<HTMLElement>('.ssis-monitor-detail .document-heading .status-pill')!
  expect(failedPreviewPill.textContent).toBe('Failed')
  expect(failedPreviewPill.dataset.tone).toBe('critical')

  let failedTab = ''
  await act(async () => { failedTab = operations.openRunTab('source', 104) })
  await mount([failedTab])
  await settle()
  const failedTabPill = host.querySelector<HTMLElement>('.document-heading .status-pill')!
  expect(failedTabPill.textContent).toBe('Failed')
  expect(failedTabPill.dataset.tone).toBe('critical')

  // Unexpectedly ended runs (status 6) also keep critical tone.
  api.executionSsis.mockImplementation((async ({ executionId }: { executionId: number }) => run(executionId, 6)) as never)
  let unexpectedTab = ''
  await act(async () => { unexpectedTab = operations.openRunTab('source', 105) })
  await mount([unexpectedTab])
  await settle()
  const unexpectedPill = host.querySelector<HTMLElement>('.document-heading .status-pill')!
  expect(unexpectedPill.textContent).toBe('Ended unexpectedly')
  expect(unexpectedPill.dataset.tone).toBe('critical')
})

it('keeps a failed run\'s Show errors button in place after clicking it, filters to errors, and focuses the messages grid', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const failed = run(105, 4)
  Object.assign(failed.value.model, {
    counts: [{ type: 70, count: 1 }, { type: 120, count: 1 }],
    messages: [
      { id: 1050, time: '2026-05-01T10:00:01Z', type: 70, source: 'Daily.dtsx', message: 'Started' },
      { id: 1051, time: '2026-05-01T10:00:02Z', type: 120, source: 'Load facts', message: 'Division by zero' }
    ]
  })
  api.executionSsis.mockResolvedValue(failed as never)
  const id = operations.openRunTab('source', 105)
  await mount([id])
  await settle()

  const showErrors = () => [...host.querySelectorAll<HTMLButtonElement>('.ssis-callout button')].find(btn => btn.textContent === 'Show errors')
  const grid = () => host.querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')!
  const scrolled: Element[] = []
  const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this) })
  cleanups.push(() => scrollSpy.mockRestore())

  const pageEl = host.querySelector<HTMLElement>('.ssis-run')!
  pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 800, 300)
  // Grid is below the viewport: pressing Show errors should filter, keep the button, focus the grid, and scroll it into view.
  grid().getBoundingClientRect = () => new DOMRect(0, 420, 800, 200)
  expect(showErrors()).toBeDefined()
  await act(async () => showErrors()!.click())
  await settle()
  expect(showErrors()).toBeDefined()
  expect(operations.place(id)).toMatchObject({ kind: 'execution', types: [120] })
  expect(document.activeElement).toBe(grid())
  expect(scrolled).toHaveLength(1)

  // Once the grid is already in view, pressing Show errors again keeps the button, focuses the grid, and does not scroll again.
  grid().getBoundingClientRect = () => new DOMRect(0, 120, 800, 150)
  showErrors()!.focus()
  await act(async () => showErrors()!.click())
  await settle()
  expect(showErrors()).toBeDefined()
  expect(document.activeElement).toBe(grid())
  expect(scrolled).toHaveLength(1)
})

it('does not leave Show errors focus intent stuck when no messages grid is mounted', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  // Failed run with firstError pinned in summary, but empty local messages (no grid mounted yet).
  const emptyFailed = run(106, 4)
  Object.assign(emptyFailed.value.model, {
    counts: [{ type: 120, count: 1 }],
    messages: [],
    firstError: { id: 1061, time: '2026-05-01T10:00:02Z', type: 120, source: 'Load facts', message: 'Boom' }
  })
  api.executionSsis.mockResolvedValue(emptyFailed as never)
  const id = operations.openRunTab('source', 106)
  await mount([id])
  await settle()

  const showErrors = [...host.querySelectorAll<HTMLButtonElement>('.ssis-callout button')].find(btn => btn.textContent === 'Show errors')!
  showErrors.focus()
  await act(async () => showErrors.click())
  await settle()
  // Switch to Details and back to Messages when a grid is present: focus must stay on the Messages tab, not be stolen.
  const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('.ssis-run-tabs [role="tab"]')]
  await act(async () => { tabs()[2]!.focus(); tabs()[2]!.click() })
  await settle()
  const withMsg = run(106, 4)
  Object.assign(withMsg.value.model, {
    counts: [{ type: 120, count: 1 }],
    messages: [{ id: 1061, time: '2026-05-01T10:00:02Z', type: 120, source: 'Load facts', message: 'Boom' }]
  })
  api.executionSsis.mockResolvedValue(withMsg as never)
  await act(async () => operations.refreshPlace(id))
  await settle()
  await act(async () => { tabs()[0]!.focus(); tabs()[0]!.click() })
  await settle()
  expect(document.activeElement).toBe(tabs()[0])
})

it('navigates RunPage tabs with ArrowLeft, ArrowRight, Home and End using roving tabIndex', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  api.executionSsis.mockResolvedValue(run(105) as never)
  const id = operations.openRunTab('source', 105)
  await mount([id])
  await settle()

  const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('.ssis-run-tabs [role="tab"]')]
  expect(tabs().map(tab => tab.tabIndex)).toEqual([0, -1, -1])
  const press = (target: HTMLElement, key: string) => act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  tabs()[0]!.focus()
  await press(tabs()[0]!, 'ArrowRight')
  expect([tabs()[1]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', tabs()[1]])
  expect(tabs().map(tab => tab.tabIndex)).toEqual([-1, 0, -1])
  await press(tabs()[1]!, 'End')
  expect([tabs()[2]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', tabs()[2]])
  await press(tabs()[2]!, 'ArrowLeft')
  expect([tabs()[1]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', tabs()[1]])
  await press(tabs()[1]!, 'Home')
  expect([tabs()[0]!.getAttribute('aria-selected'), document.activeElement]).toEqual(['true', tabs()[0]])
})

it('updates the Operations page subtitle from Active Operations to All Operations when Clear Filters is pressed', async () => {
  const { operations, host, mount } = setup()
  const id = operations.open('source', 'active')
  await mount([id])
  const subtitle = () => host.querySelector('.document-subtitle')?.textContent
  expect(subtitle()).toBe('Active Operations')
  await act(async () => button(host, 'Clear Filters').click())
  expect(subtitle()).toBe('All Operations')
})

it('centers initial read failures in CatalogProblem on RunPage and PackagePage while keeping compact problems in the header when an older model exists', async () => {
  const { operations, api, host, mount } = setup()
  api.executionSsis.mockResolvedValue({ ok: true, value: { elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'Execution 105 no longer exists.', retryable: false } } } as never)
  const runId = operations.openRunTab('source', 105)
  await mount([runId])
  await settle()
  expect(host.querySelector('.ssis-page > .ssis-catalog-problem')?.textContent).toContain('Execution 105 no longer exists.')

  api.packageRunsSsis.mockResolvedValue({ ok: true, value: { elapsedMs: 1, error: { code: 'NOT_FOUND', message: 'Package Daily.dtsx was deleted.', retryable: false } } } as never)
  const pkgId = operations.openPackage('source', 'Finance', 'Loads', 'Daily.dtsx')
  await mount([pkgId])
  await settle()
  expect(host.querySelector('.ssis-page > .ssis-catalog-problem')?.textContent).toContain('Package Daily.dtsx was deleted.')

  // Disconnected initial state renders a neutral centered CatalogProblem (plug icon, no error icon or Copy details).
  const { operations: offOps, connections: offConns, host: offHost, mount: offMount } = setup()
  const offRun = offOps.openRunTab('source', 107)
  await act(async () => offConns.remove('source'))
  await offMount([offRun])
  await settle()
  const problem = offHost.querySelector('.ssis-page > .ssis-catalog-problem')!
  expect(problem.querySelector('.inline-error')?.hasAttribute('data-state')).toBe(true)
  expect(problem.querySelector('[data-icon="plug"]')).not.toBeNull()
  expect(problem.querySelector('[data-icon="error"]')).toBeNull()
  expect([...problem.querySelectorAll('button')].map(btn => btn.textContent)).toEqual([])
})

it('keeps Retry and its focus while a first read that failed is tried again, on every page, and says the failure as a status', async () => {
  const { operations, api, host, mount } = setup()
  document.body.append(host)
  cleanups.push(() => host.remove())
  const failed = { ok: true, value: { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'The read timed out.', retryable: true } } }
  api.executionSsis.mockResolvedValue(failed as never)
  api.packageRunsSsis.mockResolvedValue(failed as never)
  const pages: Record<string, () => string> = {
    execution: () => operations.openRunTab('source', 105),
    package: () => operations.openPackage('source', 'Finance', 'Loads', 'Daily.dtsx'),
    compare: () => operations.openCompare('source', 101, 102)
  }
  for (const [name, open] of Object.entries(pages)) {
    let id = ''
    await act(async () => { id = open() })
    await mount([id])
    await settle()
    const message = host.querySelector('.ssis-catalog-problem .inline-error-message')
    // The page is built again on every return to its tab: an alert would repeat an old failure each time.
    expect([name, message?.textContent, message?.getAttribute('role')]).toEqual([name, 'The read timed out.', 'status'])
    const retry = button(host, 'Retry')
    retry.focus()
    const reads = api.executionSsis.mock.calls.length + api.packageRunsSsis.mock.calls.length
    api.executionSsis.mockReturnValue(new Promise(() => {}) as never)
    api.packageRunsSsis.mockReturnValue(new Promise(() => {}) as never)
    await act(async () => retry.click())
    await settle()
    expect([name, api.executionSsis.mock.calls.length + api.packageRunsSsis.mock.calls.length > reads, retry.isConnected, document.activeElement === retry]).toEqual([name, true, true, true])
    api.executionSsis.mockResolvedValue(failed as never)
    api.packageRunsSsis.mockResolvedValue(failed as never)
  }
})

it('avoids a second nested scrollbar on the RunPage Details tab and narrows Compare task bars in small windows', () => {
  const rules = stylesheetRules()
  const decls = (selector: string, at: readonly string[] = []) =>
    rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations)
  const val = (selector: string, property: string, at: readonly string[] = []) => decls(selector, at).find(item => item.property === property)?.value

  // UI-198: single outer scrollbar on Details tab (no nested overflow: hidden / overflow-y: auto).
  expect(val('.ssis-run > .ssis-run-details', 'flex')).toBe('1 0 auto')
  expect(val('.ssis-run-details', 'overflow')).toBeUndefined()
  expect(val('.ssis-execution-overview', 'overflow-y')).toBeUndefined()
  expect(val('.ssis-execution-overview', 'max-height')).toBeUndefined()
  expect(val('.ssis-run-parameters > .ssis-fill-grid', 'min-height')).toBe('280px')

  // In a narrow comparison the task name takes only what the other columns leave (measured in the operations smoke suite).
  expect(val('.ssis-compare-doc', 'container-type')).toBe('inline-size')
  const narrow = ['@container (max-width: 1120px)']
  expect(['min-width', 'max-width', 'width'].map(property => val('.ssis-cmp-task-name', property, narrow))).toEqual(['160px', '0', '100%'])
  expect(val('.ssis-cmp-task-bars', 'width', narrow)).toBe('90px')
  expect(val('.ssis-cmp-task-bars', 'box-sizing', narrow)).toBe('border-box')
  const narrower = ['@container (max-width: 920px)']
  expect(val('.ssis-cmp-status-change', 'flex-wrap', narrower)).toBe('wrap')
  expect(val('.ssis-cmp-tasks-table th, .ssis-cmp-table .ssis-cmp-delta', 'white-space', narrower)).toBe('normal')
})
