import { afterEach, describe, expect, it } from 'vitest'
import { actionExecuteRequestSchema } from '../src/shared/actions/schema'
import { agentLimits } from '../src/shared/agent/catalog'
import { fixedJobHistoryArgs } from '../src/shared/agent/job-history'
import {
  agentHistoryArgsSchema, agentHistoryDeleteSchema, agentHistoryMessageSchema, deleteHistoryUnavailable, historyActiveFilters, historyArgs, historyRunKeyText, isHistoryMessageCut, isValidHistoryRunDate,
  logViewerCommandEntries, parseHistoryRunDate, parseHistoryRunKey
} from '../src/shared/agent/history'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { compileWhen, evaluateWhen } from '../src/shared/commands/when'
import { methodPolicies } from '../src/shared/ipc/methods'
import { liveProbes } from '../src/shared/live/catalog'
import { liveArgsSchemas } from '../src/shared/live/schema'
import { requestSchemas } from '../src/main/validation'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { deleteOutcome, logViewerText, removedRunDetails, removedRunsText } from '../src/renderer/src/agent/LogViewerService'
import { connectionInfo, documentToast, readyBackend, workbenchFixture } from './fixtures/workbench'
import type { FakeLiveHandle } from './fixtures/live-handle'

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const nightly = '11111111-1111-1111-1111-111111111111'
const backup = '22222222-2222-2222-2222-222222222222'
const uuid = '33333333-3333-4333-8333-333333333333'

/** The source's jobs table (jobId, jobName, jobOwner, jobRunning, jobEnabled; cells left out are empty) as a LiveTable stand-in. */
function jobsTable(given: string[][]): LiveTable {
  const columns = liveProbes['agent.history.list'].tables![2].columns.length
  const rows = given.map(row => Array.from({ length: columns }, (_, at) => row[at] ?? ''))
  return {
    handle: { getWindow: async (first: number, count: number) => { const slice = rows.slice(first, first + count); return { first, count: slice.length, colStart: 0, colEnd: columns, text: slice.flat(), flags: new Uint8Array(slice.length * columns) } } },
    descriptor: { rowsAvailable: rows.length, columns: Array.from({ length: columns }, () => ({})) }
  } as unknown as LiveTable
}

function viewer() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const handles = () => fixture.live.handles as FakeLiveHandle[]
  const handle = () => handles().find(item => item.spec.source === 'agent.history')!
  const tick = (seq: number, status?: { id: string; value: number }[]) => handle().deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, ...status ? { status } : {} }] })
  return { ...fixture, handles, handle, tick }
}

describe("agent.history's shared rules", () => {
  it('allows Current run discovery for one job without a selected run or list filters', () => {
    const args = { jobs: [nightly], discover: true }
    expect(agentHistoryArgsSchema.parse(args)).toEqual(args)
    for (const change of [{ jobs: [] }, { jobs: [nightly, backup] }, { discover: false }, { run: { job: nightly, instance: 1 } },
      { usual: true }, { days: 1 }, { step: 0 }, { outcome: 'failed' }, { text: 'error' }])
      expect(agentHistoryArgsSchema.safeParse({ ...args, ...change }).success).toBe(false)
  })

  it('binds a fixed history view to one job and a positive observed instance, without list filters', () => {
    const args = fixedJobHistoryArgs({ job: nightly.toUpperCase(), instance: 41 })
    expect(agentHistoryArgsSchema.parse(args)).toEqual({ jobs: [nightly], run: { job: nightly, instance: 41 }, fixed: true, usual: true })
    for (const change of [{ jobs: [backup] }, { run: undefined }, { run: { job: nightly, instance: 0 } }, { fixed: false },
      { jobs: [nightly, backup], usual: undefined }, { days: 7 }, { outcome: 'failed' }, { text: 'Load' }, { step: 1 }])
      expect(agentHistoryArgsSchema.safeParse({ ...args, ...change }).success, JSON.stringify(change)).toBe(false)
    expect(liveProbes['agent.history.list'].tables![1].columns.at(-2)).toMatchObject({ id: 'stepRunKey', role: 'hidden' })
  })
  it('takes args main and the backend both accept', () => {
    expect(liveArgsSchemas['agent.history']).toBe(agentHistoryArgsSchema)
    expect(agentHistoryArgsSchema.safeParse({ jobs: [nightly, backup], days: 7, outcome: 'failed', text: 'error', step: 2, run: { job: nightly, instance: 15 } }).success).toBe(true)
    expect(agentHistoryArgsSchema.safeParse({ jobs: [] }).success).toBe(true)
    for (const refused of [{ jobs: ['x'] }, { jobs: [nightly, nightly.toUpperCase()] }, { jobs: Array.from({ length: agentLimits.historyJobs + 1 }, (_, at) => `00000000-0000-0000-0000-${String(at).padStart(12, '0')}`) },
      { days: 0 }, { days: 3651 }, { outcome: 'xpsOff' }, { text: '' }, { text: 'x'.repeat(agentLimits.searchChars + 1) }, { step: -1 }, { step: 1001 }, { run: { job: nightly, instance: 0 } }, { other: 1 }])
      expect(agentHistoryArgsSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(false)
  })
  it('sends only the filters that apply, and counts the ones Clear filters resets', () => {
    expect(historyArgs({ text: '', days: 7 })).toEqual({ days: 7 })
    expect(historyArgs({ checked: [nightly.toUpperCase()], text: '  boom ', outcome: 'failed', step: 0, run: { job: nightly.toUpperCase(), instance: 4 } }))
      .toEqual({ jobs: [nightly], text: 'boom', outcome: 'failed', step: 0, run: { job: nightly, instance: 4 } })
    expect(historyArgs({ text: 'x'.repeat(500) }).text).toHaveLength(agentLimits.searchChars)
    expect(historyActiveFilters({ text: '', days: 7 })).toBe(0)
    expect(historyActiveFilters({ text: 'a', days: undefined, outcome: 'retry', step: 1 })).toBe(4)
  })
  it("reads a run's key back from the runs table's key column", () => {
    expect(historyRunKeyText({ job: nightly.toUpperCase(), instance: 12 })).toBe(`${nightly}:12`)
    expect(parseHistoryRunKey(`${nightly.toUpperCase()}:12`)).toEqual({ job: nightly, instance: 12 })
    for (const text of ['', 'x:1', `${nightly}:0`, `${nightly}:`, `${nightly}:99999999999`]) expect(parseHistoryRunKey(text), text).toBeUndefined()
    expect(liveProbes['agent.history.list'].tables![0].key).toEqual(['runKey'])
  })
  it("checks Delete History as the backend does, and adds it to actions.execute only", () => {
    expect(agentHistoryDeleteSchema.safeParse({ jobs: [nightly], all: true }).success).toBe(true)
    expect(agentHistoryDeleteSchema.safeParse({ jobs: [nightly, backup], olderThan: { count: 30, unit: 1 } }).success).toBe(true)
    for (const refused of [{ jobs: [], all: true }, { jobs: [nightly] }, { jobs: [nightly], all: true, olderThan: { count: 1, unit: 1 } }, { jobs: [nightly, nightly], all: true },
      { jobs: [nightly], olderThan: { count: 0, unit: 1 } }, { jobs: [nightly], olderThan: { count: 1, unit: 4 } }, { jobs: [nightly], olderThan: { count: agentLimits.purgeCount + 1, unit: 1 } },
      { jobs: [nightly], olderThan: { count: 1, unit: 1, before: '2026-11-15 02:30:00' } }])
      expect(agentHistoryDeleteSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(false)
    const request = { action: 'deleteJobHistory', connectionId: uuid, requestId: uuid, target: { kind: 'agent' }, agentHistory: { jobs: [nightly], all: true } }
    expect(actionExecuteRequestSchema.safeParse(request).success).toBe(true)
    expect(actionExecuteRequestSchema.safeParse({ ...request, target: { kind: 'agent', name: 'x' } }).success).toBe(false)
    expect(actionExecuteRequestSchema.safeParse({ ...request, agentHistory: undefined }).success).toBe(false)
    expect(requestSchemas['actions.script'].safeParse(request).success).toBe(false)
  })
  it('registers agent.historyMessage in every place a backend method needs', () => {
    expect(requestSchemas['agent.historyMessage']).toBe(agentHistoryMessageSchema)
    expect(methodPolicies['agent.historyMessage']).toMatchObject({ kind: 'unary', lane: 'metadata' })
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1 }).success).toBe(true)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, stepId: 0, runDate: 20261122 }).success).toBe(true)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, stepId: 2, runDate: 20240229 }).success).toBe(true)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 0 }).success).toBe(false)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, stepId: -1 }).success).toBe(false)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, runDate: 19891231 }).success).toBe(false)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, runDate: 20260229 }).success).toBe(false)
    expect(agentHistoryMessageSchema.safeParse({ connectionId: uuid, requestId: uuid, jobId: nightly, instanceId: 1, runDate: 20261301 }).success).toBe(false)
    expect(isValidHistoryRunDate(20261122)).toBe(true)
    expect(isValidHistoryRunDate(20260229)).toBe(false)
    expect(parseHistoryRunDate('2026-11-22 14:00:00')).toBe(20261122)
    expect(parseHistoryRunDate('2026-02-29 14:00:00')).toBeUndefined()
    expect(parseHistoryRunDate('')).toBeUndefined()
    expect(isHistoryMessageCut('short')).toBe(false)
    expect(isHistoryMessageCut('x'.repeat(agentLimits.gridMessageChars - 1) + '…')).toBe(true)
  })
  it('offers Delete History as msdb allows it', () => {
    const base = { checked: 1, live: true } as const
    expect(deleteHistoryUnavailable({ ...base, role: 'sysadmin' })).toBeUndefined()
    expect(deleteHistoryUnavailable({ ...base, role: 'operator' })).toBeUndefined()
    expect(deleteHistoryUnavailable({ ...base, role: 'user', purge: true })).toBeUndefined()
    expect(deleteHistoryUnavailable({ ...base, role: 'user' })).toContain('SQLAgentOperatorRole')
    expect(deleteHistoryUnavailable({ ...base, role: 'unknown' })).toContain('Reading')
    expect(deleteHistoryUnavailable({ ...base, role: 'sysadmin', checked: 0 })).toContain('Check')
    // A job shows as checked before the list that says which has been read: it is not asked for again.
    expect(deleteHistoryUnavailable({ ...base, role: 'sysadmin', checked: 0, unread: true })).toBe('The jobs have not been read yet.')
    expect(deleteHistoryUnavailable({ ...base, role: 'sysadmin', checked: agentLimits.historyJobs + 1 })).toContain(String(agentLimits.historyJobs))
    expect(deleteHistoryUnavailable({ ...base, role: 'sysadmin', live: false })).toContain('Connect')
  })
  it("offers View History on the Agent node, the Jobs folder and a job, with no release gate (AG-9)", () => {
    const entries = logViewerCommandEntries()
    for (const id of ['agent.viewHistory', 'agent.refreshHistory', 'agent.deleteHistory'] as const) {
      expect(commandDescriptor(id).precondition).toBe(entries[id].precondition)
      expect(entries[id].precondition).not.toContain('agentEnabled')
    }
    const [placement] = commandDescriptor('agent.viewHistory').menus!
    const when = compileWhen(placement.when!)
    const on = (keys: Record<string, unknown>) => evaluateWhen(when, { explorerServerLost: false, ...keys } as never)
    expect(on({ explorerNode: 'agent' }) && on({ explorerNode: 'agentJob' }) && on({ explorerNode: 'folder', explorerFolder: 'agentJobs' })).toBe(true)
    expect(on({ explorerNode: 'folder', explorerFolder: 'agentAlerts' }) || on({ explorerNode: 'database' }) || on({ explorerNode: 'agent', explorerServerLost: true })).toBe(false)
  })
  it('reads a Delete History answer as its outcome line', () => {
    expect(deleteOutcome({ ok: true, value: { steps: [], messages: ['14226: 12 history entries purged.'], elapsedMs: 1 } }, 2)).toEqual({ ok: true, line: `${logViewerText.deleted(2)} 14226: 12 history entries purged.` })
    expect(deleteOutcome({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'No.', retryable: false } } }, 1)).toEqual({ ok: false, code: 'PERMISSION_DENIED', message: 'No.' })
    expect(deleteOutcome({ ok: false, code: 'BACKEND_LOST', error: 'gone' } as never, 1)).toEqual({ ok: false, code: 'BACKEND_LOST', message: logViewerText.lost })
    expect(deleteOutcome(undefined, 1)).toEqual({ ok: false, message: logViewerText.lost })
    // Only older rows: the line says so, rather than that all of their history went.
    expect(deleteOutcome({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }, 3, undefined, { count: 30, unit: 1 })).toEqual({ ok: true, line: 'Deleted the history older than 30 days of 3 jobs.' })
    expect(logViewerText.deletedOlder(1, 1, 3)).toBe('Deleted the history older than 1 month of 1 job.')
  })
})

describe('the Log File Viewer', () => {
  it('opens one viewer per connection with every job, the checked jobs or a job by name, and reads the role', async () => {
    const { logViewer, handle, api, documents } = viewer()
    api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true, purgeHistory: true } as never } })
    const id = logViewer.open('c1')
    expect(documents.get(id)).toMatchObject({ kind: 'agentLogViewer' })
    expect(handle().spec).toMatchObject({ source: 'agent.history', args: { days: 7 } })
    await settled()
    expect(logViewer.role(id)).toBe('sysadmin')
    // The same server again shows the open viewer, with the jobs asked for.
    expect(logViewer.open('c1', { jobs: [backup.toUpperCase()] })).toBe(id)
    expect(handle().args.at(-1)).toEqual({ jobs: [backup], days: 7 })
    // A job's menu names it: nothing is read until the jobs list says its id.
    logViewer.open('c1', { jobName: 'Nightly' })
    expect(handle().args.at(-1)).toEqual({ jobs: [], days: 7 })
    handle().tables.set('agent.history.list:2', jobsTable([[backup.toUpperCase(), 'Backup', 'sa', 'Yes', 'Yes'], [nightly.toUpperCase(), 'Nightly', 'sa', 'No', 'Yes']]))
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, status: [{ id: 'historyMaxRows', value: 1000 }, { id: 'historyMaxRowsPerJob', value: 100 }] }] })
    await settled()
    expect(logViewer.get(id)).toMatchObject({ checked: [nightly], caps: { maxRows: 1000, perJob: 100 }, jobs: [{ id: backup, name: 'Backup', running: true }, { id: nightly, name: 'Nightly', running: false }] })
    expect(logViewer.get(id)).not.toHaveProperty('pendingJob')
    expect(handle().args.at(-1)).toEqual({ jobs: [nightly], days: 7 })
  })
  it('counts the removed last runs the runs grid lists, says what deletes history, and opens Agent Properties on History', async () => {
    const { logViewer, tick, logViewerAgentProperties } = viewer()
    const id = logViewer.open('c1', { jobs: [backup] })
    tick(1, [{ id: 'historyMaxRows', value: 1000 }, { id: 'historyMaxRowsPerJob', value: 100 }, { id: 'historyRemovedRuns', value: 2 }])
    await settled()
    const state = logViewer.get(id)!
    expect(state.removed).toBe(2)
    expect(removedRunsText(2, state.caps)).toEqual({
      text: "2 runs have no history left in msdb: SQL Server Agent's history limits, Delete History or a purge deleted their history, so only their start and outcome are known.",
      title: 'SQL Server Agent keeps at most 1,000 history rows, 100 per job, deleting the oldest as jobs run; Delete History and history purges delete rows too. Raise the limits in SQL Server Agent Properties › History to keep more.'
    })
    // Limits that are off (-1) cannot be what deleted them; unread limits are only pointed at.
    expect(removedRunsText(1, { maxRows: -1 })).toEqual({
      text: "1 run has no history left in msdb: SQL Server Agent's history limits, Delete History or a purge deleted it, so only its start and outcome are known.",
      title: "SQL Server Agent's history limits are off, so Delete History or a history purge deleted this history."
    })
    expect(removedRunsText(1).title).toBe("SQL Server Agent's history limits, Delete History or a history purge deleted this history. SQL Server Agent Properties › History shows the limits.")
    expect(removedRunDetails(state.caps)).toBe("Only this run's start and outcome are left, stored as the job's last run. Its steps, duration and messages are no longer in msdb's job history.\n\n"
      + 'SQL Server Agent keeps at most 1,000 history rows, 100 per job, deleting the oldest as jobs run; Delete History and history purges delete rows too. Raise the limits in SQL Server Agent Properties › History to keep more.')
    expect(logViewer.canOpenAgentProperties(id)).toBe(true)
    logViewer.openAgentProperties(id)
    expect(logViewerAgentProperties).toHaveBeenCalledWith('c1')
    logViewerAgentProperties.mockImplementationOnce(() => { throw new Error('Object Explorer does not list SQL Server Agent for this server.') })
    logViewer.openAgentProperties(id)
    expect(logViewer.get(id)?.propertiesError).toBe('Object Explorer does not list SQL Server Agent for this server.')
    // A sample without the status clears the count.
    tick(2, [{ id: 'historyMaxRows', value: 1000 }])
    await settled()
    expect(logViewer.get(id)?.removed).toBeUndefined()
  })
  it('keeps how many checked jobs the history cap left unread, until a sample says none', async () => {
    const { logViewer, tick } = viewer()
    const id = logViewer.open('c1')
    tick(1, [{ id: 'historyMaxRows', value: 1000 }, { id: 'historySkippedJobs', value: 3 }])
    await settled()
    expect(logViewer.get(id)?.skipped).toBe(3)
    tick(2, [{ id: 'historyMaxRows', value: 1000 }])
    await settled()
    expect(logViewer.get(id)?.skipped).toBeUndefined()
  })
  it('checks no job when two share the name a job node names, and says so', async () => {
    const { logViewer, handle } = viewer()
    const id = logViewer.open('c1', { jobName: 'Backup' })
    handle().tables.set('agent.history.list:2', jobsTable([[backup.toUpperCase(), 'Backup', 'sa', 'No', 'Yes'], [uuid.toUpperCase(), 'Backup', 'sa', 'No', 'Yes']]))
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000 }] })
    await settled()
    expect(logViewer.get(id)).toMatchObject({ checked: [], note: logViewerText.ambiguous('Backup') })
    expect(logViewer.get(id)).not.toHaveProperty('pendingJob')
  })
  it("forgets the old server's checked jobs and reads the role again when the viewer moves to another connection", async () => {
    const { logViewer, handle, api, documents, connect, tick } = viewer()
    connect(connectionInfo('c2'))
    api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: true, msdbAccess: true, purgeHistory: true } as never } })
    const id = logViewer.open('c1', { jobs: [backup] })
    handle().tables.set('agent.history.list:2', jobsTable([[nightly, 'Nightly', 'sa', 'No', 'Yes'], [backup, 'Backup', 'sa', 'No', 'Yes']]))
    tick(1)
    await settled()
    expect(api.agentProfile).toHaveBeenCalledTimes(1)
    logViewer.askDelete(id)
    expect(logViewer.get(id)?.confirm).toBeDefined()
    documents.update(id, { connectionId: 'c2' })
    await settled()
    expect(logViewer.get(id)).toMatchObject({ connectionId: 'c2', jobs: [] })
    expect(logViewer.get(id)?.checked).toBeUndefined()
    // The confirmation listed the old connection's checked jobs: it closes rather than widen to All jobs.
    expect(logViewer.get(id)?.confirm).toBeUndefined()
    expect(handle().args.at(-1)).toEqual({ days: 7 })
    expect(api.agentProfile).toHaveBeenCalledTimes(2)
    expect(api.agentProfile.mock.calls.at(-1)?.[0]).toMatchObject({ connectionId: 'c2' })
  })
  it('checks jobs up to historyJobs, reads every job as All jobs, and refuses more', async () => {
    const { logViewer, handle, tick } = viewer()
    const id = logViewer.open('c1')
    const rows = Array.from({ length: agentLimits.historyJobs + 2 }, (_, at) => [`00000000-0000-0000-0000-${String(at).padStart(12, '0')}`, `Job ${at}`, 'sa', 'No', 'Yes'])
    handle().tables.set('agent.history.list:2', jobsTable(rows))
    tick(1)
    await settled()
    expect(logViewer.allChecked(id)).toBe(true)
    // Unchecking one of all would check more than historyJobs: refused, with a note.
    logViewer.toggleJob(id, rows[0][0])
    expect(logViewer.get(id)).toMatchObject({ note: logViewerText.tooMany })
    expect(logViewer.get(id)).not.toHaveProperty('checked')
    logViewer.toggleJob(id, undefined)
    expect(logViewer.allChecked(id)).toBe(false)
    expect(handle().args.at(-1)).toEqual({ jobs: [], days: 7 })
    logViewer.toggleJob(id, rows[1][0])
    expect(logViewer.allChecked(id)).toBe('mixed')
    expect(logViewer.isChecked(id, rows[1][0])).toBe(true)
    logViewer.setOutcome(id, 'failed')
    logViewer.setText(id, 'boom')
    logViewer.setStep(id, 3)
    logViewer.setDays(id, undefined)
    expect(handle().args.at(-1)).toEqual({ jobs: [rows[1][0]], outcome: 'failed', text: 'boom', step: 3 })
    expect(logViewer.activeFilters(id)).toBe(4)
    logViewer.clearFilters(id)
    expect(handle().args.at(-1)).toEqual({ jobs: [rows[1][0]], days: 7 })
  })
  it("reads a kept run's message again when the viewer gets a connection back", async () => {
    const { logViewer, api, documents, connect } = viewer()
    connect(connectionInfo('c2'))
    const id = logViewer.open('c1')
    const grid = { snapshot: { activeKey: `${nightly}:15` } as Record<string, unknown>, subscribe() { return () => {} }, getSnapshot() { return this.snapshot } }
    api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { elapsedMs: 1, message: 'The job failed.' } })
    logViewer.attachRuns(id, grid as never)
    await settled()
    documents.update(id, { connectionId: undefined })
    await settled()
    const reads = api.agentHistoryMessage.mock.calls.length
    // Lost then given a new connection: the run stays, so its message is read again on the new one rather than left reading.
    documents.update(id, { connectionId: 'c2' })
    await settled()
    expect(logViewer.get(id)?.run).toEqual({ job: nightly, instance: 15 })
    expect(api.agentHistoryMessage.mock.calls.length).toBe(reads + 1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'c2', jobId: nightly, instanceId: 15 }))
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:15`, state: 'ready', text: 'The job failed.' })
  })
  it('reads the selected row\'s whole message, and retries a failed read', async () => {
    const { logViewer, handle, api } = viewer()
    const id = logViewer.open('c1')
    const grid = { listeners: [] as (() => void)[], snapshot: { activeKey: `${nightly}:15` } as Record<string, unknown>, subscribe(listener: () => void) { this.listeners.push(listener); return () => {} }, getSnapshot() { return this.snapshot } }
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, error: { code: 'TIMEOUT', message: 'Timed out.', retryable: true } } })
    logViewer.attachRuns(id, grid as never)
    await settled()
    expect(handle().args.at(-1)).toEqual({ days: 7, run: { job: nightly, instance: 15 } })
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'c1', jobId: nightly, instanceId: 15 }))
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:15`, state: 'failed', text: 'Timed out.' })
    api.agentHistoryMessage.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, message: 'The job failed.' } })
    logViewer.retryMessage(id)
    await settled()
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:15`, state: 'ready', text: 'The job failed.' })
  })
  it('deletes the checked jobs\' history behind a confirmation, and keeps a refusal in it', async () => {
    const { logViewer, handle, api, commands, tick, notifications } = viewer()
    api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: false, msdbAccess: true, operatorRole: true, purgeHistory: true } as never } })
    const id = logViewer.open('c1', { jobs: [nightly] })
    handle().tables.set('agent.history.list:2', jobsTable([[nightly, 'Nightly', 'sa', 'No', 'Yes'], [backup, 'Backup', 'sa', 'No', 'Yes']]))
    tick(1)
    await settled()
    expect(logViewer.canDelete(id)).toBe(true)
    await commands.execute('agent.deleteHistory', { tabId: id }, 'api')
    expect(logViewer.get(id)?.confirm).toMatchObject({ scope: 'older', count: 30, unit: 1, running: false })
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'Refused.', retryable: false } } })
    logViewer.setConfirm(id, { scope: 'all' })
    await logViewer.confirmDelete(id)
    expect(api.executeObjectAction).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'deleteJobHistory', connectionId: 'c1', target: { kind: 'agent' }, agentHistory: { jobs: [nightly], all: true } }))
    expect(logViewer.get(id)?.confirm).toMatchObject({ running: false, error: { code: 'PERMISSION_DENIED', message: 'Refused.' } })
    api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: ['3 history entries purged.'], elapsedMs: 1 } })
    logViewer.setConfirm(id, { scope: 'older', count: 2, unit: 2 })
    // A selected run whose message shows: after the delete its message is read again, not left reading.
    const grid = { snapshot: { activeKey: `${nightly}:15` } as Record<string, unknown>, subscribe() { return () => {} }, getSnapshot() { return this.snapshot } }
    api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { elapsedMs: 1, message: 'The job failed.' } })
    logViewer.attachRuns(id, grid as never)
    await settled()
    const reads = api.agentHistoryMessage.mock.calls.length
    const refreshes = handle().refreshes
    await logViewer.confirmDelete(id)
    await settled()
    expect(api.agentHistoryMessage.mock.calls.length).toBe(reads + 1)
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:15`, state: 'ready', text: 'The job failed.' })
    expect(api.executeObjectAction).toHaveBeenLastCalledWith(expect.objectContaining({ agentHistory: { jobs: [nightly], olderThan: { count: 2, unit: 2 } } }))
    expect(logViewer.get(id)).not.toHaveProperty('confirm')
    expect(documentToast(notifications, id)).toContain(`${logViewerText.deletedOlder(1, 2, 2)} 3 history entries purged.`)
    expect(handle().refreshes).toBe(refreshes + 1)
  })
  it('offers no Delete History to a login msdb lets read only', async () => {
    const { logViewer, api, commands } = viewer()
    api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { sysadmin: false, msdbAccess: true, readerRole: true, purgeHistory: false } as never } })
    const id = logViewer.open('c1')
    await settled()
    expect(logViewer.deleteUnavailable(id)).toBeDefined()
    await commands.execute('agent.deleteHistory', { tabId: id }, 'api')
    expect(logViewer.get(id)).not.toHaveProperty('confirm')
  })

  it('tracks step ownership across run switches, ignores stale ticks/clicks, preserves skipped on resorted ticks, and avoids redundant refresh on live views', async () => {
    const { logViewer, handle, api } = viewer()
    api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { elapsedMs: 1, message: 'Outcome message.' } })
    const stepCols = liveProbes['agent.history.list'].tables![1].columns.map(col => col.id)
    const stepsTable = (rows: Record<string, string>[]): LiveTable => {
      const cells = rows.map(row => stepCols.map(col => row[col] ?? ''))
      return {
        handle: { getWindow: async (first: number, count: number) => { const slice = cells.slice(first, first + count); return { first, count: slice.length, colStart: 0, colEnd: stepCols.length, text: slice.flat(), flags: new Uint8Array(slice.length * stepCols.length) } } },
        descriptor: { rowsAvailable: rows.length, columns: stepCols.map(() => ({})) }
      } as unknown as LiveTable
    }
    const id = logViewer.open('c1')
    const emptySteps = stepsTable([])
    handle().tables.set('agent.history.list:1', emptySteps)
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, status: [{ id: 'historySkippedJobs', value: 2 }] }] })
    await settled()
    expect(logViewer.get(id)?.skipped).toBe(2)

    // Select Run A (Nightly:12) while table 1 is still empty: stepsWaiting is loading, and no redundant refresh is sent.
    const runsListeners: (() => void)[] = []
    const runsGrid = { snapshot: { activeKey: `${nightly}:12` } as Record<string, unknown>, subscribe(listener: () => void) { runsListeners.push(listener); return () => {} }, getSnapshot() { return this.snapshot } }
    logViewer.attachRuns(id, runsGrid as never)
    await settled()
    expect(handle().refreshes).toBe(0)
    expect(logViewer.stepsWaiting(id)).toEqual({ kind: 'loading', text: "Reading the run's steps…" })

    // Recompute tick (resorted: true) delivers Run A's steps: skipped is preserved, stepsFor and headStep populate.
    const runASteps = stepsTable([
      { stepInstance: '12', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:00:00', stepDuration: '00:04:18', stepJobId: nightly },
      { stepInstance: '11', stepId: '1', stepName: 'Load', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:01:00', stepDuration: '00:03:18', stepJobId: nightly }
    ])
    handle().tables.set('agent.history.list:1', runASteps)
    handle().deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.skipped).toBe(2)
    expect(logViewer.get(id)?.stepsFor).toBe(`${nightly}:12`)
    expect(logViewer.get(id)?.headStep).toMatchObject({ instance: 12, stepId: '0', outcome: 'Failed' })
    expect(logViewer.stepsWaiting(id)).toBeUndefined()

    // Switch to Run B (Backup:5): stepsFor and headStep clear immediately, table 1 gridState resets scroll/selection while preserving widths/sized, and loading shows.
    const stepGridState = logViewer.gridState(id, 1)
    stepGridState.topRow = 7
    stepGridState.pushed = { from: 140, activeRow: undefined }
    stepGridState.widths = new Float64Array([140])
    stepGridState.sized = true
    api.agentHistoryMessage.mockClear()
    runsGrid.snapshot = { activeKey: `${backup}:5` }
    runsListeners.forEach(fn => fn())
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    expect(logViewer.get(id)?.headStep).toBeUndefined()
    expect(logViewer.gridState(id, 1).topRow).toBe(0)
    expect(logViewer.gridState(id, 1).pushed).toBeUndefined()
    expect(logViewer.gridState(id, 1).widths?.[0]).toBe(140)
    expect(logViewer.gridState(id, 1).sized).toBe(true)
    expect(logViewer.stepsWaiting(id)).toEqual({ kind: 'loading', text: "Reading the run's steps…" })
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: backup, instanceId: 5 }))

    // An in-flight non-resorted tick carrying 0 rows (from before selection) does not flash empty; loading stays until recompute lands.
    handle().tables.set('agent.history.list:1', emptySteps)
    handle().deliver({ type: 'live.tick', seq: 3, sampledAt: 3, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    expect(logViewer.stepsWaiting(id)).toEqual({ kind: 'loading', text: "Reading the run's steps…" })

    // An in-flight tick carrying Run A's steps is ignored; attaching/clicking a stale step grid never queries Run B + Run A's instance.
    handle().tables.set('agent.history.list:1', runASteps)
    handle().deliver({ type: 'live.tick', seq: 4, sampledAt: 4, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    logViewer.attachSteps(id, { subscribe: () => () => {}, getSnapshot: () => ({ activeKey: '11', table: runASteps, selection: { active: { row: 1, col: 0 } } }) } as never)
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)

    // Recompute tick delivers Run B's steps: stepsFor and headStep update to Run B.
    const runBSteps = stepsTable([
      { stepInstance: '5', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Succeeded', stepStarted: '2026-11-22 13:00:00', stepDuration: '00:01:02', stepJobId: backup }
    ])
    handle().tables.set('agent.history.list:1', runBSteps)
    handle().deliver({ type: 'live.tick', seq: 5, sampledAt: 5, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBe(`${backup}:5`)
    expect(logViewer.get(id)?.headStep).toMatchObject({ instance: 5, outcome: 'Succeeded' })
    expect(logViewer.stepsWaiting(id)).toBeUndefined()

    // When an already-verified run's steps drop to 0 rows (e.g. Delete History purged it), headStep clears and the empty grid mounts (stepsWaiting stays undefined).
    handle().tables.set('agent.history.list:1', emptySteps)
    handle().deliver({ type: 'live.tick', seq: 6, sampledAt: 6, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBe(`${backup}:5`)
    expect(logViewer.get(id)?.headStep).toBeUndefined()
    expect(logViewer.stepsWaiting(id)).toBeUndefined()

    // A transient RESULT_RELEASED from getWindow during a rapid run switch is ignored cleanly with no unhandled rejection.
    const releasedSteps = {
      handle: { getWindow: async () => { throw Object.assign(new Error('Result released.'), { code: 'RESULT_RELEASED' }) } },
      descriptor: { rowsAvailable: 1, columns: stepCols.map(() => ({})) }
    } as unknown as LiveTable
    runsGrid.snapshot = { activeKey: `${nightly}:12` }
    runsListeners.forEach(fn => fn())
    handle().tables.set('agent.history.list:1', releasedSteps)
    handle().deliver({ type: 'live.tick', seq: 7, sampledAt: 7, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    expect(logViewer.stepsWaiting(id)).toEqual({ kind: 'loading', text: "Reading the run's steps…" })

    // In-memory filter changes do not send refresh: true, while SQL-rereading filter changes (days) do so they bypass the load guard.
    expect(handle().refreshes).toBe(0)
    logViewer.setOutcome(id, 'failed')
    expect(handle().refreshes).toBe(0)
    logViewer.setDays(id, 30)
    expect(handle().refreshes).toBe(1)

    // A >rowCap run sorted so its key row falls past rowCap: accepted on a non-recompute SQL tick after a different-job switch,
    // and after at most one in-flight tick on a same-job switch, so it never spins forever.
    const truncatedSteps = (job: string, instance: string): LiveTable => {
      const cells = [stepCols.map(col => ({ stepInstance: instance, stepId: '999', stepName: 'Late step', stepOutcome: 'Succeeded', stepJobId: job }[col] ?? ''))]
      return {
        handle: { getWindow: async () => ({ first: 0, count: 1, colStart: 0, colEnd: stepCols.length, text: cells.flat(), flags: new Uint8Array(stepCols.length) }) },
        descriptor: { rowsAvailable: 1, truncated: true, columns: stepCols.map(() => ({})) }
      } as unknown as LiveTable
    }
    runsGrid.snapshot = { activeKey: `${backup}:90` }
    runsListeners.forEach(fn => fn())
    await settled()
    handle().tables.set('agent.history.list:1', truncatedSteps(backup, '1050'))
    handle().deliver({ type: 'live.tick', seq: 8, sampledAt: 8, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBe(`${backup}:90`)
    // Same-job switch skips at most 1 non-recompute truncated tick (in-flight old run), then accepts the next fresh tick.
    runsGrid.snapshot = { activeKey: `${backup}:91` }
    runsListeners.forEach(fn => fn())
    await settled()
    handle().tables.set('agent.history.list:1', truncatedSteps(backup, '1051'))
    handle().deliver({ type: 'live.tick', seq: 9, sampledAt: 9, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    handle().tables.set('agent.history.list:1', truncatedSteps(backup, '1052'))
    handle().deliver({ type: 'live.tick', seq: 10, sampledAt: 10, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBe(`${backup}:91`)

    // Bounded emptySkipped: at most 1 non-recompute 0-row tick is skipped while stepsFor is unset, then the 2nd is accepted.
    runsGrid.snapshot = { activeKey: `${backup}:92` }
    runsListeners.forEach(fn => fn())
    await settled()
    handle().tables.set('agent.history.list:1', stepsTable([]))
    handle().deliver({ type: 'live.tick', seq: 11, sampledAt: 11, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBeUndefined()
    handle().tables.set('agent.history.list:1', stepsTable([]))
    handle().deliver({ type: 'live.tick', seq: 12, sampledAt: 12, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(logViewer.get(id)?.stepsFor).toBe(`${backup}:92`)

    // Error log window changes: non-truncated windowed->windowed recomputes without refresh, while All->windowed (needs clock)
    // and truncated error log window changes pass { refresh: true }.
    logViewer.toggleLog(id, 0)
    const errorHandle = logViewer.errorLogHandle(id) as unknown as FakeLiveHandle
    expect(errorHandle.refreshes).toBe(0)
    logViewer.setDays(id, 1)
    expect(errorHandle.refreshes).toBe(0)
    logViewer.setDays(id, undefined)
    expect(errorHandle.refreshes).toBe(0)
    logViewer.setDays(id, 7)
    expect(errorHandle.refreshes).toBe(1)
    errorHandle.tables.set('agent.errorLog.read:0', { descriptor: { rowsAvailable: 100, truncated: true, columns: [] } } as unknown as LiveTable)
    logViewer.setDays(id, 1)
    expect(errorHandle.refreshes).toBe(2)

    // An ended view still calls refresh when filters change so it restarts with the new args.
    const beforeEnded = handle().refreshes
    handle().set({ status: 'ended', probes: {}, ended: { ended: 'failed', code: 'SQL_ERROR', message: 'boom' } as never })
    logViewer.setOutcome(id, 'succeeded')
    expect(handle().refreshes).toBe(beforeEnded + 1)
  })

  it('skips agent.historyMessage when grid text is not cut and passes stepId/runDate when truncated', async () => {
    const { logViewer, handle, api } = viewer()
    const id = logViewer.open('c1')
    const tableOf = (index: number, rows: Record<string, string>[]): LiveTable => {
      const cols = liveProbes['agent.history.list'].tables![index].columns.map(col => col.id)
      const cells = rows.map(row => cols.map(col => row[col] ?? ''))
      return {
        handle: { getWindow: async (first: number, count: number) => { const slice = cells.slice(first, first + count); return { first, count: slice.length, colStart: 0, colEnd: cols.length, text: slice.flat(), flags: new Uint8Array(slice.length * cols.length) } } },
        descriptor: { rowsAvailable: rows.length, columns: cols.map(() => ({})) }
      } as unknown as LiveTable
    }
    const cut = 'E'.repeat(agentLimits.gridMessageChars - 1) + '…'
    const runs = tableOf(0, [
      { runKey: `${nightly}:12`, runDate: '2026-11-22 14:00:00', runJob: 'Nightly', runOutcome: 'Failed', runMessage: 'Short outcome message.' },
      { runKey: `${backup}:20`, runDate: '2026-11-23 02:30:00', runJob: 'Backup', runOutcome: 'Succeeded', runMessage: cut },
      { runKey: `${nightly}:30`, runDate: '2026-11-24 08:00:00', runJob: 'Nightly', runOutcome: 'In progress', runMessage: 'This job is still running; its outcome row is written when it finishes.' }
    ])
    const steps12 = tableOf(1, [
      { stepInstance: '12', stepId: '0', stepName: '(Job outcome)', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:00:00', stepMessage: 'Short outcome message.', stepJobId: nightly },
      { stepInstance: '11', stepId: '2', stepName: 'Load', stepOutcome: 'Failed', stepStarted: '2026-11-22 14:01:00', stepMessage: cut, stepJobId: nightly },
      { stepInstance: '10', stepId: '1', stepName: 'Extract', stepOutcome: 'Succeeded', stepStarted: '2026-11-22 14:00:10', stepMessage: 'Extracted 5 rows.', stepJobId: nightly }
    ])
    const steps30 = tableOf(1, [
      { stepInstance: '30', stepId: '1', stepName: 'Extract', stepOutcome: 'Succeeded', stepStarted: '2026-11-24 08:00:00', stepMessage: 'Step 1 finished cleanly.', stepJobId: nightly }
    ])
    api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { elapsedMs: 1, message: cut + ' Full error.' } })
    const runsListeners: (() => void)[] = []
    const runsGrid = {
      snapshot: { activeKey: `${nightly}:12`, table: runs, selection: { active: { row: 0, col: 0 } } } as Record<string, unknown>,
      subscribe(listener: () => void) { runsListeners.push(listener); return () => {} },
      getSnapshot() { return this.snapshot }
    }
    logViewer.attachRuns(id, runsGrid as never)
    await settled()
    // Finished run with uncut message: ready immediately from table 0, zero RPCs.
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:12`, state: 'ready', text: 'Short outcome message.' })

    // Deliver steps for run 12 and select an uncut step -> still zero RPCs.
    handle().tables.set('agent.history.list:1', steps12)
    handle().deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
    await settled()
    const stepListeners: (() => void)[] = []
    const stepsGrid = {
      snapshot: { activeKey: '10', table: steps12, selection: { active: { row: 2, col: 0 } } } as Record<string, unknown>,
      subscribe(listener: () => void) { stepListeners.push(listener); return () => {} },
      getSnapshot() { return this.snapshot }
    }
    logViewer.attachSteps(id, stepsGrid as never)
    await settled()
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:10`, state: 'ready', text: 'Extracted 5 rows.' })

    // Select a truncated step -> calls agentHistoryMessage WITH stepId and runDate.
    stepsGrid.snapshot = { activeKey: '11', table: steps12, selection: { active: { row: 1, col: 0 } } }
    stepListeners.forEach(fn => fn())
    await settled()
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith({ connectionId: 'c1', requestId: expect.any(String), jobId: nightly, instanceId: 11, stepId: 2, runDate: 20261122 })
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:11`, state: 'ready', text: cut + ' Full error.' })

    // Select a finished run with a truncated runMessage -> calls agentHistoryMessage WITH stepId: 0 and runDate.
    api.agentHistoryMessage.mockClear()
    runsGrid.snapshot = { activeKey: `${backup}:20`, table: runs, selection: { active: { row: 1, col: 0 } } }
    runsListeners.forEach(fn => fn())
    await settled()
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith({ connectionId: 'c1', requestId: expect.any(String), jobId: backup, instanceId: 20, stepId: 0, runDate: 20261123 })

    // Select an In progress run (table 0 holds synthetic text) -> waits for headStep from table 1 and skips RPC when headStep.message is uncut.
    api.agentHistoryMessage.mockClear()
    runsGrid.snapshot = { activeKey: `${nightly}:30`, table: runs, selection: { active: { row: 2, col: 0 } } }
    runsListeners.forEach(fn => fn())
    await settled()
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
    handle().tables.set('agent.history.list:1', steps30)
    handle().deliver({ type: 'live.tick', seq: 2, sampledAt: 2, samples: [{ probe: 'agent.history.list', costMs: 0, effectiveIntervalMs: 15_000, resorted: true, tables: [{ table: 1 } as never] }] })
    await settled()
    expect(api.agentHistoryMessage).not.toHaveBeenCalled()
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:30`, state: 'ready', text: 'Step 1 finished cleanly.' })

    // A transient RESULT_RELEASED getWindow error or empty window on table 0 falls back to agentHistoryMessage instead of stranding message undefined.
    api.agentHistoryMessage.mockClear()
    api.agentHistoryMessage.mockResolvedValue({ ok: true, value: { elapsedMs: 1, message: 'Fallback message.' } })
    const transientTable = {
      handle: { getWindow: async () => { throw Object.assign(new Error('released'), { code: 'RESULT_RELEASED' }) } },
      descriptor: { rowsAvailable: 1, columns: [] }
    } as unknown as LiveTable
    runsGrid.snapshot = { activeKey: `${nightly}:40`, table: transientTable, selection: { active: { row: 0, col: 0 } } }
    runsListeners.forEach(fn => fn())
    await settled()
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'c1', jobId: nightly, instanceId: 40 }))
    expect(logViewer.get(id)?.message).toEqual({ key: `${nightly}:40`, state: 'ready', text: 'Fallback message.' })

    api.agentHistoryMessage.mockClear()
    const emptyWindowTable = {
      handle: { getWindow: async () => ({ first: 0, count: 0, colStart: 0, colEnd: 0, text: [], flags: new Uint8Array(0) }) },
      descriptor: { rowsAvailable: 1, columns: [] }
    } as unknown as LiveTable
    runsGrid.snapshot = { activeKey: `${backup}:41`, table: emptyWindowTable, selection: { active: { row: 0, col: 0 } } }
    runsListeners.forEach(fn => fn())
    await settled()
    expect(api.agentHistoryMessage).toHaveBeenCalledTimes(1)
    expect(api.agentHistoryMessage).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'c1', jobId: backup, instanceId: 41 }))
    expect(logViewer.get(id)?.message).toEqual({ key: `${backup}:41`, state: 'ready', text: 'Fallback message.' })
  })
})
