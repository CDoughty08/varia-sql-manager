// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { TablePropertiesModel } from '../src/shared/actions/tables'
import type { ApiResult } from '../src/shared/contracts'
import { displayText } from '../src/shared/explorer/refs'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { focusJobDocument } from '../src/renderer/src/agent/JobDocumentService'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import DatabaseProperties from '../src/renderer/src/properties/DatabaseProperties'
import TableProperties from '../src/renderer/src/properties/TableProperties'
import { databaseModel } from './fixtures/database-properties'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); document.body.replaceChildren() })

const job: AgentJobDocumentModel = {
  job: {
    jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly load', enabled: true, description: '', category: 'Data Collector', owner: 'sa',
    emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 2, deleteLevel: 0,
    created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastRun: '2026-11-20T02:00:00', lastOutcome: 1
  },
  login: 'sa', sysadmin: true, platform: 'windows', categories: ['Data Collector'], operators: [], owners: ['sa'], steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL' }], alerts: [], alertsEditable: true,
  mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Ops' }
}
const table: TablePropertiesModel = {
  general: { name: 'Orders', schema: 'dbo', created: '2026-01-01T00:00:00.000', systemObject: false, ansiNulls: true, replicated: false, lockEscalation: 'TABLE', memoryOptimized: false, fileTable: false, external: false, id: 901 },
  storage: { rowCount: 1200, dataSpaceKb: 72, indexSpaceKb: 16, compression: 'PAGE', filegroup: 'PRIMARY', partitioned: false, partitions: [], partitionsTruncated: false },
  changeTracking: { databaseEnabled: true, enabled: true, trackColumnsUpdated: false, primaryKey: true },
  permissions: [], permissionsTruncated: false, securityPredicates: [], securityPredicatesTruncated: false, extendedProperties: [], extendedPropertiesTruncated: false, level: 16
}

/** A page opened while its read is on its way: `answer` ends the read. */
async function opening(component: ComponentType<{ documentId: string }>, open: (fixture: ReturnType<typeof workbenchFixture>) => string) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  const waiting: ((value: ApiResult<ActionDescribeResult>) => void)[] = []
  fixture.api.describeObject.mockImplementation(() => new Promise<ApiResult<ActionDescribeResult>>(resolve => { waiting.push(resolve) }))
  const id = open(fixture), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  const workbench = { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, platform: 'win32' } as unknown as Workbench
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(component, { documentId: id }) })) })
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })
  const answer = async (value: ApiResult<unknown>) => { await act(async () => waiting.splice(0).forEach(resolve => resolve(value as ApiResult<ActionDescribeResult>))); await settled() }
  await settled()
  const texts = (selector: string) => [...host.querySelectorAll(selector)].map(element => element.textContent!.trim())
  /** Everything above the page's content whose place the read could move. */
  const shape = () => ({
    controls: [...host.querySelectorAll<HTMLElement>('.document-actions button')].map(button => button.getAttribute('aria-label') ?? button.textContent!.trim()),
    facts: [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].map(item => [item.querySelector('dt')!.textContent, item.querySelector<HTMLElement>('dd')!.dataset.reserve]),
    tabs: [...host.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => [tab.dataset.inspectorTab, !!tab.querySelector('.inspector-tab-count[data-room]')]),
    banner: texts('.document-banner').filter(text => text), vitals: host.querySelectorAll('.inspector-vitals-body').length
  })
  return { ...fixture, id, host, answer, texts, shape, off: () => [...host.querySelectorAll<HTMLButtonElement>('.document-actions button:disabled')].map(button => button.getAttribute('aria-label') ?? button.textContent!.trim()) }
}
const failure = { ok: false, code: 'TIMEOUT', error: 'The server did not answer in time.' } as const

describe('a page that is still being read', () => {
  it('has a job\'s tabs, facts, tools, Vitals and Save from the start, and the read moves none of them', async () => {
    const view = await opening(JobDocument, fixture => fixture.jobDocuments.openJob('c1', 'Nightly load'))
    const before = view.shape()
    expect(before.tabs).toEqual([['general', false], ['steps', true], ['schedules', true], ['notifications', true], ['history', true]])
    expect(before.facts.map(([label]) => label)).toEqual(['Last Run', 'Duration', 'Next Run', 'Owner'])
    expect(before.vitals).toBe(1)
    expect(before.controls).toContain('Save')
    expect(before.controls).not.toContain('Create')
    expect(view.host.querySelectorAll('.inspector-kpi-wait')).toHaveLength(4)
    expect(view.off()).toEqual(expect.arrayContaining(['Compare…', 'Copy to Server…', 'Start']))
    expect(view.texts('.document-progress')).toEqual(['Reading the job…'])
    // A tab chosen meanwhile is the one the job opens at.
    await act(async () => view.host.querySelector<HTMLElement>('[data-inspector-tab="notifications"]')!.click())
    expect(view.host.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('data-inspector-tab')).toBe('notifications')
    await view.answer({ ok: true, value: { agentJobDocument: job, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.host.querySelectorAll('.inspector-kpi-wait')).toHaveLength(0)
    expect(view.host.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('data-inspector-tab')).toBe('notifications')
  })
  it('keeps that page for a job that could not be read, with a dash for each fact', async () => {
    const view = await opening(JobDocument, fixture => fixture.jobDocuments.openJob('c1', 'Nightly load'))
    const before = view.shape()
    await view.answer(failure)
    expect({ ...view.shape(), banner: [] }).toEqual(before)
    expect(view.texts('.inspector-kpi-value')).toEqual(['—', '—', '—', '—'])
    expect(view.host.querySelector('.inline-error')!.textContent).toContain('did not answer in time')
  })
  it('gives New Job the header of its start panel, never a job\'s tabs or verbs, and hands the panel the focus', async () => {
    const view = await opening(JobDocument, fixture => fixture.jobDocuments.newJob('c1'))
    expect(view.shape()).toEqual({ controls: [], facts: [], tabs: [], banner: [], vitals: 0 })
    act(() => focusJobDocument(view.id))
    expect(document.activeElement).toBe(view.host.querySelector('.agent-job-awaited'))
    await view.answer({ ok: true, value: { agentJobDocument: { ...job, job: undefined, steps: [], alerts: undefined, jobs: ['Nightly load'], jobIds: [job.job!.jobId] }, elapsedMs: 1 } })
    expect(view.shape().controls).toEqual([])
    expect(document.activeElement).toBe(view.host.querySelector('.agent-job-start-choice'))
    expect(document.activeElement!.textContent).toContain('Blank job')
  })
  it('has a table\'s facts, Vitals and tab counts\' room from the start, and says what it reads in the header', async () => {
    const node = { id: 12, connectionId: 'c1', ref: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } }, kind: 'table', label: 'dbo.Orders', lost: false } as ExplorerMenuNode
    const view = await opening(TableProperties, fixture => fixture.tableProperties.open(node))
    const before = view.shape()
    // The two counted when their tabs are opened come last, and are listed before that.
    expect(before.facts.map(([label]) => label)).toEqual(['Rows', 'Total Space', 'Partitions', 'Columns', 'Indexes & Keys'])
    expect(before.facts.every(([, reserve]) => reserve)).toBe(true)
    expect(before.tabs.filter(([, room]) => room).map(([tab]) => tab)).toEqual(['storage', 'columns', 'indexes', 'dependencies', 'permissions', 'extendedProperties'])
    expect([before.vitals, before.banner]).toEqual([1, []])
    expect(view.texts('.document-progress')).toEqual(['Reading the table…'])
    await view.answer({ ok: true, value: { tableProperties: table, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.texts('.document-progress')).toEqual([''])
  })
  it('says what Database Properties reads in the header, with no line above the page', async () => {
    const node = { id: 12, connectionId: 'c1', ref: { type: 'object', object: { kind: 'database', name: 'AppData' } }, kind: 'database', label: displayText('AppData'), lost: false } as ExplorerMenuNode
    const view = await opening(DatabaseProperties, fixture => fixture.properties.open(node))
    expect(view.texts('.document-progress')).toEqual(['Reading the database…'])
    expect(view.host.querySelector('.document-status')).toBeNull()
    await view.answer({ ok: true, value: { databaseProperties: databaseModel(), elapsedMs: 1 } })
    expect(view.texts('.document-progress')).toEqual([''])
  })
})
