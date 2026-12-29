import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  agoText, cancelQuestion, rerunAsks, rerunQuestion, consoleJobLink, customRange, moveCustomRange, jobHistoryStatusParts, jobHistoryRanges, parseStatements, defaultJobHistoryFilters, jobHistoryActionState, jobHistoryActiveFilters, jobHistoryArgs, jobHistoryColumns, jobHistoryLimits,
  jobHistoryDetailsSchema, jobTimeText, qualifiedJobId, type JobHistoryDetails, type JobHistoryRow
} from '../src/shared/bigquery/history'
import { jobsByProject, jobsUnavailableText } from '../src/shared/bigquery/jobs'
import { isPerimeterRefusal, isPermissionRefusal, perimeterOpening } from '../src/shared/bigquery/errors'
import { optionsAllow } from '../src/shared/ipc/methods'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { documentProvider } from '../src/renderer/src/documents'
import { Facts, formatJobError } from '../src/renderer/src/bigquery/JobHistory'
import { actionKeys, cancelNotice, jobHistoryPendingMs, jobHistoryText, noticeKey } from '../src/renderer/src/bigquery/JobHistoryService'
import { argsFor } from '../src/renderer/src/menus/targets'
import { costPromptText } from '../src/renderer/src/services/bigquery-cost-prompt'
import type { LiveGrid, LiveGridSnapshot } from '../src/renderer/src/live/LiveGrid'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { ConnectionInfo } from '../src/shared/contracts'
import { descriptor, summaryOf } from './fixtures/results'
import { fakeDocument, FakeElement } from './fixtures/elements'
import { readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const row = (patch: Partial<JobHistoryRow> = {}): JobHistoryRow => ({ jobId: 'job_1', location: 'US', state: 'done', type: 'query', mine: true, hidden: false, children: 0, ...patch })

describe('Job History rules', () => {
  it('let main forward a live source only on the engines it serves', () => {
    expect(optionsAllow('live.subscribe', 'bigquery', { source: 'bigquery.jobs' })).toBe(true)
    expect(optionsAllow('live.subscribe', 'sqlserver', { source: 'activity' })).toBe(true)
    expect(optionsAllow('live.subscribe', 'bigquery', { source: 'activity' })).toBe(false)
    expect(optionsAllow('live.subscribe', 'sqlserver', { source: 'bigquery.jobs' })).toBe(false)
    // Object Explorer's BigQuery chip is BigQuery's alone.
    expect(optionsAllow('live.subscribe', 'bigquery', { source: 'bigquery.explorer' })).toBe(true)
    expect(optionsAllow('live.subscribe', 'sqlserver', { source: 'bigquery.explorer' })).toBe(false)
    expect(optionsAllow('live.subscribe', 'bigquery', { source: 'nope' })).toBe(false)
  })
  it('names jobs as BigQuery does and copies the console link as text', () => {
    expect(qualifiedJobId('varia-alpha', 'job_1', 'EU')).toBe('varia-alpha:EU.job_1')
    expect(qualifiedJobId('varia-alpha', 'job_1')).toBe('varia-alpha:job_1')
    expect(consoleJobLink('varia-alpha', 'job_1', 'EU')).toBe('https://console.cloud.google.com/bigquery?project=varia-alpha&j=bq%3AEU%3Ajob_1&page=queryresults')
    expect(consoleJobLink('varia-alpha', 'job_1')).toContain('j=bq%3AUS%3Ajob_1')
  })
  it('send only the filters that apply, always within the source\'s schema', () => {
    expect(jobHistoryArgs(defaultJobHistoryFilters, [], true)).toEqual({ scope: 'mine', hours: 24, prices: true })
    const busy = jobHistoryArgs({
      scope: 'all', custom: { from: 1, to: 2 }, states: ['running', 'running', 'failed'], types: ['query', 'load', 'extract', 'copy'], statements: Array.from({ length: 20 }, (_, index) => `S_${String.fromCharCode(65 + index)}`),
      varia: true, jobs: Array.from({ length: 70 }, (_, index) => ({ jobId: `j_${index}` }))
    }, [{ jobId: 'a' }, { jobId: 'b' }, { jobId: 'c' }, { jobId: 'd' }, { jobId: 'e' }, { jobId: 'a' }], false)
    expect(busy).toMatchObject({ scope: 'all', from: 1, to: 2, states: ['running', 'failed'], varia: true, prices: false })
    expect(busy).not.toHaveProperty('types')
    expect(busy).not.toHaveProperty('hours')
    expect(busy.statements).toHaveLength(jobHistoryLimits.statements)
    expect(busy.jobs).toHaveLength(jobHistoryLimits.pinned)
    expect(busy.expand?.map(job => job.jobId)).toEqual(['b', 'c', 'd', 'e'])
    expect(liveArgsSchemas['bigquery.jobs'].safeParse(busy).success).toBe(true)
    expect(liveArgsSchemas['bigquery.jobs'].safeParse({ scope: 'mine', varia: false }).success).toBe(false)
    expect(jobHistoryActiveFilters(defaultJobHistoryFilters)).toBe(0)
    expect(jobHistoryActiveFilters({ ...defaultJobHistoryFilters, hours: 1, states: ['failed'], varia: true })).toBe(3)
  })
  it("read the statement filter's text and keep a custom range within BigQuery's retention and 14 days", () => {
    expect(parseStatements('select, merge;CREATE_TABLE_AS_SELECT  select bad-one 1x')).toEqual(['SELECT', 'MERGE', 'CREATE_TABLE_AS_SELECT'])
    expect(parseStatements(Array.from({ length: 30 }, (_, index) => 'S_' + String.fromCharCode(65 + index % 26) + (index >= 26 ? 'X' : '')).join(' '))).toHaveLength(jobHistoryLimits.statements)
    const now = 200 * 86_400_000, day = 86_400_000
    expect(customRange(now - day, now, now)).toEqual({ from: now - day, to: now })
    expect(customRange(now - 190 * day, now - 170 * day, now)).toEqual({ from: now - 180 * day, to: now - 170 * day })
    expect(customRange(now - 400 * day, now - 100 * day, now)).toBeUndefined()
    expect(customRange(now - 15 * day, now, now)).toBeUndefined()
    expect(customRange(now - 14 * day, now, now)).toEqual({ from: now - 14 * day, to: now })
    // Moving one edge past 14 days carries the other with it, anywhere in the retention.
    expect(moveCustomRange({ from: now - day, to: now }, 'from', now - 100 * day, now)).toEqual({ from: now - 100 * day, to: now - 86 * day })
    expect(moveCustomRange({ from: now - 100 * day, to: now - 99 * day }, 'to', now, now)).toEqual({ from: now - 14 * day, to: now })
    expect(moveCustomRange({ from: now - 3 * day, to: now }, 'from', now - 2 * day, now)).toEqual({ from: now - 2 * day, to: now })
    expect(moveCustomRange({ from: now - day, to: now }, 'from', Number.NaN, now)).toBeUndefined()
    // A start before the retention starts at its edge; an edge moved past the other keeps the range's length.
    expect(moveCustomRange({ from: now - day, to: now }, 'from', now - 179 * day, now)).toEqual({ from: now - 179 * day, to: now - 165 * day })
    expect(moveCustomRange({ from: now - day, to: now }, 'from', now - 400 * day, now)).toEqual({ from: now - 180 * day, to: now - 166 * day })
    expect(moveCustomRange({ from: now - 10 * day, to: now - 8 * day }, 'from', now - 5 * day, now)).toEqual({ from: now - 5 * day, to: now - 3 * day })
    expect(moveCustomRange({ from: now - 10 * day, to: now - 8 * day }, 'to', now - 12 * day, now)).toEqual({ from: now - 14 * day, to: now - 12 * day })
    // An end before the retention holds no job: refused, and the field keeps the range that applies.
    expect(moveCustomRange({ from: now - 10 * day, to: now - 8 * day }, 'to', now - 181 * day, now)).toBeUndefined()
    expect(liveArgsSchemas['bigquery.jobs'].safeParse({ scope: 'mine', from: now - 15 * day, to: now }).success).toBe(false)
    expect(jobHistoryRanges.map(range => range.hours)).toEqual([1, 24, 168, 336])
    expect(liveArgsSchemas['bigquery.jobs'].safeParse({ scope: 'mine', hours: 720 }).success).toBe(false)
    expect(customRange(now, now - day, now)).toBeUndefined()
    expect(customRange(Number.NaN, now, now)).toBeUndefined()
    expect(liveArgsSchemas['bigquery.jobs'].safeParse(jobHistoryArgs({ ...defaultJobHistoryFilters, custom: customRange(now - 186 * day, now - 172 * day, now)! }, [], true)).success).toBe(true)
  })
  it('say how far a range still loading has come, and when it holds more than the view keeps', () => {
    const base = { held: 1200, more: false, loading: true, unreachable: '', open: 0, progress: 40, reached: 5 }
    expect(jobHistoryStatusParts(base, () => 'Nov 20')).toEqual(['1,200 jobs', 'loading, back to Nov 20 (40% of the range)'])
    expect(jobHistoryStatusParts({ ...base, reached: 0 }, () => 'x')).toEqual(['1,200 jobs', 'still loading'])
    expect(jobHistoryStatusParts({ ...base, held: 35_000, loading: false, progress: 100, more: true, open: 1, unreachable: 'EU' }, () => 'x'))
      .toEqual(['35,000 jobs', '1 running or pending', 'the range holds more than 35,000 jobs: choose a shorter one', 'not read from EU'])
  })
  it('offer each action only where it applies, saying why not', () => {
    expect(jobHistoryActionState('openResults', row(), {})).toEqual({ enabled: true })
    expect(jobHistoryActionState('openResults', row({ mine: false }), {}).reason).toBe('Only the job\'s creator can read its result table.')
    expect(jobHistoryActionState('openResults', row({ state: 'running' }), {}).enabled).toBe(false)
    expect(jobHistoryActionState('openResults', row({ state: 'failed' }), {}).enabled).toBe(false)
    expect(jobHistoryActionState('openResults', row({ type: 'load' }), {}).enabled).toBe(false)
    expect(jobHistoryActionState('reattach', row({ state: 'running' }), {})).toEqual({ enabled: true })
    expect(jobHistoryActionState('reattach', row({ state: 'running', parentJobId: 'script_1' }), {}).enabled).toBe(false)
    expect(jobHistoryActionState('reattach', row(), {}).reason).toBe('The job has finished: Open Results instead.')
    expect(jobHistoryActionState('openSql', row({ mine: false, hidden: true }), {}).reason).toBe('BigQuery hides this job\'s details.')
    expect(jobHistoryActionState('openSql', row({ mine: false }), { get: 'refused' })).toEqual({ enabled: false, reason: 'refused' })
    expect(jobHistoryActionState('openSql', row({ parentJobId: 'script_1' }), {}).enabled).toBe(true)
    expect(jobHistoryActionState('rerun', row({ parentJobId: 'script_1' }), {}).enabled).toBe(false)
    expect(jobHistoryActionState('cancel', row(), {}).enabled).toBe(false)
    expect(jobHistoryActionState('cancel', row({ state: 'pending', mine: false }), {})).toEqual({ enabled: true })
    expect(jobHistoryActionState('cancel', row({ state: 'running', mine: false }), { cancel: 'no' })).toEqual({ enabled: false, reason: 'no' })
    expect(jobHistoryActionState('cancel', row({ state: 'running' }), { cancel: 'no' }).enabled).toBe(true)
  })
  it('ask before cancelling, naming the job, its user and its age', () => {
    expect(cancelQuestion(row({ mine: false, user: 'ana@example.com' }), '12 minutes ago')).toBe('Cancel job job_1 started by ana@example.com 12 minutes ago?')
    expect(cancelQuestion(row(), '7 minutes ago')).toBe('Cancel job job_1, started 7 minutes ago?')
    expect(cancelQuestion(row())).toBe('Cancel job job_1?')
    expect(cancelQuestion(row({ mine: false }))).toBe('Cancel job job_1 started by another user?')
    expect(cancelQuestion(row({ jobId: 'x'.repeat(50) }))).toBe(`Cancel job ${'x'.repeat(39)}…?`)
    expect([agoText(0, 500), agoText(0, 30_000), agoText(0, 60_000), agoText(0, 720_000), agoText(0, 3_600_000), agoText(0, 3 * 86_400_000)])
      .toEqual(['just now', '30 seconds ago', '1 minute ago', '12 minutes ago', '1 hour ago', '3 days ago'])
  })
  it('ask before a Re-run that may change table data or runs another user\'s job, naming it; the cost prompt names it too', () => {
    expect(rerunAsks(row({ statement: 'SELECT' }))).toBe(false)
    // Anything but a SELECT asks: DML, DDL that drops or replaces a table, a script, and a statement BigQuery did not name.
    expect(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE_TABLE', 'SCRIPT', 'DROP_TABLE', 'CREATE_TABLE_AS_SELECT', 'ALTER_TABLE'].every(statement => rerunAsks(row({ statement })))).toBe(true)
    expect(rerunAsks(row({ statement: undefined }))).toBe(true)
    expect(rerunQuestion(row({ statement: 'DROP_TABLE' }))).toBe('Re-run job job_1? Its DROP_TABLE may change tables or data again.')
    expect(rerunQuestion(row({ statement: undefined }))).toBe('Re-run job job_1? BigQuery did not say what kind of statement it is.')
    expect(rerunAsks(row({ statement: 'SELECT', mine: false }))).toBe(true)
    expect(rerunQuestion(row({ statement: 'DELETE' }), '2 hours ago')).toBe('Re-run job job_1, started 2 hours ago? Its DELETE changes table data again.')
    expect(rerunQuestion(row({ statement: 'SCRIPT', mine: false, user: 'ana@example.com' }))).toBe('Re-run job job_1 started by ana@example.com? It is a script, which may change table data. It runs as you.')
    const request = { prompt: { kind: 'threshold' as const, bytes: 2 ** 40 }, connection: 'acme', thresholdBytes: 2 ** 30, prices: true }
    expect(costPromptText({ ...request, rerunOf: 'job_1' })).toMatchObject({ title: 'Re-run this job?', sentence: expect.stringMatching(/^Re-running job job_1 will process 1\.00 TiB/) })
    expect(costPromptText(request).title).toBe('Run this query?')
    expect(costPromptText({ prompt: { kind: 'incomplete', bytes: 0, reason: 'script' }, connection: 'acme', thresholdBytes: 1, prices: false, rerunOf: 'job_1' }).sentence).toMatch(/^The estimate for re-running job job_1, 0 B, may be low/)
  })
  it('group records without a tab by project for Show in Job History, 64 jobs a project at most', () => {
    const records = [...Array.from({ length: 70 }, (_, index) => ({ jobId: `a_${index}`, project: 'varia-alpha', location: 'US' })), { jobId: 'b_1', project: 'varia-beta' }]
    const show = jobsByProject(records)
    expect(show.map(item => [item.project, item.jobs.length])).toEqual([['varia-alpha', 64], ['varia-beta', 1]])
    expect(show[1].jobs).toEqual([{ jobId: 'b_1' }])
    // With the saved connections and the connected projects: a connected project needs none; another takes the newest of
    // its records' connections that still exists; one with none says why.
    const owned = [
      { jobId: 'c_1', project: 'varia-gamma', profileId: 'p-old', createdAt: 1 }, { jobId: 'c_2', project: 'varia-gamma', profileId: 'p-new', createdAt: 2 },
      { jobId: 'c_3', project: 'varia-gamma', profileId: 'p-gone', createdAt: 3 }, { jobId: 'd_1', project: 'varia-delta', profileId: 'p-gone', createdAt: 1 },
      { jobId: 'e_1', project: 'varia-alpha', profileId: 'p-new', createdAt: 1 }
    ]
    const profiles = new Map([['p-old', 'varia-gamma'], ['p-new', 'varia-gamma']])
    expect(jobsByProject(owned, profiles, new Set(['varia-alpha'])).map(({ jobs: _jobs, ...rest }) => rest)).toEqual([
      { project: 'varia-gamma', profileId: 'p-new' }, { project: 'varia-delta', unavailable: jobsUnavailableText('varia-delta') }, { project: 'varia-alpha' }
    ])
    // A saved connection since edited to another project would open the wrong project's history: the older one is used.
    expect(jobsByProject(owned, new Map([['p-old', 'varia-gamma'], ['p-new', 'varia-omega']]))[0]).toMatchObject({ project: 'varia-gamma', profileId: 'p-old' })
    // Saved connections that could not be read say so rather than that they were removed.
    expect(jobsByProject(owned, null)[1]).toMatchObject({ project: 'varia-delta', unavailable: jobsUnavailableText('varia-delta', true) })
    expect(jobsUnavailableText('varia-delta', true)).toMatch(/^Varia could not read the saved connections/)
  })
  it('keep every action offered while a job\'s cells are read, and none once the connection is gone', () => {
    const pending = { ...row({ state: 'done', type: 'other', mine: false }), pending: true as const }
    expect(actionKeys(pending, {}, [], true)).toEqual({ selected: true, openResults: true, reattach: true, openSql: true, rerun: true, cancel: true, viewPlan: true })
    expect(actionKeys(row({ state: 'running' }), {}, ['job_1'], true)).toMatchObject({ reattach: true, cancel: false, openResults: false })
    expect(actionKeys(row(), {}, [], false)).toEqual({ selected: false, openResults: false, reattach: false, openSql: false, rerun: false, cancel: false, viewPlan: false })
    expect(cancelNotice(row(), { ok: true, value: { cancelled: true, state: 'running' } })).toEqual({ tone: 'info', text: jobHistoryText.cancelSent('job_1') })
    expect(cancelNotice(row(), { ok: true, value: { cancelled: true, state: 'done' } })).toEqual({ tone: 'info', text: jobHistoryText.cancelDone('job_1') })
    expect(cancelNotice(row(), { ok: true, value: { cancelled: true, state: 'cancelled' } })).toEqual({ tone: 'info', text: jobHistoryText.cancelled('job_1') })
    expect(cancelNotice(row({ mine: false }), { ok: false, error: 'No.', code: 'PERMISSION_DENIED' }).text).toBe(jobHistoryText.cancelDenied('No.'))
    // VPC Service Controls' refusal is no missing permission: its text stands without the bigquery.jobs.update advice.
    const fenced = `${perimeterOpening}: the organization's service perimeter does not allow it from this network or account.`
    expect(cancelNotice(row({ mine: false }), { ok: false, error: fenced, code: 'PERMISSION_DENIED' }).text).toBe(jobHistoryText.cancelFailed(fenced))
  })
  it('tells VPC Service Controls refusals apart by the opening the backend gives it', () => {
    const backend = readFileSync('backend/Varia.Backend/BigQuery/BigQueryErrors.cs', 'utf8')
    expect(backend).toContain(`PerimeterOpening = "${perimeterOpening}"`)
    expect(isPerimeterRefusal('PERMISSION_DENIED', `${perimeterOpening}: …`)).toBe(true)
    expect(isPermissionRefusal('PERMISSION_DENIED', `${perimeterOpening}: …`)).toBe(false)
    expect(isPerimeterRefusal('QUOTA', `${perimeterOpening}: …`)).toBe(false)
    expect(isPermissionRefusal('PERMISSION_DENIED', 'The account lacks the bigquery.jobs.get permission.')).toBe(true)
    expect(isPermissionRefusal('NOT_FOUND', 'Not found.')).toBe(false)
  })
  it('hold the same bounds as the backend\'s BigQueryJobHistory', () => {
    const backend = readFileSync('backend/Varia.Backend/BigQuery/BigQueryJobHistory.cs', 'utf8')
    const constant = (name: string) => Number(new RegExp(`\\b${name} = ([\\d_]+)`).exec(backend)?.[1].replaceAll('_', ''))
    const names = { jobs: 'MaxJobs', pageJobs: 'PageJobs', previewChars: 'PreviewChars', retentionDays: 'RetentionDays', children: 'Children', expanded: 'Expanded', pinned: 'Pinned',
      statements: 'Statements', statementChars: 'StatementChars', errorChars: 'ErrorChars', overlapMs: 'OverlapMs' } as const
    for (const [key, name] of Object.entries(names)) expect(constant(name), name).toBe(jobHistoryLimits[key as keyof typeof names])
    expect(backend).toContain('ResponseBytes = 10 * 1024 * 1024')
    expect(jobHistoryLimits.responseBytes).toBe(10 * 1024 * 1024)
    // A children error past the schema's bound would cost main's check of the whole bigquery.jobs.get answer.
    expect(constant('ChildrenErrorChars')).toBe(jobHistoryDetailsSchema.shape.childrenError.unwrap().maxLength)
  })
  it('treat a Job History document as BigQuery\'s', () => {
    expect(documentProvider({ kind: 'bigQueryJobs' })).toBe('bigquery')
  })
})

const bigQueryInfo = (id: string): ConnectionInfo => ({ id, server: 'varia-alpha', database: '', serverVersion: 'BigQuery', providerId: 'bigquery', generation: 1 })
const options = (project = 'varia-alpha') => ({ provider: 'bigquery' as const, project, authentication: 'gcloud' as const })

/** A LiveGrid stand-in whose active row is one job: its cells in the probe's column order. */
class FakeGrid extends SnapshotStore<LiveGridSnapshot> {
  /** The active row moved to one the grid has not read yet, as right after a press. */
  unread() { this.publish({ ...this.getSnapshot(), activeKey: undefined }) }
  /** `others`: further rows by index, which a menu may be opened on while row 0 stays active. */
  select(cells: Partial<Record<(typeof jobHistoryColumns)[number]['id'], string>> | undefined, others: Record<number, Partial<Record<(typeof jobHistoryColumns)[number]['id'], string>>> = {}) {
    if (!cells) { this.publish({ newRows: 0, following: true, lost: false } as unknown as LiveGridSnapshot); return }
    const textOf = (row: Partial<Record<(typeof jobHistoryColumns)[number]['id'], string>>) => jobHistoryColumns.map(column => row[column.id] ?? '')
    const text = textOf(cells)
    const handle = { getWindow: async (first: number) => { const row = first === 0 ? text : others[first] ? textOf(others[first]) : undefined; return row ? { first, count: 1, colStart: 0, colEnd: row.length, text: row, flags: new Uint8Array(row.length) } : { first, count: 0, colStart: 0, colEnd: 0, text: [], flags: new Uint8Array(0) } } }
    this.publish({ newRows: 0, following: true, lost: false, activeKey: cells.job, selection: { entry: 'live', active: { row: 0, col: 0 }, anchor: { row: 0, col: 0 }, blocks: [] }, table: { handle } } as unknown as LiveGridSnapshot)
  }
}
const cells = (patch: Partial<Record<(typeof jobHistoryColumns)[number]['id'], string>> = {}) =>
  ({ state: 'Done', jobId: 'job_1', type: 'Query', statement: 'SELECT', user: 'ana@example.com', created: '2026-11-21 10:00:00', location: 'US', job: 'job_1', mine: '1', hidden: '0', children: '0', ...patch })

const details = (patch: Partial<JobHistoryDetails['job']> = {}): JobHistoryDetails => ({
  job: { jobId: 'job_1', project: 'varia-alpha', location: 'US', state: 'done', type: 'query', sql: 'SELECT 42', labels: [], varia: false, hidden: false, ...patch }, children: []
})

it('writes a job\'s times and slot time in the details as the grid writes them', () => {
  const at = new Date(2026, 11, 3, 0, 2, 4).getTime()
  expect(jobTimeText(at)).toBe('2026-12-03 00:02:04')
  const text = renderToStaticMarkup(createElement(Facts, { details: details({ created: at, started: at, ended: at + 60_000, slotMs: 122_000 }), prices: true }))
  for (const fact of ['<dt>Created</dt><dd>2026-12-03 00:02:04</dd>', '<dt>Ended</dt><dd>2026-12-03 00:03:04</dd>', '<dt>Slot time</dt><dd>2 min 2 s</dd>']) expect(text).toContain(fact)
})

/** The notifications of the last `history()`, and what one of its documents last said there. */
let shown: ReturnType<typeof workbenchFixture>['notifications']
const notice = (id: string) => {
  const toast = shown.getSnapshot().visible.find(item => item.key === noticeKey(id))
  return toast && { tone: toast.severity, text: toast.message, ...toast.report?.code ? { code: toast.report.code } : {} }
}

function history(settings: Record<string, unknown> = {}) {
  const fixture = workbenchFixture({ settings })
  shown = fixture.notifications
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connections.add(bigQueryInfo('bq1'), options())
  const handle = () => fixture.live.handles.at(-1) as FakeLiveHandle
  const grid = new FakeGrid({ newRows: 0, following: true, lost: false } as unknown as LiveGridSnapshot)
  return { ...fixture, handle, grid, service: fixture.jobHistory }
}

describe('Job History documents', () => {
  const own = { connectionId: 'bq1', jobId: 'job_1', project: 'varia-alpha', location: 'US' }
  it('opens only the verified top-level job in My jobs, even with an All users document', async () => {
    const { service, api, handle, documents } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    service.setText(id, 'old filter')
    documents.newQuery()
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    expect(api.bigQueryJob).toHaveBeenCalledExactlyOnceWith({ connectionId: 'bq1', jobId: 'job_1', location: 'US' })
    expect(handle().args.at(-1)).toMatchObject({ scope: 'mine', jobs: [{ jobId: 'job_1', location: 'US' }] })
    expect(documents.active?.id).toBe(id)
    expect(service.get(id)).toMatchObject({ detailsOpen: true, text: '', expanded: [], selected: { jobId: 'job_1', mine: true },
      details: { jobId: 'job_1', loading: false, value: { job: { location: 'US' } } } })
  })

  it.each(['cancel', 'rerun'] as const)('drops an unanswered %s for another job only when the run link takes over the document', async action => {
    const { service, grid, api, documents } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ job: 'other_job', jobId: 'other_job', mine: '0', state: action === 'cancel' ? 'Running' : 'Done' }))
    if (action === 'cancel') await service.requestCancel(id)
    else await service.openSql(id, true)
    expect(service.get(id)?.confirm).toMatchObject({ action, job: { jobId: 'other_job' } })
    documents.newQuery()
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details() })
    expect(await service.openOwnJob(own, () => true)).toBe(false)
    expect(service.get(id)?.confirm).toMatchObject({ action, job: { jobId: 'other_job' } })

    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    expect(service.get(id)?.selected?.jobId).toBe(own.jobId)
    expect(service.get(id)?.confirm).toBeUndefined()
    service.answerConfirm(id, true)
    expect(api.bigQueryCancelJob).not.toHaveBeenCalled()
    expect(api.bigQueryJob).toHaveBeenCalledTimes(2)
  })

  it('never replaces newer navigation or filters while a job detail lookup is pending', async () => {
    const { service, api, documents } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    service.setText(id, 'my filter')
    const source = documents.newQuery().id
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    const opening = service.openOwnJob(own, () => true)
    documents.activate(id)
    documents.activate(source)
    expect(await opening).toBe(false)
    expect(documents.active?.id).toBe(source)
    expect(service.get(id)).toMatchObject({ text: 'my filter', filters: { scope: 'all' }, detailsOpen: false })
  })

  it('does not reopen a closed inactive history tab when a run lookup settles', async () => {
    const { service, api, documents, live } = history()
    const id = service.open('bq1')
    const source = documents.newQuery().id
    let answer!: (value: { ok: true; value: JobHistoryDetails }) => void
    api.bigQueryJob.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const opening = service.openOwnJob(own, () => true)
    await documents.close(id)
    answer({ ok: true, value: details({ referenceVerified: true }) })
    expect(await opening).toBe(false)
    expect(documents.active?.id).toBe(source)
    expect(service.getSnapshot().documents).toEqual({})
    expect(live.open).toHaveBeenCalledOnce()
  })

  it('discards a stale All users grid read started synchronously during run link activation', async () => {
    const { service, grid, api, documents } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    documents.newQuery()
    grid.select(cells({ job: 'other_job', mine: '0' }))
    const stop = documents.subscribe(() => {
      if (documents.active?.id !== id) return
      stop()
      service.attachGrid(id, grid as unknown as LiveGrid)
    })
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    await settled()
    expect(service.grid(id)).toBe(grid)
    expect(service.get(id)?.selected).toMatchObject({ jobId: own.jobId, mine: true })
    expect(api.bigQueryJob).toHaveBeenCalledOnce()
  })

  it('keeps a pinned execution on delayed grid mount without requesting details for stale All users rows', async () => {
    const { service, grid, api, documents } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    documents.newQuery()
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    service.attachGrid(id, grid as unknown as LiveGrid)
    expect(service.get(id)?.selected?.jobId).toBe(own.jobId)
    grid.select(cells({ job: 'other_job', mine: '0' }))
    await Promise.resolve()
    grid.select(cells({ location: 'EU' }))
    await Promise.resolve()
    grid.select(cells({ statement: 'SCRIPT' }))
    await Promise.resolve()
    grid.select(cells({ children: '1' }))
    await Promise.resolve()
    grid.select(cells({ hidden: '1' }))
    await Promise.resolve()
    expect(service.get(id)?.selected).toMatchObject({ jobId: own.jobId, mine: true, location: 'US' })
    expect(service.get(id)?.selected?.user).toBeUndefined()
    grid.select(cells())
    await Promise.resolve()
    expect(service.get(id)?.selected).toMatchObject({ jobId: own.jobId, user: 'ana@example.com' })
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)
  })

  it('keeps View job pinned while Details is closed, reopened or remounted over a stale All users page', async () => {
    const { service, grid, api, documents, commands, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    const id = service.open('bq1')
    service.setScope(id, 'all')
    service.attachGrid(id, grid as unknown as LiveGrid)
    const stale = cells({ job: 'other', jobId: 'other', mine: '0' })
    grid.select(stale)
    documents.newQuery()
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT' }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    service.closeDetails(id)
    service.attachGrid(id, undefined)
    service.attachGrid(id, grid as unknown as LiveGrid)
    service.update(id, current => ({ ...current, varia: true }))
    grid.select(cells()) // a matching row read superseded before it resolves
    grid.select(stale, { 1: cells({ location: 'EU' }) })
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: own.jobId, mine: true, location: 'US' })
    expect(service.get(id)?.selected?.user).toBeUndefined()
    expect(service.gridMenuTarget(id, 0)).toBeNull() // right-click on the stale active row
    expect(service.gridMenuTarget(id)).toBeNull() // context-menu key
    await service.openSql(id, true, 0)
    const pressed = service.gridMenuTarget(id, 1)!
    await commands.execute('bigquery.rerunJob', argsFor(pressed), 'menu')
    expect(service.get(id)?.confirm).toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
    expect(documents.active?.id).toBe(id)
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)

    await commands.execute('bigquery.jobDetails', { tabId: id }, 'keybinding')
    expect(api.bigQueryJob).toHaveBeenCalledTimes(2)
    expect(api.bigQueryJob).toHaveBeenLastCalledWith({ connectionId: 'bq1', jobId: own.jobId, location: 'US' })
    grid.select(stale)
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe(own.jobId)
    expect(api.bigQueryJob).toHaveBeenCalledTimes(2)
    grid.select(cells())
    await settled()
    expect(service.get(id)?.selected?.user).toBe('ana@example.com')
    expect(service.gridMenuTarget(id)).toEqual({ kind: 'jobHistory', tabId: id })
    expect(service.gridMenuTarget(id, 0)).toEqual(service.gridMenuTarget(id))

    service.closeDetails(id)
    service.clearFilters(id)
    grid.select(cells({ job: 'different' }))
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe('different')
  })

  it('retains the verified DML confirmation and ignores pressed-row reads after unpinning', async () => {
    const { service, grid, api, documents, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'MERGE' }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    const id = documents.active!.id
    service.closeDetails(id)
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ statement: 'SELECT' }))
    await settled()
    expect(service.gridMenuTarget(id)).toBeNull()
    expect(service.get(id)?.selected?.statement).toBe('MERGE')
    const write = cells({ statement: 'MERGE' })
    grid.select(write, { 1: write })
    await settled()
    expect(service.gridMenuTarget(id, 0)).toEqual({ kind: 'jobHistory', tabId: id })
    await service.openSql(id, true)
    expect(service.get(id)?.confirm).toMatchObject({ action: 'rerun', job: { statement: 'MERGE' } })
    service.answerConfirm(id, false)
    const pending = service.openSql(id, true, 1)
    service.open('bq1', [{ jobId: own.jobId, location: own.location }]) // Messages takes over the same job
    await pending
    expect(service.get(id)?.confirm).toBeUndefined()
    expect(service.get(id)?.runPin).toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)
  })

  it.each(['Messages', 'Clear filters'])('drops a pending SELECT action when %s takes over a run pin', async takeover => {
    const { service, grid, api, documents, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    const restore = vi.spyOn(queries, 'restoreJobs').mockImplementation(() => undefined)
    const value = details({ referenceVerified: true, statement: 'SELECT' })
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    const id = documents.active!.id
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    // A failed refresh leaves the verified row available but the action needs its own jobs.get.
    service.closeDetails(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: false, code: 'BACKEND_ERROR', error: 'Refresh failed.' })
    await service.toggleDetails(id)
    let answer!: (value: { ok: true; value: JobHistoryDetails }) => void
    api.bigQueryJob.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const pending = takeover === 'Messages' ? service.openSql(id, true) : service.attach(id, 'openResults')
    await settled()
    expect(api.bigQueryJob).toHaveBeenCalledTimes(3)
    if (takeover === 'Messages') service.open('bq1', [{ jobId: own.jobId, location: own.location }])
    else service.clearFilters(id)
    expect(service.get(id)?.runPin).toBeUndefined()
    answer({ ok: true, value })
    await pending
    expect(documents.active?.id).toBe(id)
    expect(execute).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
  })

  it('retires an unanswered Re-run prompt only when the run pin is released', async () => {
    const { service, api, documents, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'MERGE' }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    const id = documents.active!.id
    await service.openSql(id, true)
    service.update(id, current => ({ ...current, varia: true }))
    expect(service.get(id)?.confirm?.action).toBe('rerun')
    service.clearFilters(id)
    expect(service.get(id)?.confirm).toBeUndefined()
    service.answerConfirm(id, true)
    expect(api.bigQueryJob).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([{ jobId: 'wrong' }, { referenceVerified: undefined }, { location: 'EU' }, { project: 'other' },
    { statement: 'MERGE' }, { parentJobId: 'script' }])('rejects a different job when refreshing a run link (%j)', async mismatch => {
    const { service, api, documents, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    const restore = vi.spyOn(queries, 'restoreJobs').mockImplementation(() => undefined)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT' }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    const id = documents.active!.id
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT', ...mismatch }) })
    service.closeDetails(id)
    await service.toggleDetails(id)
    expect(service.get(id)?.details?.value).toBeUndefined()
    expect(service.get(id)?.details?.error?.message).toContain('no longer match')
    await service.openSql(id, true)
    await service.attach(id, 'openResults')
    expect(api.bigQueryJob).toHaveBeenCalledTimes(4)
    expect(notice(id)?.text).toContain('no longer match')
    expect(documents.active?.id).toBe(id)
    expect(execute).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()

    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT' }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    expect(service.get(id)?.details?.value?.job.jobId).toBe(own.jobId)
    expect(notice(id)).toBeUndefined()
  })

  it('verifies the first job lookup against the executed statement before enabling Re-run', async () => {
    const { service, api, documents } = history()
    const active = documents.active?.id
    const write = { ...own, statement: 'MERGE' }
    for (const statement of ['SELECT', 'INSERT', undefined]) {
      api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement }) })
      expect(await service.openOwnJob(write, () => true)).toBe(false)
      expect(documents.active?.id).toBe(active)
    }
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'MERGE' }) })
    expect(await service.openOwnJob(write, () => true)).toBe(true)
    await service.openSql(documents.active!.id, true)
    expect(service.get(documents.active!.id)?.confirm?.job.statement).toBe('MERGE')
  })

  it('keeps Re-run confirmation if the verified job did not provide a statement type', async () => {
    const { service, grid, api, documents } = history()
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    expect(await service.openOwnJob(own, () => true)).toBe(true)
    const id = documents.active!.id
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ statement: 'SELECT' }))
    await settled()
    await service.openSql(id, true)
    expect(service.get(id)?.confirm?.action).toBe('rerun')
  })

  it('accepts only the exact script or child relationship and keeps child restrictions on the selected row', async () => {
    const { service, api, documents } = history()
    const child = { ...own, parentJobId: 'script_1' }
    for (const patch of [{ parentJobId: 'script_2' }, { parentJobId: undefined }, { statement: 'SCRIPT' }, { statement: 'UPDATE' }]) {
      api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT', parentJobId: child.parentJobId, ...patch }) })
      expect(await service.openOwnJob(child, () => true)).toBe(false)
    }
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT', parentJobId: child.parentJobId }) })
    expect(await service.openOwnJob(child, () => true)).toBe(true)
    const id = documents.active!.id
    expect(service.get(id)?.selected).toMatchObject({ jobId: child.jobId, parentJobId: child.parentJobId })
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SCRIPT', childCount: 2, jobId: child.parentJobId }) })
    expect(await service.openOwnJob({ ...own, jobId: child.parentJobId, script: true }, () => true)).toBe(true)
    expect(service.get(id)?.selected).toMatchObject({ jobId: child.parentJobId, children: 2 })
  })

  it('offers expansion for a verified script with listed statements but no reported child count', async () => {
    const { service, api, documents, grid, handle } = history()
    const parent = details({ referenceVerified: true, statement: 'SCRIPT' })
    const child = { jobId: 'child', state: 'done' as const, statement: 'SELECT', hidden: false }
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: { ...parent, children: [child] } })
    expect(await service.openOwnJob({ ...own, script: true }, () => true)).toBe(true)
    const id = documents.active!.id
    expect(service.canToggleStatements(id)).toBe(true)
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ statement: 'SCRIPT', children: '0' }))
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ children: 0, user: 'ana@example.com' })
    expect(service.canToggleStatements(id)).toBe(true)
    const script = { jobId: own.jobId, location: own.location }
    service.toggleExpanded(id, script)
    expect(handle().args.at(-1)).toMatchObject({ expand: [script] })
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: parent })
    await service.loadDetails(id)
    expect(service.canToggleStatements(id)).toBe(true) // Hide remains available
    service.toggleExpanded(id, script)
    expect(service.canToggleStatements(id)).toBe(false)
  })

  it('follows a verified script into an expanded statement and back without selecting stale rows', async () => {
    const { service, grid, api, documents } = history()
    const script = { jobId: own.jobId, location: own.location }
    const parent = details({ referenceVerified: true, statement: 'SCRIPT', childCount: 1 })
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: parent })
    expect(await service.openOwnJob({ ...own, script: true }, () => true)).toBe(true)
    const id = documents.active!.id
    service.attachGrid(id, grid as unknown as LiveGrid)
    const child = cells({ job: 'child', jobId: '    ↳ child', parent: script.jobId })
    grid.select(child)
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe(script.jobId)
    service.toggleExpanded(id, script)
    for (const patch of [{ mine: '0' }, { location: 'EU' }, { parent: 'other' }, { parent: '' }, { hidden: '1' }, { statement: 'SCRIPT' }]) {
      grid.select({ ...child, ...patch })
      await Promise.resolve()
      expect(service.get(id)?.selected?.jobId).toBe(script.jobId)
    }
    grid.select(child)
    service.toggleExpanded(id, script) // collapse before the row read resolves
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe(script.jobId)
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)

    service.toggleExpanded(id, script)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, jobId: 'child', parentJobId: script.jobId, statement: 'SELECT' }) })
    grid.select(child)
    expect(service.get(id)?.selected?.jobId).toBe(script.jobId)
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: 'child', parentJobId: script.jobId })
    expect(service.get(id)?.details?.value?.job.jobId).toBe('child')
    expect(service.actionState(id, 'rerun').enabled).toBe(false)
    expect(api.bigQueryJob).toHaveBeenLastCalledWith({ connectionId: 'bq1', jobId: 'child', location: 'US' })
    grid.select(cells({ job: 'other', mine: '0' }))
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe('child')
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: parent })
    grid.select(cells({ statement: 'SCRIPT', children: '1' }))
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: script.jobId, children: 1 })
    expect(service.get(id)?.details?.value?.job.jobId).toBe(script.jobId)
    expect(service.actionState(id, 'rerun').enabled).toBe(true)
    expect(api.bigQueryJob).toHaveBeenCalledTimes(3)
  })

  it('keeps a directly pinned child ineligible for Re-run after closing Details and refreshing', async () => {
    const { service, grid, api, documents, queries } = history()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    const parentJobId = 'script_1'
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SELECT', parentJobId }) })
    expect(await service.openOwnJob({ ...own, parentJobId }, () => true)).toBe(true)
    const id = documents.active!.id
    service.attachGrid(id, grid as unknown as LiveGrid)
    service.closeDetails(id)
    for (const parent of ['', 'other', parentJobId]) {
      grid.select(cells({ parent }))
      await settled()
      expect(service.get(id)?.selected?.parentJobId).toBe(parentJobId)
      expect(service.actionState(id, 'rerun').enabled).toBe(false)
    }
    expect(service.get(id)?.selected?.user).toBe('ana@example.com')
    grid.select(cells({ parent: parentJobId }), { 1: cells() })
    await service.openSql(id, true, 1) // stale row without the parent in a multi-selection
    expect(execute).not.toHaveBeenCalled()
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)
    service.clearFilters(id)
    grid.select(cells({ job: 'other' }))
    await settled()
    expect(service.get(id)?.selected?.jobId).toBe('other')
  })

  it.each(['direct', 'expanded'])('rechecks the exact %s child when refreshing Details, Open SQL and Open Results', async link => {
    const { service, api, documents, grid, queries } = history()
    const restore = vi.spyOn(queries, 'restoreJobs').mockImplementation(() => undefined)
    const parent = { jobId: 'script_1', location: own.location }
    const child = { referenceVerified: true as const, jobId: own.jobId, parentJobId: parent.jobId, statement: 'SELECT' }
    const script = details({ referenceVerified: true, jobId: parent.jobId, statement: 'SCRIPT', childCount: 2 })
    const expanded = link === 'expanded'
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: expanded ? script : details(child) })
    expect(await service.openOwnJob(expanded ? { ...own, ...parent, script: true } : { ...own, parentJobId: parent.jobId }, () => true)).toBe(true)
    const id = documents.active!.id
    if (expanded) service.toggleExpanded(id, parent)
    service.closeDetails(id)
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ parent: parent.jobId }))
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: child.jobId, parentJobId: parent.jobId })
    for (const value of [script, details({ ...child, jobId: 'sibling' }), details({ ...child, parentJobId: 'other' }),
      details({ ...child, statement: 'MERGE' }), details({ ...child, childCount: 1 }), details({ ...child, type: 'other' }),
      details({ ...child, referenceVerified: undefined })]) {
      api.bigQueryJob.mockResolvedValueOnce({ ok: true, value })
      await service.loadDetails(id)
      expect(service.get(id)?.details?.error?.message).toContain('no longer match')
    }
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: script })
    await service.openSql(id, false)
    expect(notice(id)?.text).toContain('no longer match')
    shown.dismissByKey(noticeKey(id))
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ ...child, jobId: 'sibling' }) })
    await service.attach(id, 'openResults')
    expect(notice(id)?.text).toContain('no longer match')
    expect(restore).not.toHaveBeenCalled()
    expect(documents.active?.id).toBe(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details(child) })
    await service.toggleDetails(id)
    expect(service.get(id)?.details?.value?.job).toMatchObject(child)
    expect(service.actionState(id, 'rerun').enabled).toBe(false)
  })

  it('rejects a sibling returned for a pressed script child while the parent is selected', async () => {
    const { service, api, documents, grid } = history()
    const script = { jobId: own.jobId, location: own.location }
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SCRIPT', childCount: 2 }) })
    expect(await service.openOwnJob({ ...own, script: true }, () => true)).toBe(true)
    const id = documents.active!.id
    service.attachGrid(id, grid as unknown as LiveGrid)
    service.toggleExpanded(id, script)
    grid.select(cells({ statement: 'SCRIPT', children: '2' }), { 1: cells({ job: 'child', parent: script.jobId }) })
    await settled()
    const pressed = service.gridMenuTarget(id, 1)!
    let answer!: (value: { ok: true; value: JobHistoryDetails }) => void
    api.bigQueryJob.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const pending = service.openSql(id, false, pressed.row)
    await settled()
    expect(api.bigQueryJob).toHaveBeenLastCalledWith({ connectionId: 'bq1', jobId: 'child', location: own.location })
    answer({ ok: true, value: details({ referenceVerified: true, jobId: 'sibling', parentJobId: script.jobId, statement: 'SELECT' }) })
    await pending
    expect(notice(id)?.text).toContain('no longer match')
    expect(service.get(id)?.selected?.jobId).toBe(script.jobId)
    expect(documents.active?.id).toBe(id)
  })

  it('refreshes a script pinned from Messages and follows its selected child despite a verified reference', async () => {
    const { service, grid, api } = history()
    const script = { jobId: 'job_1', location: 'US' }
    const id = service.open('bq1', [script])
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running', statement: 'SCRIPT' }))
    await settled()
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, state: 'running', statement: 'SCRIPT' }) })
    await service.toggleDetails(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, statement: 'SCRIPT', childCount: 1 }) })
    grid.select(cells({ statement: 'SCRIPT', children: '1' }))
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: script.jobId, state: 'done', children: 1 })
    expect(service.get(id)?.details?.value?.job.childCount).toBe(1)
    service.toggleExpanded(id, script)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, jobId: 'child', parentJobId: script.jobId }) })
    grid.select(cells({ job: 'child', parent: script.jobId }))
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: 'child', parentJobId: script.jobId })
    expect(service.get(id)?.details?.value?.job.jobId).toBe('child')
    expect(api.bigQueryJob).toHaveBeenCalledTimes(3)
  })

  it('drops stale, unverified, child and mismatched job links before opening a history tab', async () => {
    const { service, api, live } = history()
    expect(await service.openOwnJob({ ...own, project: 'other' }, () => true)).toBe(false)
    expect(api.bigQueryJob).not.toHaveBeenCalled()
    for (const patch of [{ jobId: 'other' }, { project: 'other' }, { location: 'EU' }, { referenceVerified: undefined },
      { parentJobId: 'script_2' }, { statement: 'SCRIPT' }, { childCount: 2 }, { error: { message: 'failed' } }]) {
      api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true, ...patch }) })
      expect(await service.openOwnJob(own, () => true)).toBe(false)
    }
    for (const extra of [{ childrenMore: true }, { childrenError: 'No access' },
      { children: [{ jobId: 'child', hidden: false, state: 'done' as const }] }]) {
      api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: { ...details({ referenceVerified: true }), ...extra } })
      expect(await service.openOwnJob(own, () => true)).toBe(false)
    }
    let current = true
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ referenceVerified: true }) })
    const opening = service.openOwnJob(own, () => current)
    current = false
    expect(await opening).toBe(false)
    expect(live.open).not.toHaveBeenCalled()
  })

  it('open one document per BigQuery connection on the bigquery.jobs source, pinning the jobs a link names', () => {
    const { service, documents, handle, live } = history()
    const id = service.open('bq1')
    expect(documents.active).toMatchObject({ id, kind: 'bigQueryJobs', name: 'Job History - varia-alpha', connectionId: 'bq1' })
    expect(handle().spec).toEqual({ connectionId: 'bq1', source: 'bigquery.jobs', args: { scope: 'mine', hours: 24, prices: true }, probes: [{ probe: 'bigquery.jobs.list' }] })
    expect(handle().owner.key).toBe('tab:' + id)
    documents.newQuery()
    expect(service.open('bq1', [{ jobId: 'script_1', location: 'US' }])).toBe(id)
    expect(documents.active?.id).toBe(id)
    expect(live.open).toHaveBeenCalledTimes(1)
    expect(handle().args.at(-1)).toEqual({ scope: 'mine', hours: 24, jobs: [{ jobId: 'script_1', location: 'US' }], prices: true })
    expect(() => service.open('nope')).toThrow(jobHistoryText.notConnected)
  })
  it('refuse a SQL Server connection, and the command is offered only on BigQuery nodes', () => {
    const { service, connect } = history()
    connect({ id: 'sql1', server: 'sql1.example', database: 'master', serverVersion: '17.0', generation: 1 })
    expect(() => service.open('sql1')).toThrow(jobHistoryText.notConnected)
    const when = compileWhen(commandDescriptor('bigquery.jobHistory').menus!.find(menu => menu.menu === 'explorer.context')!.when!)
    expect(evaluateWhen(when, { explorerNode: 'server', explorerProvider: 'bigquery', explorerServerLost: false })).toBe(true)
    expect(evaluateWhen(when, { explorerNode: 'bqProject', explorerServerLost: false })).toBe(true)
    expect(evaluateWhen(when, { explorerNode: 'server', explorerProvider: 'sqlserver', explorerServerLost: false })).toBe(false)
  })
  it('turn a refused All users listing back to My jobs, say why, and keep All users off for the connection', () => {
    const { service, handle } = history()
    const id = service.open('bq1')
    service.setScope(id, 'all')
    expect(handle().args.at(-1)).toMatchObject({ scope: 'all' })
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'bigquery.jobs.list', costMs: 1, effectiveIntervalMs: 5000, status: [{ id: 'held', value: 0 }, { id: 'allUsersDenied', value: 1 }] }] })
    expect(service.get(id)?.filters.scope).toBe('mine')
    expect(notice(id)).toEqual({ tone: 'info', text: jobHistoryText.allUsersDenied() })
    expect(handle().args.at(-1)).toMatchObject({ scope: 'mine' })
    const sent = handle().args.length
    service.setScope(id, 'all')
    expect(handle().args).toHaveLength(sent)
    expect(notice(id)?.text).toBe(jobHistoryText.allUsersRefused)
  })
  it('call an empty list empty only once its own scope, range and filters have been read to the end', () => {
    const { service, handle } = history()
    const id = service.open('bq1')
    const sample = (values: Record<string, number>) => handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'bigquery.jobs.list', costMs: 1, effectiveIntervalMs: 5000, status: Object.entries({ held: 0, loading: 0, ...values }).map(([key, value]) => ({ id: key, value })) }] })
    expect(service.complete(id)).toBe(false)
    sample({ loading: 1, progress: 1 })
    expect(service.complete(id)).toBe(false)
    sample({ progress: 100 })
    expect(service.complete(id)).toBe(true)
    // The refused listing's own sample says nothing about My jobs, which the document goes back to.
    service.setScope(id, 'all')
    expect(service.get(id)?.status).toBeUndefined()
    sample({ allUsersDenied: 1 })
    expect(service.get(id)).toMatchObject({ filters: { scope: 'mine' } })
    expect(service.get(id)?.status).toBeUndefined()
    expect(service.complete(id)).toBe(false)
    sample({ held: 71 })
    expect(service.complete(id)).toBe(true)
    // A filter keeps the counts on screen but not the claim that nothing matches.
    service.update(id, filters => ({ ...filters, states: ['failed'] }))
    expect(service.get(id)?.status).toMatchObject({ held: 71 })
    expect(service.complete(id)).toBe(false)
  })
  it('keep the status line\'s counts, search the text columns, and leave the Cost column empty with Show cost as Bytes', async () => {
    const { service, handle, settings } = history()
    const id = service.open('bq1')
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'bigquery.jobs.list', costMs: 1, effectiveIntervalMs: 5000, status: [{ id: 'held', value: 1000 }, { id: 'more', value: 1 }, { id: 'loading', value: 0 }, { id: 'unreachable', value: 'asia-east1' }, { id: 'open', value: 2 }, { id: 'allUsersDenied', value: 0 }] }] })
    expect(service.get(id)?.status).toEqual({ held: 1000, more: true, loading: false, unreachable: 'asia-east1', open: 2, progress: 100, reached: 0 })
    service.setText(id, '  orders  ')
    expect(handle().probes.at(-1)).toEqual({ probe: 'bigquery.jobs.list', patch: { filter: { text: 'orders', columns: ['job', 'user', 'destination', 'sql'] } } })
    await settings.update({ 'queryExecution.bigQuery.showCost': 'bytes' })
    expect(handle().args.at(-1)).toMatchObject({ prices: false })
    const refreshes = handle().refreshes
    service.toggleExpanded(id, { jobId: 'script_1', location: 'US' })
    expect(handle().args.at(-1)).toMatchObject({ expand: [{ jobId: 'script_1', location: 'US' }] })
    // New args sample at once: an idle view (no open job) would otherwise wait out the idle interval for the statements.
    expect(handle().refreshes).toBe(refreshes + 1)
    service.update(id, filters => ({ ...filters, states: ['running', 'pending', 'done', 'failed', 'cancelled'] }))
    expect(handle().args.at(-1)).not.toHaveProperty('states')
  })
  it('read the selected job from the grid, open its results without taking its session, and focus a tab that already holds it', async () => {
    const { service, grid, context, queries, documents, api } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    expect(service.get(id)?.selected).toMatchObject({ jobId: 'job_1', state: 'done', type: 'query', location: 'US', mine: true, hidden: false, children: 0 })
    expect(context.getState()).toMatchObject({ activeDocumentIsJobHistory: true, jobHistoryJobSelected: true, jobHistoryCanOpenResults: true, jobHistoryCanReattach: false, jobHistoryCanCancel: false })
    const restore = vi.spyOn(queries, 'restoreJobs').mockImplementation(() => undefined)
    await service.attach(id, 'openResults')
    const tab = documents.active!
    // No default dataset: not the active document's, which for Job History is the project.
    expect(tab).toMatchObject({ connectionId: 'bq1', database: '' })
    expect(tab.id).not.toBe(id)
    expect(restore).toHaveBeenCalledWith(tab.id, [expect.objectContaining({ jobId: 'job_1', project: 'varia-alpha', location: 'US', state: 'done', adopt: false })], 'jobHistory')
    // With the job's SQL read (jobs.get, free), Open Results' tab holds it and the dataset it ran with, so Execute there runs
    // it again once BigQuery no longer keeps the result.
    documents.activate(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ sql: 'SELECT 42', dataset: 'varia-alpha.sales' }) })
    await service.attach(id, 'openResults')
    expect(api.bigQueryJob).toHaveBeenLastCalledWith({ connectionId: 'bq1', jobId: 'job_1', location: 'US' })
    expect(documents.getModel(documents.active!.id)?.getValue()).toBe('SELECT 42')
    expect(documents.active).toMatchObject({ database: 'sales' })
    // SQL BigQuery cut is not put there: an empty tab, no default dataset.
    documents.activate(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ sql: 'SELECT', sqlTruncated: true, dataset: 'varia-alpha.sales' }) })
    await service.attach(id, 'openResults')
    expect(documents.getModel(documents.active!.id)?.getValue()).toBe('')
    expect(documents.active).toMatchObject({ database: '' })
    restore.mockClear()
    // Re-attach on a running job adopts its session; a tab that already holds the job is shown instead.
    documents.activate(id)
    grid.select(cells({ state: 'Running' }))
    await settled()
    vi.spyOn(queries, 'tabHoldingJob').mockReturnValueOnce(undefined).mockReturnValueOnce({ tabId: tab.id })
    await service.attach(id, 'reattach')
    expect(restore.mock.calls.at(-1)?.[1][0]).toMatchObject({ jobId: 'job_1', state: 'running' })
    expect(restore.mock.calls.at(-1)?.[1][0]).not.toHaveProperty('adopt')
    documents.activate(id)
    await service.attach(id, 'reattach')
    expect(documents.active?.id).toBe(tab.id)
    expect(restore).toHaveBeenCalledTimes(1)
  })
  it('reveals the requested attach in progress and uses the existing tab when rows are available', async () => {
    const { service, grid, documents, api, results, output } = history()
    const attach = vi.fn(() => new Promise<never>(() => {}))
    Object.assign(api, { attach })
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running' }))
    await settled()
    await service.attach(id, 'reattach')
    const tab = documents.active!.id, run = results.getSnapshot()[tab]!
    expect(output.get(tab)).toMatchObject({ shown: true, view: 'messages' })
    output.hide(tab)
    documents.activate(id)
    await service.attach(id, 'reattach')
    expect(documents.active?.id).toBe(tab)
    expect(output.get(tab)).toMatchObject({ shown: true, view: 'messages' })
    expect(results.getSnapshot()[tab]?.manualView).toBe(false)
    // A run with a Results view that the user has switched away from.
    results.begin(tab, run.queryId, undefined, { discard: true })
    results.setView(tab, 'messages')
    output.hide(tab)
    documents.activate(id)
    await service.attach(id, 'reattach')
    expect(output.get(tab)).toMatchObject({ shown: true, view: 'results' })
    // A run again of a query that showed Results, which keeps that view, still empty: the view open now stays, chosen or not.
    const again = (from: 'messages' | 'results') => {
      results.finish(tab, run.queryId, { summary: summaryOf([descriptor(1)]) })
      results.setView(tab, from)
      results.begin(tab, run.queryId)
      expect(output.get(tab)).toMatchObject({ view: from, available: ['results', 'messages'] })
    }
    const reopen = async () => { output.hide(tab); documents.activate(id); await service.attach(id, 'reattach'); return [output.get(tab).shown, output.get(tab).view, results.getSnapshot()[tab]?.manualView] }
    results.begin(tab, run.queryId)
    again('messages')
    expect(await reopen()).toEqual([true, 'messages', false])
    results.setView(tab, 'messages')
    expect(await reopen()).toEqual([true, 'messages', true])
    again('results')
    expect(await reopen()).toEqual([true, 'results', false])
    expect(attach).toHaveBeenCalledTimes(1)
  })
  it('reveals the matching holder that opened while jobs.get was in flight', async () => {
    const { service, grid, documents, api, results, output, queries } = history()
    const tab = documents.newQuery('', 'Holder', 'bq1').id
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    const restore = vi.spyOn(queries, 'restoreJobs')
    Object.assign(api, { attach: vi.fn(() => new Promise<never>(() => {})) })
    api.bigQueryJob.mockImplementationOnce(async () => {
      queries.restoreJobs(tab, [{ jobId: 'job_1', project: 'varia-alpha', state: 'done', transaction: 'none', createdAt: 1 }])
      expect(results.getSnapshot()[tab]).toBeDefined()
      expect(output.get(tab).shown).toBe(false)
      return { ok: true, value: details() }
    })
    await service.attach(id, 'openResults')
    expect(documents.active?.id).toBe(tab)
    expect(output.get(tab)).toMatchObject({ shown: true, view: 'messages' })
    expect(restore).toHaveBeenCalledTimes(1)
  })
  it('leaves newer output untouched when activating the tab replaces the selected job', async () => {
    const { service, grid, documents, api, results, output, queries, notifications } = history()
    const attach = vi.fn(() => new Promise<never>(() => {}))
    Object.assign(api, { attach })
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running' }))
    await settled()
    await service.attach(id, 'reattach')
    const tab = documents.active!.id
    output.hide(tab)
    documents.activate(id)
    const activate = documents.activate.bind(documents)
    vi.spyOn(documents, 'activate').mockImplementationOnce((...args) => {
      queries.forget(tab)
      results.begin(tab, 'newer')
      return activate(...args)
    })
    await service.attach(id, 'reattach')
    expect(output.get(tab).shown).toBe(false)
    expect(results.getSnapshot()[tab]?.queryId).toBe('newer')
    expect(attach).toHaveBeenCalledTimes(1)
    expect(notifications.getSnapshot().visible.at(-1)?.message).toMatch(/no longer shows.+job_1/)
  })
  it('activates a detached reference without changing the output of Preview Rows', async () => {
    const { service, grid, documents, results, output, queries, notifications } = history()
    const tab = documents.newQuery('', 'Preview query', 'bq1').id
    const job = { jobId: 'job_1', project: 'varia-alpha', detached: true, state: 'running', transaction: 'none', createdAt: 1 }
    const update = (state: object) => (queries as unknown as { update: (id: string, state: object) => void }).update(tab, state)
    update({ jobs: [job], running: { kind: 'preview', queryId: 'newer', startedAt: 0, connectionId: 'bq1' } })
    results.begin(tab, 'newer', undefined, { discard: true })
    results.setView(tab, 'messages')
    output.hide(tab)
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running' }))
    await settled()
    const restore = vi.spyOn(queries, 'restoreJobs')
    await service.attach(id, 'reattach')
    expect(documents.active?.id).toBe(tab)
    expect(output.get(tab)).toMatchObject({ shown: false, view: 'messages' })
    expect(results.getSnapshot()[tab]?.queryId).toBe('newer')
    expect(restore).not.toHaveBeenCalled()
    expect(notifications.getSnapshot().visible.at(-1)?.message).toMatch(/Preview query.+job_1.+varia-alpha/)
  })
  it('open the job\'s whole SQL in a new tab, and Re-run executes it there unless the SQL was cut', async () => {
    const { service, grid, api, queries, documents, results, output } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ mine: '0', user: 'ben@example.com' }))
    await settled()
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details() })
    await service.openSql(id, false)
    expect(api.bigQueryJob).toHaveBeenLastCalledWith({ connectionId: 'bq1', jobId: 'job_1', location: 'US', allUsers: true })
    expect(documents.getModel(documents.active!.id)?.getValue()).toBe('SELECT 42')
    expect(documents.active).toMatchObject({ database: '' })
    expect(execute).not.toHaveBeenCalled()
    // The job's own default dataset when it is in this project; another project's is no tab dataset.
    documents.activate(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ dataset: 'varia-alpha.sales' }) })
    await service.openSql(id, false)
    expect(documents.active).toMatchObject({ database: 'sales' })
    documents.activate(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ dataset: 'other-project.sales' }) })
    await service.openSql(id, false)
    expect(documents.active).toMatchObject({ database: '' })
    // Re-run of a job whose default dataset was in another project opens without executing, so unqualified names never hit the connection's default dataset.
    documents.activate(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ sql: 'SELECT amount FROM invoices', dataset: 'external-prod.finance_archive' }) })
    await service.openSql(id, true)
    service.answerConfirm(id, true)
    await settled()
    expect(documents.active).toMatchObject({ database: '' })
    expect(documents.getModel(documents.active!.id)?.getValue()).toBe('SELECT amount FROM invoices')
    expect(execute).not.toHaveBeenCalled()
    expect(output.get(documents.active!.id)).toMatchObject({ shown: true, view: 'messages' })
    expect(notice(id)).toEqual({ tone: 'info', text: jobHistoryText.externalDataset('external-prod.finance_archive') })
    expect(results.getSnapshot()[documents.active!.id]?.messages.map(message => message.text)).toContain(jobHistoryText.externalDataset('external-prod.finance_archive'))
    // Re-run of another user's job asks first, naming the job and its user; the tab opens and runs only on Re-run.
    documents.activate(id)
    const tabs = documents.getSnapshot().documents.length
    await service.openSql(id, true)
    expect(service.get(id)?.confirm).toMatchObject({ action: 'rerun', question: expect.stringMatching(/^Re-run job job_1 started by ben@example\.com .+ ago\? It runs as you\.$/) })
    expect(documents.getSnapshot().documents).toHaveLength(tabs)
    service.answerConfirm(id, false)
    expect(service.get(id)?.confirm).toBeUndefined()
    expect(documents.getSnapshot().documents).toHaveLength(tabs)
    await service.openSql(id, true)
    service.answerConfirm(id, true)
    await settled()
    // Execute names the job it runs again, so the cost prompts can.
    expect(execute).toHaveBeenCalledWith(documents.active!.id, undefined, 'job_1')
    documents.activate(id)
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ sql: 'SELECT', sqlTruncated: true }) })
    await service.openSql(id, true)
    service.answerConfirm(id, true)
    await settled()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(notice(id)?.text).toBe(jobHistoryText.sqlTruncated)
    // VPC Service Controls refusing the read is no refused permission: its text stands, and nothing is remembered.
    documents.activate(id)
    const fenced = `${perimeterOpening}: the organization's service perimeter does not allow it from this network or account.`
    api.bigQueryJob.mockResolvedValue({ ok: false, error: fenced, code: 'PERMISSION_DENIED' })
    await service.openSql(id, false)
    expect(notice(id)).toMatchObject({ tone: 'error', text: fenced })
    expect(service.actionState(id, 'openSql').enabled).toBe(true)
    // A refused read of another user's job is remembered: Open SQL is then greyed with the reason.
    documents.activate(id)
    api.bigQueryJob.mockResolvedValue({ ok: false, error: 'Access Denied.', code: 'PERMISSION_DENIED' })
    await service.openSql(id, false)
    expect(notice(id)).toMatchObject({ tone: 'error', text: jobHistoryText.getDenied('Access Denied.') })
    expect(service.actionState(id, 'openSql')).toEqual({ enabled: false, reason: jobHistoryText.getDenied('Access Denied.') })
  })
  it('keep the details pane answer when an Open SQL starts before it arrives, and the other way round', async () => {
    const { service, grid, api, documents } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    let answer!: (value: { ok: true; value: JobHistoryDetails }) => void
    api.bigQueryJob.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const pane = service.toggleDetails(id)
    api.bigQueryJob.mockResolvedValueOnce({ ok: true, value: details({ sql: 'SELECT 7' }) })
    await service.openSql(id, false)
    expect(documents.getModel(documents.active!.id)?.getValue()).toBe('SELECT 7')
    answer({ ok: true, value: details() })
    await pane
    expect(service.get(id)?.details).toMatchObject({ jobId: 'job_1', loading: false, value: { job: { sql: 'SELECT 42' } } })
  })
  it('drop a details answer still on its way when the scope changes', async () => {
    const { service, grid, api } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    let answer!: (value: { ok: true; value: JobHistoryDetails }) => void
    api.bigQueryJob.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const pane = service.toggleDetails(id)
    await vi.waitFor(() => expect(api.bigQueryJob).toHaveBeenCalled())
    service.setScope(id, 'all')
    answer({ ok: true, value: details() })
    await pane
    expect(service.get(id)?.details).toBeUndefined()
  })
  it('cancel a running job only after asking, and remember a refused cancel of another user\'s job', async () => {
    const { service, grid, api, handle, context } = history({ })
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running', mine: '0', user: 'ben@example.com' }))
    await settled()
    expect(context.getState().jobHistoryCanCancel).toBe(true)
    await service.requestCancel(id)
    expect(service.get(id)?.confirm?.question).toMatch(/^Cancel job job_1 started by ben@example\.com .+ ago\?$/)
    service.answerConfirm(id, false)
    expect(api.bigQueryCancelJob).not.toHaveBeenCalled()
    await service.requestCancel(id)
    service.answerConfirm(id, true)
    await settled()
    expect(api.bigQueryCancelJob).toHaveBeenCalledWith({ connectionId: 'bq1', jobId: 'job_1', location: 'US' })
    expect(notice(id)).toEqual({ tone: 'info', text: jobHistoryText.cancelSent('job_1') })
    expect(handle().refreshes).toBe(1)
    api.bigQueryCancelJob.mockResolvedValueOnce({ ok: false, error: 'No.', code: 'PERMISSION_DENIED' })
    await service.requestCancel(id)
    service.answerConfirm(id, true)
    await settled()
    expect(notice(id)).toMatchObject({ tone: 'error', text: jobHistoryText.cancelDenied('No.') })
    expect(context.getState().jobHistoryCanCancel).toBe(false)
    expect(service.actionState(id, 'cancel').reason).toBe(jobHistoryText.cancelDenied('No.'))
  })
  it("re-run the user's own SELECT at once, and ask first for one that changes table data", async () => {
    const { service, grid, api, queries, documents } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue(undefined)
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details() })
    grid.select(cells())
    await settled()
    await service.openSql(id, true)
    expect(service.get(id)?.confirm).toBeUndefined()
    expect(execute).toHaveBeenCalledWith(documents.active!.id, undefined, 'job_1')
    documents.activate(id)
    grid.select(cells({ statement: 'MERGE' }))
    await settled()
    await service.openSql(id, true)
    expect(service.get(id)?.confirm).toMatchObject({ action: 'rerun', question: expect.stringMatching(/^Re-run job job_1, started .+ ago\? Its MERGE changes table data again\.$/) })
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it('act on the pressed row when a menu opens on a row other than the active one', async () => {
    const { service, grid, api, commands } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    // The active row is job_1; row 3 holds job_3 (another user's running job).
    grid.select(cells(), { 3: cells({ job: 'job_3', jobId: 'job_3', state: 'Running', mine: '0', user: 'ben@example.com', location: 'EU' }) })
    await settled()
    const target = { kind: 'jobHistory' as const, tabId: id, row: 3 }
    // Every row action is offered for a pressed row: its job is read when one runs.
    expect(argsFor(target).state).toMatchObject({ jobHistoryCanCancel: true, jobHistoryCanRerun: true })
    expect(argsFor({ kind: 'jobHistory', tabId: id }).state).toBeUndefined()
    await commands.execute('bigquery.copyJobId', argsFor(target), 'menu')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:EU.job_3')
    await commands.execute('bigquery.cancelJob', argsFor(target), 'menu')
    expect(service.get(id)?.confirm).toMatchObject({ action: 'cancel', job: { jobId: 'job_3' }, question: expect.stringMatching(/^Cancel job job_3 started by ben@example\.com/) })
    service.answerConfirm(id, true)
    await settled()
    expect(api.bigQueryCancelJob).toHaveBeenCalledWith({ connectionId: 'bq1', jobId: 'job_3', location: 'EU' })
    // An action that does not apply to the pressed job says why, whatever the active row allows.
    await commands.execute('bigquery.openJobResults', argsFor(target), 'menu')
    expect(notice(id)?.text).toBe('Only the job\'s creator can read its result table.')
    // The active row's own row is the selected job.
    await commands.execute('bigquery.copyJobId', argsFor({ ...target, row: 0 }), 'menu')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:US.job_1')
  })
  it('are offered on a row just made active, before the grid has read it', async () => {
    const { service, grid, api, commands } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    grid.unread()
    const target = service.gridMenuTarget(id, 0)!
    expect(target).toEqual({ kind: 'jobHistory', tabId: id, row: 0 })
    expect(argsFor(target).state).toMatchObject({ jobHistoryJobSelected: true, jobHistoryCanOpenResults: true, jobHistoryCanViewPlan: true, jobHistoryCanOpenSql: true })
    await commands.execute('bigquery.copyJobId', argsFor(target), 'menu')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:US.job_1')
    // The keyboard's menu key names no row: it is the active one.
    grid.unread()
    expect(service.gridMenuTarget(id)).toEqual(target)
  })
  it('are weighed in the open menu once the pressed row is read, and until then say why they do not apply', async () => {
    const fixture = history(), { service, grid, menus, menuTargets, commands } = fixture
    const id = service.open('bq1'), openPlan = vi.spyOn(service, 'openPlan')
    service.attachGrid(id, grid as unknown as LiveGrid)
    const jobs = { 1: cells({ job: 'job_c', jobId: 'job_c', state: 'Canceled' }), 2: cells({ job: 'job_l', jobId: 'job_l', type: 'Load', statement: '' }) }
    grid.select(cells(), jobs)
    await settled()
    const enabled = () => menus.controller.view.levels[0].items.flatMap(item => item.kind === 'command' && item.enabled ? [item.id] : [])
    const doc = fakeDocument(), element = new FakeElement(doc, 'div')
    menuTargets.register(element.dom, () => service.gridMenuTarget(id, row))
    let row = 1
    const press = (next: number) => { row = next; menus.openFromEvent({ target: element.dom, clientX: 1, clientY: 1, preventDefault() {} }) }
    const plan = 'bigquery.viewJobPlan', rerun = 'bigquery.rerunJob', cancel = 'bigquery.cancelJob', sql = 'bigquery.openJobSql'
    press(1)
    expect(enabled()).toEqual(expect.arrayContaining([plan, rerun, cancel, sql]))
    const opened = menus.controller.view.levels[0].id
    await settled()
    expect(menus.controller.view.levels[0].id).toBe(opened)
    expect(enabled()).toEqual(expect.arrayContaining([rerun, sql]))
    for (const command of [plan, cancel, 'bigquery.openJobResults', 'bigquery.reattachJob']) expect(enabled()).not.toContain(command)
    press(2)
    expect(enabled()).toContain(plan)
    await settled()
    for (const command of [plan, rerun, sql, cancel]) expect(enabled()).not.toContain(command)
    // Chosen before the read, as a native menu's item always may be: the job's own reason, as information.
    for (const [next, command, reason] of [[1, plan, 'Only completed query jobs have an execution plan.'], [2, rerun, 'Only a query job has SQL.']] as const) {
      press(next)
      const items = menus.controller.view.levels[0].items
      menus.controller.click(0, items.findIndex(item => item.kind === 'command' && item.id === command))
      await vi.waitFor(() => expect(notice(id)).toEqual({ tone: 'info', text: reason }))
      expect(commands.getSnapshot().error).toBe('')
    }
    expect(openPlan).toHaveBeenCalledTimes(1)
  })
  it('are offered on the pressed row while the selected job is read, whichever of the two reads lands first', async () => {
    const { service, grid, commands } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ type: 'Load', statement: '' }))
    expect(service.get(id)?.selected?.pending).toBe(true)
    const target = service.gridMenuTarget(id, 0)!
    expect(target).toEqual({ kind: 'jobHistory', tabId: id, row: 0 })
    await settled()
    expect(commands.isEnabled('bigquery.viewJobPlan')).toBe(false)
    await commands.execute('bigquery.viewJobPlan', argsFor(target), 'menu')
    expect(notice(id)).toEqual({ tone: 'info', text: 'Only a query job has an execution plan.' })
  })
  it('act on the job the menu was opened on when a refresh moves the rows meanwhile', async () => {
    const { service, grid, api, commands } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells(), { 3: cells({ job: 'job_3', jobId: 'job_3' }) })
    await settled()
    // The menu opens on row 3, then a new job is listed and row 3 holds another job before the action runs.
    service.pressRow(id, 3)
    grid.select(cells({ job: 'job_new', jobId: 'job_new' }), { 3: cells({ job: 'job_2', jobId: 'job_2' }) })
    await settled()
    const target = { kind: 'jobHistory' as const, tabId: id, row: 3 }
    await commands.execute('bigquery.copyJobId', argsFor(target), 'menu')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:US.job_3')
    // A row the list no longer has says so rather than doing nothing.
    api.writeClipboardText.mockClear()
    await commands.execute('bigquery.copyJobId', argsFor({ ...target, row: 7 }), 'menu')
    expect(api.writeClipboardText).not.toHaveBeenCalled()
    expect(notice(id)?.text).toBe(jobHistoryText.rowUnread)
  })
  it('act on the job now in the row when its menu is opened again just after a refresh moved the rows', async () => {
    const { service, grid, api, commands } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    // The active row, whose job is still being read, and a row other than the active one.
    for (const row of [0, 3]) {
      grid.select(cells({ job: 'job_a', jobId: 'job_a' }), { 3: cells({ job: 'job_a3', jobId: 'job_a3' }) })
      service.gridMenuTarget(id, row)
      await settled()
      grid.select(cells({ job: 'job_b', jobId: 'job_b' }), { 3: cells({ job: 'job_b3', jobId: 'job_b3' }) })
      const target = service.gridMenuTarget(id, row)!
      expect(target.row).toBe(row)
      await settled()
      await commands.execute('bigquery.copyJobId', argsFor(target), 'menu')
      expect(api.writeClipboardText).toHaveBeenLastCalledWith(`varia-alpha:US.job_b${row || ''}`)
    }
  })
  it('read a row once however often its menu asks for its target while it opens', async () => {
    const { service, grid } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells(), { 3: cells({ job: 'job_3', jobId: 'job_3' }) })
    await settled()
    const read = vi.spyOn(grid.getSnapshot().table!.handle, 'getWindow')
    service.gridMenuTarget(id, 3)
    service.gridMenuTarget(id, 3)
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('copy the qualified job id and the console link as text', async () => {
    const { service, grid, api } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ location: 'EU' }))
    await settled()
    await service.copy(id, 'id')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:EU.job_1')
    await service.copy(id, 'link')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith(consoleJobLink('varia-alpha', 'job_1', 'EU'))
    expect(notice(id)?.text).toBe(jobHistoryText.copied('the console link'))
  })
  it('keep filters changed while the connection is lost for the next subscription, and give the document no dataset', () => {
    const { service, handle, connections, documents } = history()
    const id = service.open('bq1')
    // The project is no dataset: a new query opened from Job History takes the active document's, so it holds none.
    expect(documents.active).toMatchObject({ id, database: '' })
    const refreshes = handle().refreshes
    connections.markLostBefore(2)
    service.setScope(id, 'all')
    expect(handle().args.at(-1)).toMatchObject({ scope: 'all' })
    expect(handle().refreshes).toBe(refreshes)
  })
  it('clear the search when a link pins jobs, and say why the details pane cannot read a job on a lost connection', async () => {
    const { service, handle, grid, connections, api } = history()
    const id = service.open('bq1')
    service.setText(id, 'orders')
    expect(service.open('bq1', [{ jobId: 'job_1', location: 'US' }])).toBe(id)
    expect(service.get(id)?.text).toBe('')
    expect(handle().probes.at(-1)).toMatchObject({ probe: 'bigquery.jobs.list' })
    // A running job that finishes reloads the open details pane: its facts changed.
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells({ state: 'Running' }))
    await settled()
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details({ state: 'running' }) })
    await service.toggleDetails(id)
    expect(api.bigQueryJob).toHaveBeenCalledTimes(1)
    api.bigQueryJob.mockResolvedValue({ ok: true, value: details() })
    grid.select(cells())
    await settled()
    expect(api.bigQueryJob).toHaveBeenCalledTimes(2)
    expect(service.get(id)?.details).toMatchObject({ loading: false, value: { job: { state: 'done' } } })
    connections.markLostBefore(2)
    await service.loadDetails(id)
    expect(service.get(id)?.details).toEqual({ jobId: 'job_1', loading: false, error: { message: jobHistoryText.notConnected } })
    // A grid that goes away takes its selection with it.
    service.attachGrid(id, undefined)
    expect(service.get(id)?.selected).toBeUndefined()
  })
  it('show jobs of a project not connected yet once a connection to it goes live', () => {
    const { service, connections, documents } = history()
    expect(service.show('varia-beta', [{ jobId: 'job_9' }])).toBe(false)
    expect(Object.keys(service.getSnapshot().documents)).toEqual([])
    connections.add(bigQueryInfo('bq2'), options('varia-beta'))
    const opened = Object.values(service.getSnapshot().documents)
    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ connectionId: 'bq2', project: 'varia-beta', filters: { jobs: [{ jobId: 'job_9' }] } })
    expect(documents.active?.id).toBe(opened[0].id)
    expect(service.show('varia-alpha', [{ jobId: 'job_1' }])).toBe(true)
  })
  it('let a Show in Job History lapse when its project connects long after (a Connect given up)', () => {
    const { service, connections } = history()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    expect(service.show('varia-beta', [{ jobId: 'job_9' }])).toBe(false)
    clock.mockReturnValue(1_000_000 + jobHistoryPendingMs)
    connections.add(bigQueryInfo('bq2'), options('varia-beta'))
    clock.mockRestore()
    expect(Object.keys(service.getSnapshot().documents)).toEqual([])
  })
  it('run the palette command on the one live BigQuery connection and the row commands on the active document', async () => {
    const { commands, documents, grid, service, api } = history()
    expect(await commands.execute('bigquery.jobHistory', undefined, 'palette')).not.toBe(false)
    const id = documents.active!.id
    expect(service.get(id)?.connectionId).toBe('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)
    grid.select(cells())
    await settled()
    await commands.execute('bigquery.copyJobId', undefined, 'palette')
    expect(api.writeClipboardText).toHaveBeenLastCalledWith('varia-alpha:US.job_1')
    expect(await commands.execute('bigquery.jobHistory', { bigQueryJobs: { connectionId: 'bq1', jobs: [{ jobId: 'job_7', location: 'US' }] } }, 'api')).not.toBe(false)
    expect(service.get(id)?.filters.jobs).toEqual([{ jobId: 'job_7', location: 'US' }])
  })
  it('H9 + H12: sends refresh only on listing/expand changes, counts search text as an active filter, and clears both filters and text', () => {
    const { service, handle } = history()
    const id = service.open('bq1')
    const h = handle()
    const setArgs = vi.spyOn(h, 'setArgs')

    // H9: state, type, statement, varia, and collapse changes omit { refresh: true } so the backend recomputes in memory.
    service.update(id, current => ({ ...current, states: ['failed'] }))
    expect(setArgs).toHaveBeenLastCalledWith(expect.objectContaining({ states: ['failed'] }), undefined)
    service.update(id, current => ({ ...current, types: ['query'], statements: ['SELECT'], varia: true }))
    expect(setArgs).toHaveBeenLastCalledWith(expect.objectContaining({ types: ['query'], statements: ['SELECT'], varia: true }), undefined)
    // Scope, range, pinned, and newly expanded scripts pass { refresh: true }.
    service.setScope(id, 'all')
    expect(setArgs).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'all' }), { refresh: true })
    service.update(id, current => ({ ...current, hours: 168 }))
    expect(setArgs).toHaveBeenLastCalledWith(expect.objectContaining({ hours: 168 }), { refresh: true })
    service.toggleExpanded(id, { jobId: 'script_1', location: 'US' })
    expect(setArgs).toHaveBeenLastCalledWith(expect.objectContaining({ expand: [{ jobId: 'script_1', location: 'US' }] }), { refresh: true })
    // Collapsing an expanded script needs no REST refresh.
    service.toggleExpanded(id, { jobId: 'script_1', location: 'US' })
    expect(setArgs).toHaveBeenLastCalledWith(expect.not.objectContaining({ expand: expect.anything() }), undefined)

    // H12: active filter count includes non-empty search text, and clearFilters clears both filters and text in one call.
    expect(jobHistoryActiveFilters(defaultJobHistoryFilters, '')).toBe(0)
    expect(jobHistoryActiveFilters(defaultJobHistoryFilters, '   ')).toBe(0)
    expect(jobHistoryActiveFilters(defaultJobHistoryFilters, 'orders')).toBe(1)
    service.setText(id, 'orders')
    expect(service.get(id)?.text).toBe('orders')
    service.clearFilters(id)
    expect(service.get(id)?.text).toBe('')
    expect(service.get(id)?.filters.states).toEqual([])
    expect(service.get(id)?.filters.types).toEqual([])
    expect(service.get(id)?.filters.statements).toEqual([])
    expect(service.get(id)?.filters.varia).toBe(false)

    // H9: resorted recompute ticks derive held/open accurately from the last full sample's base status.
    const emitResorted = (rows: number) => h.deliver({
      type: 'live.tick', seq: 10, sampledAt: 2000,
      samples: [{ probe: 'bigquery.jobs.list', costMs: 0, effectiveIntervalMs: 5000, resorted: true, tables: [{ table: 0, revision: 1, descriptor: { rowsAvailable: rows } as never }] }]
    })
    h.deliver({
      type: 'live.tick', seq: 9, sampledAt: 1000,
      samples: [{ probe: 'bigquery.jobs.list', costMs: 1, effectiveIntervalMs: 5000, status: [{ id: 'held', value: 10 }, { id: 'open', value: 2 }, { id: 'more', value: 0 }, { id: 'loading', value: 0 }, { id: 'unreachable', value: '' }, { id: 'progress', value: 100 }, { id: 'reached', value: 0 }] }]
    })
    expect(service.get(id)?.status).toMatchObject({ held: 10, open: 2 })
    // Failed filter (0 rows): open becomes 0.
    service.update(id, current => ({ ...current, states: ['failed'] }))
    emitResorted(0)
    expect(service.get(id)?.status).toMatchObject({ held: 0, open: 0 })
    // Done filter (8 rows): never claims running jobs.
    service.update(id, current => ({ ...current, states: ['done'] }))
    emitResorted(8)
    expect(service.get(id)?.status).toMatchObject({ held: 8, open: 0 })
    // Running filter (2 rows): open matches visible running rows.
    service.update(id, current => ({ ...current, states: ['running'] }))
    emitResorted(2)
    expect(service.get(id)?.status).toMatchObject({ held: 2, open: 2 })
    // Clearing back to unfiltered restores base.open (2) rather than staying stuck at 0.
    service.update(id, current => ({ ...current, states: ['failed'] }))
    emitResorted(0)
    service.clearFilters(id)
    emitResorted(10)
    expect(service.get(id)?.status).toMatchObject({ held: 10, open: 2 })
  })

  it('enforces viewPlan rules and opens a BigQuery Query Plan tab from JobHistoryService.openPlan', async () => {
    // Shared action rules for viewPlan
    expect(jobHistoryActionState('viewPlan', row({ type: 'query', state: 'done', mine: true, hidden: false }), {})).toEqual({ enabled: true })
    expect(jobHistoryActionState('viewPlan', row({ type: 'load', state: 'done' }), {})).toMatchObject({ enabled: false, reason: expect.stringContaining('query job') })
    expect(jobHistoryActionState('viewPlan', row({ type: 'query', state: 'running' }), {})).toMatchObject({ enabled: false, reason: expect.stringContaining('Wait') })
    expect(jobHistoryActionState('viewPlan', row({ type: 'query', state: 'failed' }), {})).toMatchObject({ enabled: false, reason: expect.stringContaining('completed') })
    expect(jobHistoryActionState('viewPlan', row({ type: 'query', state: 'done', hidden: true }), {})).toMatchObject({ enabled: false, reason: expect.stringContaining('hides') })
    expect(jobHistoryActionState('viewPlan', row({ type: 'query', state: 'done', mine: false }), { get: 'Denied' })).toEqual({ enabled: false, reason: 'Denied' })

    // Service openPlan opens a bigQueryPlan tab for a completed query and shows a notice for a running job
    const { service, grid, documents, bigQueryPlans } = history()
    const id = service.open('bq1')
    service.attachGrid(id, grid as unknown as LiveGrid)

    grid.select(cells({ state: 'Running', jobId: 'job_running', job: 'job_running' }))
    await settled()
    await service.openPlan(id)
    expect(notice(id)?.text).toContain('Wait')

    grid.select(cells({ state: 'Done', jobId: 'job_done_plan', job: 'job_done_plan', location: 'EU', mine: '0' }))
    await settled()
    await service.openPlan(id)
    const active = documents.active!
    expect(active.kind).toBe('bigQueryPlan')
    expect(bigQueryPlans.get(active.id)).toMatchObject({
      connectionId: 'bq1',
      jobId: 'job_done_plan',
      location: 'EU',
      allUsers: true
    })
  })

  it('formats job errors without repeating a duplicate reason, aligns script statements with Failed tone, and gives Details a pressed verb (UI-309)', () => {
    expect(formatJobError({ reason: 'notFound', message: 'Not found: Table varia-emulator:sales.missing' })).toBe('Not found: Table varia-emulator:sales.missing')
    expect(formatJobError({ reason: 'accessDenied', message: 'Access Denied: Project p', location: 'table' })).toBe('Access Denied: Project p (table)')
    expect(formatJobError({ reason: 'invalidQuery', message: 'Syntax error at line 1' })).toBe('invalidQuery: Syntax error at line 1')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.bq-jobs-children \{[^}]*display: grid;[^}]*grid-template-columns: auto auto auto minmax\(0, 1fr\);/m)
    expect(css).toMatch(/^\.bq-jobs-child-state\[data-state="failed"\] \{ color: var\(--varia-errorForeground\); \}/m)
    const src = readFileSync('src/renderer/src/bigquery/JobHistory.tsx', 'utf8')
    expect(src).toContain("label: 'Details', pressed: state.detailsOpen")
    expect(src).toContain('aria-label="More job actions"')
  })
})
