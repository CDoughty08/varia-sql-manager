// @vitest-environment happy-dom
// Job History's details pane as drawn: its buttons, More's menu, the questions beside it, a script's statements and the
// header's pressed Details. The rules and the service are in bigquery-job-history.test.ts.
import { act, createElement, Fragment } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jobHistoryColumns, type JobHistoryDetails } from '../src/shared/bigquery/history'
import type { ConnectionInfo } from '../src/shared/contracts'
import JobHistory from '../src/renderer/src/bigquery/JobHistory'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import MenuLayer from '../src/renderer/src/menus/MenuLayer'
import { readyBackend, workbenchFixture } from './fixtures/workbench'

/** The grid the mounted document attaches, in place of the real one. */
const shownGrid = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('../src/renderer/src/live/LiveGridPane', async () => {
  const { createElement, useEffect } = await import('react')
  return { LiveGridPane: ({ onGrid }: { onGrid: (grid: unknown) => void }) => {
    useEffect(() => { onGrid(shownGrid.current); return () => onGrid(undefined) }, [])
    return createElement('div', { role: 'grid', tabIndex: 0 })
  } }
})

// Monaco's tokenizers are not here: the SQL is one plain run.
vi.mock('../src/renderer/src/search/SearchDetails', () => ({ useRuns: (text: string) => [{ text }] }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); vi.restoreAllMocks() })
const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })

type Cells = Partial<Record<(typeof jobHistoryColumns)[number]['id'], string>>
class FakeGrid extends SnapshotStore<LiveGridSnapshot> {
  select(cells: Cells) {
    const text = jobHistoryColumns.map(column => cells[column.id] ?? '')
    const handle = { getWindow: async (first: number) => ({ first, count: 1, colStart: 0, colEnd: text.length, text, flags: new Uint8Array(text.length) }) }
    this.publish({ newRows: 0, following: true, lost: false, activeKey: cells.job, selection: { entry: 'live', active: { row: 0, col: 0 }, anchor: { row: 0, col: 0 }, blocks: [] }, table: { handle } } as unknown as LiveGridSnapshot)
  }
}
const cells = (patch: Cells = {}): Cells => ({ state: 'Done', jobId: 'job_1', type: 'Query', statement: 'SELECT', user: 'ana@example.com', created: '2026-11-21 10:00:00', location: 'US', job: 'job_1', mine: '1', hidden: '0', children: '0', ...patch })
const details = (patch: Partial<JobHistoryDetails['job']> = {}, children: JobHistoryDetails['children'] = []): JobHistoryDetails => ({
  job: { jobId: 'job_1', project: 'varia-alpha', location: 'US', state: 'done', type: 'query', sql: 'SELECT 42', labels: [], varia: false, hidden: false, ...patch }, children
})

/** Where each control is drawn: happy-dom lays nothing out, and a question opens beside the control it belongs to. */
const places: Record<string, number> = { 'More job actions': 700, 'Cancel Job': 300 }
function setup() {
  const box = (element: Element) => element.matches('[data-document-frame]') ? new DOMRect(0, 0, 1000, 600) : new DOMRect(places[element.getAttribute('aria-label') ?? element.textContent?.trim() ?? ''] ?? 0, 50, 24, 24)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return box(this) })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) { return [box(this)] as unknown as DOMRectList })
  const fixture = workbenchFixture()
  fixture.api.push(readyBackend())
  fixture.connections.add({ id: 'bq1', server: 'varia-alpha', database: '', serverVersion: 'BigQuery', providerId: 'bigquery', generation: 1 } as ConnectionInfo, { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud' })
  const grid = new FakeGrid({ newRows: 0, following: true, lost: false } as unknown as LiveGridSnapshot)
  shownGrid.current = grid as unknown as LiveGrid
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
  const workbench = { ...fixture, theme: { ...fixture.theme, getSnapshot: () => fixture.theme.state, subscribe: () => () => {} } } as unknown as Workbench
  const show = async (id: string) => {
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Fragment, null, createElement(JobHistory, { documentId: id }), createElement(MenuLayer)) })))
    await settled()
  }
  const pane = () => host.querySelector<HTMLElement>('[aria-label="Job details"]')
  const actions = () => [...pane()!.querySelectorAll<HTMLButtonElement>('[aria-label="Job actions"] button')]
  const more = () => actions().find(button => button.getAttribute('aria-label') === 'More job actions')!
  const headerDetails = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === 'Details')!
  const openMore = async () => { await act(async () => { more().focus(); more().click() }) }
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(value => value.textContent?.includes(label))
  /** Chooses an item of More's menu. As in the app, More has the focus again before the command runs (the fixture's focus is a stand-in). */
  const choose = async (label: string) => { await act(async () => { const chosen = item(label)!; more().focus(); chosen.click() }); await settled() }
  const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
  return { ...fixture, grid, host, show, pane, actions, more, headerDetails, openMore, item, choose, question }
}

describe("Job History's details pane", () => {
  it('shows the usual actions as buttons, the rest under More, and Details pressed while it is open', async () => {
    const view = setup(), id = view.jobHistory.open('bq1')
    view.api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ statement: 'MERGE' }) })
    await view.show(id)
    expect(view.headerDetails().getAttribute('aria-pressed')).toBe('false')
    await act(async () => view.grid.select(cells({ statement: 'MERGE' })))
    await settled()
    await act(async () => view.headerDetails().click())
    await settled()
    expect(view.headerDetails().getAttribute('aria-pressed')).toBe('true')
    expect(view.actions().map(button => button.textContent || button.getAttribute('aria-label'))).toEqual(['Open Results', 'View Query Plan', 'Open SQL', 'More job actions'])
    await view.openMore()
    expect(view.more().getAttribute('aria-expanded')).toBe('true')
    expect(view.item('Re-run')?.getAttribute('aria-disabled')).not.toBe('true')
    expect(view.item('Cancel Job')?.getAttribute('aria-disabled')).toBe('true')
    // Its question opens beside More, not at the header's left edge.
    await view.choose('Re-run')
    expect(view.question()?.textContent).toContain('Re-run job job_1')
    expect(view.question()?.style.left).toBe('700px')
    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label="Close details"]')!.click())
    expect(view.pane()).toBeNull()
    expect(view.headerDetails().getAttribute('aria-pressed')).toBe('false')
  })

  it("offers Re-attach in place of Open Results on a running job, and asks Cancel Job's question beside the button pressed", async () => {
    const view = setup(), id = view.jobHistory.open('bq1')
    view.api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ state: 'running' }) })
    await view.show(id)
    await act(async () => view.grid.select(cells({ state: 'Running' })))
    await settled()
    await act(async () => view.headerDetails().click())
    await settled()
    expect(view.actions().map(button => button.textContent || button.getAttribute('aria-label'))).toEqual(['Re-attach', 'View Query Plan', 'Open SQL', 'More job actions'])
    await view.openMore()
    await view.choose('Cancel Job')
    expect(view.question()?.textContent).toContain('Cancel job job_1')
    expect(view.question()?.style.left).toBe('700px')
    await act(async () => view.jobHistory.answerConfirm(id, false))
    const header = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === 'Cancel Job')!
    await act(async () => { header.focus(); header.click() })
    await settled()
    expect(view.question()?.style.left).toBe('300px')
  })

  it('opens More on a job shown from Messages before the grid has listed it', async () => {
    const view = setup()
    view.api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ referenceVerified: true, statement: 'MERGE' }) })
    expect(await view.jobHistory.openOwnJob({ connectionId: 'bq1', project: 'varia-alpha', jobId: 'job_1', location: 'US', statement: 'MERGE' } as Parameters<typeof view.jobHistory.openOwnJob>[0], () => true)).toBe(true)
    const id = view.documents.active!.id
    await view.show(id)
    expect(view.jobHistory.gridMenuTarget(id)).toBeNull()
    await view.openMore()
    expect(view.item('Re-run')).toBeDefined()
    await view.choose('Re-run')
    expect(view.question()?.textContent).toContain('Re-run job job_1')
  })

  it("lists a script's statements with their state, whole SQL and job ID as text", async () => {
    const view = setup(), id = view.jobHistory.open('bq1'), sql = `SELECT ${'x + '.repeat(80)}1`
    view.api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ statement: 'SCRIPT' }, [
      { jobId: 'script_1_a', location: 'US', state: 'done', statement: 'CREATE_TABLE_AS_SELECT', sql },
      { jobId: 'script_1_b', location: 'US', state: 'failed', statement: 'SELECT' }
    ] as unknown as JobHistoryDetails['children']) })
    await view.show(id)
    await act(async () => view.grid.select(cells({ statement: 'SCRIPT', children: '2' })))
    await settled()
    await act(async () => view.headerDetails().click())
    await settled()
    const [first, second] = [...view.pane()!.querySelectorAll('ol > li')]
    expect(first.textContent).toBe(`1.DoneCREATE_TABLE_AS_SELECT${sql}script_1_a`)
    expect(second.textContent).toBe('2.FailedSELECTscript_1_b')
    expect(second.querySelector('[data-state="failed"]')?.textContent).toBe('Failed')
  })
})
