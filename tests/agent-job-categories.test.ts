// @vitest-environment happy-dom
// SQL Server Agent job categories: Change Category's request and plan, Object Explorer's Filter by category items and filter rules, the
// per-connection categories read, and Job Activity Monitor's Change Category form, which lists every job with current → new before sending.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { actionExecuteRequestSchema, actionDescribeSchema } from '../src/shared/actions/schema'
import { categoryChanges, categoryPlan, categoryUnavailable, changeJobCategoryRequestSchema, filteredCategory, jobCategoryText, withCategory } from '../src/shared/agent/categories'
import { explorerJobFor, filterByCategoryItems, JobCategoriesService } from '../src/renderer/src/agent/job-categories'
import { agentLimits } from '../src/shared/agent/catalog'
import { bulkCap, bulkUnavailable } from '../src/shared/agent/jobs'
import JobBulkForm from '../src/renderer/src/agent/JobBulkForms'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const nightly = '11111111-1111-1111-1111-111111111111'
const backup = '22222222-2222-2222-2222-222222222222'
const archive = '33333333-3333-3333-3333-333333333333'
const ids = { connectionId: '4c2d8b6e-1f3a-4e5b-9c7d-0a1b2c3d4e5f', requestId: '5d3e9c7f-2a4b-4f6c-8d9e-1b2c3d4e5f60' }
/** A job row's stored cells in the list's column order (name … created), with its category. */
const row = (id: string, name: string, category = 'ETL') => [name, 'Yes', 'Idle', '', 'Succeeded', '2026-11-15 02:30:00', '', '', category, 'Yes', 'Yes', 'sa', id.toUpperCase(), '2026-01-02T03:04:05']

class FakeGrid extends SnapshotStore<LiveGridSnapshot> {
  select(rows: string[][]) {
    const columns = 13
    const handle = {
      getWindow: async (first: number, count: number) => {
        const slice = rows.slice(first, first + count)
        return { first, count: slice.length, colStart: 0, colEnd: columns, text: slice.flatMap(cells => cells.slice(0, columns)), flags: new Uint8Array(slice.length * columns) }
      }
    }
    this.publish({
      newRows: 0, following: true, lost: false, activeKey: rows[0]?.[12],
      selection: { entry: 'live', active: { row: 0, column: 0 }, blocks: [{ kind: 'rows', anchor: { row: 0, column: 0 }, focus: { row: rows.length - 1, column: 14 } }] },
      table: { handle, descriptor: { rowsAvailable: rows.length, columns: Array.from({ length: 15 }, () => ({})) } }
    } as unknown as LiveGridSnapshot)
  }
}

async function monitor(rows: string[][]) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const id = fixture.jobActivity.open('c1')
  const grid = new FakeGrid({ newRows: 0, following: true, lost: false })
  fixture.jobActivity.attachGrid(id, grid as unknown as LiveGrid)
  grid.select(rows)
  await settled()
  return { ...fixture, id, grid }
}

const categories = [{ name: 'Database Maintenance', jobs: 2 }, { name: 'ETL', jobs: 3 }, { name: '[Uncategorized (Local)]', jobs: 1 }]
const described = { ok: true, value: { elapsedMs: 1, agentJobCategories: { categories } } }

describe('Job categories: shared rules', () => {
  it("takes Change Category's request with the job, its identity and a category of 1 to 128 characters, and nothing else", () => {
    const valid = { ...ids, action: 'changeJobCategory', target: { kind: 'agentJob', name: 'Nightly' }, agentIdentity: { jobId: nightly }, jobCategory: 'Database Maintenance' }
    expect(actionExecuteRequestSchema.safeParse(valid).success).toBe(true)
    expect(changeJobCategoryRequestSchema.safeParse({ ...valid, jobCategory: 'c'.repeat(128) }).success).toBe(true)
    for (const bad of [{ ...valid, jobCategory: '' }, { ...valid, jobCategory: 'c'.repeat(129) }, { ...valid, jobCategory: 'a\u0000b' }, { ...valid, agentIdentity: undefined },
      { ...valid, target: { kind: 'agent' } }, { ...valid, jobOwner: 'sa' }, { ...valid, jobCategory: undefined }]) {
      expect(actionExecuteRequestSchema.safeParse(bad).success).toBe(false)
    }
    expect(actionDescribeSchema.safeParse({ ...ids, dialog: 'agentJobCategories', target: { kind: 'agent' } }).success).toBe(true)
    expect(actionDescribeSchema.safeParse({ ...ids, dialog: 'agentJobCategories', target: { kind: 'agentJob', name: 'Nightly' } }).success).toBe(false)
  })
  it('skips a job already in the category (exactly), and offers Change only when some job would change', () => {
    expect(categoryPlan({ category: 'ETL' }, 'ETL')).toEqual({ state: 'done', message: jobCategoryText.same('ETL') })
    expect(categoryPlan({ category: 'etl' }, 'ETL')).toEqual({ send: 'ETL' })
    expect(categoryPlan({}, 'ETL')).toEqual({ send: 'ETL' })
    const jobs = [{ category: 'ETL' }, { category: 'Database Maintenance' }]
    expect(categoryChanges(jobs, 'ETL')).toBe(1)
    expect(categoryUnavailable(jobs, '')).toBe(jobCategoryText.empty)
    expect(categoryUnavailable([{ category: 'ETL' }], 'ETL')).toBe(jobCategoryText.noChange)
    expect(categoryUnavailable(jobs, 'ETL')).toBeUndefined()
  })
  it("sets and clears the Jobs folder's category filter, keeping its other parts", () => {
    const owner = { op: 'contains' as const, value: 'sa' }
    expect(withCategory(undefined, 'ETL')).toEqual({ category: { op: 'equals', value: 'ETL' } })
    expect(withCategory({ owner }, 'ETL')).toEqual({ owner, category: { op: 'equals', value: 'ETL' } })
    expect(withCategory({ owner, category: { op: 'equals', value: 'ETL' } }, undefined)).toEqual({ owner })
    expect(withCategory({ category: { op: 'equals', value: 'ETL' } }, undefined)).toBeUndefined()
    expect(filteredCategory({ category: { op: 'equals', value: 'ETL' } })).toBe('ETL')
    expect(filteredCategory({ category: { op: 'contains', value: 'ETL' } })).toBeUndefined()
    expect(filteredCategory(undefined)).toBeUndefined()
  })
})

describe('Filter by category ›', () => {
  const titles = (items: ReturnType<typeof filterByCategoryItems>) => items.map(item => item.kind === 'separator' ? '---' : `${item.title}${'checked' in item && item.checked ? ' ✓' : ''}${'enabled' in item && item.enabled === false ? ' (disabled)' : ''}`)
  it('lists All categories with the total, then each category with its job count, the filtered one checked', () => {
    expect(titles(filterByCategoryItems({ state: 'ready', categories, at: 0 }, undefined, undefined)))
      .toEqual(['All categories (6) ✓', '---', 'Database Maintenance (2)', 'ETL (3)', '[Uncategorized (Local)] (1)'])
    const items = filterByCategoryItems({ state: 'ready', categories, at: 0 }, 'ETL', undefined)
    expect(titles(items)).toEqual(['All categories (6)', '---', 'Database Maintenance (2)', 'ETL (3) ✓', '[Uncategorized (Local)] (1)'])
    expect(items.flatMap(item => item.kind === 'command' ? [item.args?.jobCategory] : [])).toEqual([{ name: null }, { name: 'Database Maintenance' }, { name: 'ETL' }, { name: '[Uncategorized (Local)]' }])
  })
  it('keeps a filter on a category the read does not list, and says why while there is no read', () => {
    expect(titles(filterByCategoryItems({ state: 'ready', categories: [{ name: 'ETL', jobs: 3 }], at: 0 }, 'Gone', undefined))).toEqual(['All categories (3)', '---', 'Gone (0) ✓', 'ETL (3)'])
    expect(titles(filterByCategoryItems(undefined, undefined, undefined))).toEqual([`${jobCategoryText.reading} (disabled)`])
    expect(titles(filterByCategoryItems({ state: 'failed', error: 'The SELECT permission was denied.' }, undefined, undefined))).toEqual(['The SELECT permission was denied. (disabled)'])
    expect(titles(filterByCategoryItems({ state: 'ready', categories: [], at: 0 }, undefined, undefined))).toEqual(['All categories (0) ✓', '---', `${jobCategoryText.none} (disabled)`])
    expect(titles(filterByCategoryItems({ state: 'ready', categories, truncated: true, at: 0 }, undefined, undefined)).slice(-2)).toEqual(['---', `${jobCategoryText.truncated} (disabled)`])
  })
})

describe('JobCategoriesService', () => {
  it('shares a read on its way, keeps one for two seconds, and keeps the last categories through a failed read', async () => {
    let now = 1_000
    const describeObject = vi.fn(async () => described as never)
    const service = new JobCategoriesService({ api: { describeObject }, now: () => now, newId: () => ids.requestId })
    const [first, second] = await Promise.all([service.ensure('c1'), service.ensure('c1')])
    expect(first).toBe(second)
    expect(describeObject).toHaveBeenCalledTimes(1)
    expect(describeObject).toHaveBeenCalledWith({ connectionId: 'c1', requestId: ids.requestId, dialog: 'agentJobCategories', target: { kind: 'agent' } })
    expect(first).toMatchObject({ state: 'ready', categories })
    now += 1_999
    await service.ensure('c1')
    expect(describeObject).toHaveBeenCalledTimes(1)
    now += 1
    describeObject.mockImplementationOnce(async () => ({ ok: false, error: 'The backend stopped.' }) as never)
    expect(await service.ensure('c1')).toEqual({ state: 'failed', error: 'The backend stopped.', categories })
    await service.ensure('c2')
    service.forgetClosed(id => id === 'c2')
    expect(service.get('c1')).toBeUndefined()
    expect(service.get('c2')).toMatchObject({ state: 'ready' })
    service.forget('c2')
    expect(service.get('c2')).toBeUndefined()
  })
})

describe('Object Explorer: Change Category…', () => {
  const node = { id: 7, connectionId: 'c1', kind: 'agentJob', lost: false } as never
  it('takes the one job a job row stands for, and sends several jobs to Job Activity Monitor', () => {
    const job = { id: nightly, name: 'Nightly', category: 'ETL' }
    expect(explorerJobFor({ listedJob: () => job }, node)).toEqual({ job })
    expect(explorerJobFor({ listedJob: () => undefined }, node)).toEqual({ why: 'Select a job in Object Explorer, or select several in Job Activity Monitor.' })
    expect(explorerJobFor({ listedJob: () => job }, { ...(node as object), lost: true } as never)).toHaveProperty('why')
    expect(explorerJobFor({ listedJob: () => job }, undefined)).toHaveProperty('why')
  })
})

describe('Change category: as many jobs as the list holds', () => {
  it("takes every job the list can hold, while the other bulk verbs keep startJobs", () => {
    expect(bulkCap('changeCategory')).toBe(agentLimits.listRows)
    expect(bulkCap('changeOwner')).toBe(agentLimits.startJobs)
    expect(bulkUnavailable(agentLimits.startJobs + 1, 'changeCategory')).toBeUndefined()
    expect(bulkUnavailable(agentLimits.listRows, 'changeCategory')).toBeUndefined()
    expect(bulkUnavailable(agentLimits.listRows + 1, 'changeCategory')).toBe('Select at most 5,000 jobs: each one is its own request.')
    expect(bulkUnavailable(agentLimits.startJobs + 1)).toBe('Select at most 100 jobs: each one is its own request.')
    expect(bulkUnavailable(agentLimits.startJobs + 1, 'changeOwner')).toBe('Select at most 100 jobs: each one is its own request.')
  })
  it('opens Change category for 150 selected jobs, where Change owner is refused', async () => {
    const jobs = Array.from({ length: 150 }, (_, at) => row(`${String(at).padStart(8, '0')}-1111-1111-1111-111111111111`, `Job ${at}`))
    const { jobActivity, api, id, commands } = await monitor(jobs)
    expect(jobActivity.get(id)).toMatchObject({ overCap: true })
    expect(jobActivity.get(id)?.selected).toHaveLength(150)
    expect(jobActivity.bulkUnavailable(id, 'changeOwner')).toBe('Select at most 100 jobs: each one is its own request.')
    expect(jobActivity.bulkUnavailable(id, 'changeCategory')).toBeUndefined()
    api.describeObject.mockImplementation(async () => described as never)
    await commands.execute('agent.changeJobCategory', { tabId: id }, 'api')
    expect(jobActivity.get(id)?.form).toMatchObject({ verb: 'changeCategory', state: 'ready' })
    expect(jobActivity.get(id)?.form?.jobs).toHaveLength(150)
  })
})

describe('Job Activity Monitor: Change Category', () => {
  it('reads the categories, previews current → new for every job, then sends one changeJobCategory per job that changes', async () => {
    const { jobActivity, api, id, commands } = await monitor([row(nightly, 'Nightly'), row(backup, 'Backup', 'Database Maintenance'), row(archive, 'Archive')])
    api.describeObject.mockImplementation(async () => described as never)
    await commands.execute('agent.changeJobCategory', { tabId: id }, 'api')
    expect(api.describeObject).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'c1', dialog: 'agentJobCategories', target: { kind: 'agent' } }))
    expect(jobActivity.get(id)?.form).toMatchObject({ verb: 'changeCategory', state: 'ready', categories,
      jobs: [{ name: 'Nightly', category: 'ETL' }, { name: 'Backup', category: 'Database Maintenance' }, { name: 'Archive', category: 'ETL' }] })
    expect(jobActivity.formUnavailable(id)).toBe(jobCategoryText.empty)

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    jobActivity.setFormCategory(id, 'Database Maintenance')
    await act(async () => { root.render(createElement(JobBulkForm, { id, service: jobActivity, form: jobActivity.get(id)?.form })) })
    const preview = host.querySelector('[aria-label="Jobs to change"]')!
    expect([...preview.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent))).toEqual([
      ['Nightly', 'ETL', '', 'Database Maintenance'], ['Backup', 'Database Maintenance', '', jobCategoryText.skipped], ['Archive', 'ETL', '', 'Database Maintenance']
    ])
    expect([...host.querySelectorAll('button')].some(button => button.textContent === jobCategoryText.apply(2))).toBe(true)
    expect(api.executeObjectAction).not.toHaveBeenCalled()

    api.executeObjectAction.mockImplementation(async request => request.target.name === 'Archive'
      ? { ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'Only the owner can change this job.', retryable: false } } } as never
      : { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    await jobActivity.submitForm(id)
    expect(api.executeObjectAction.mock.calls.map(([request]) => request)).toEqual([nightly, archive].map((jobId, at) => ({
      action: 'changeJobCategory', connectionId: 'c1', requestId: expect.any(String), target: { kind: 'agentJob', name: ['Nightly', 'Archive'][at] }, agentIdentity: { jobId }, jobCategory: 'Database Maintenance'
    })))
    expect(jobActivity.get(id)?.bulk?.lines.map(line => [line.name, line.state, line.message])).toEqual([
      ['Nightly', 'done', jobCategoryText.done('Database Maintenance')], ['Backup', 'done', jobCategoryText.same('Database Maintenance')], ['Archive', 'failed', 'Only the owner can change this job.']
    ])
  })
})
