// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { agentAlertText, type AgentAlertDocumentModel } from '../src/shared/actions/agent-alert'
import { agentJobText, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { AgentOperatorDocumentModel, AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import type { AgentProxyDocumentModel, CredentialDocumentModel } from '../src/shared/actions/agent-proxy'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { TablePropertiesModel } from '../src/shared/actions/tables'
import type { ApiResult } from '../src/shared/contracts'
import { displayText } from '../src/shared/explorer/refs'
import AlertDocument from '../src/renderer/src/agent/AlertDocument'
import CredentialDocument from '../src/renderer/src/agent/CredentialDocument'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { focusJobDocument } from '../src/renderer/src/agent/JobDocumentService'
import OperatorDocument from '../src/renderer/src/agent/OperatorDocument'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
import ProxyDocument from '../src/renderer/src/agent/ProxyDocument'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { greyNotes } from '../src/renderer/src/dialogs/database-properties'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import NewDatabase from '../src/renderer/src/new-database/NewDatabase'
import { newDatabaseMessages } from '../src/renderer/src/new-database/NewDatabaseService'
import DatabaseProperties from '../src/renderer/src/properties/DatabaseProperties'
import TableProperties from '../src/renderer/src/properties/TableProperties'
import RestoreDatabase from '../src/renderer/src/restore/RestoreDatabase'
import { stylesheetRules } from './fixtures/css-rules'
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
const orders = { id: 12, connectionId: 'c1', ref: { type: 'object', object: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' } }, kind: 'table', label: 'dbo.Orders', lost: false } as ExplorerMenuNode
const appData = { id: 12, connectionId: 'c1', ref: { type: 'object', object: { kind: 'database', name: 'AppData' } }, kind: 'database', label: displayText('AppData'), lost: false } as ExplorerMenuNode
const always = { start: 0, end: 235959 }, who = { login: 'sa', sysadmin: true, platform: 'windows', mail: job.mail } as const
const dba = { id: 9, name: 'DBA', enabled: true, email: 'dba@example.test', pager: '', netSend: '', pagerDays: 127, weekday: always, saturday: always, sunday: always }
const severity17 = { id: 7, name: 'Severity 017', enabled: true, kind: 'event', messageId: 0, severity: 17 } as const
const notified = [{ alertId: 7, operatorId: 9, methods: 1 }], notifying = [{ id: job.job!.jobId, name: 'Nightly load', email: 'DBA', page: '', netSend: '' }]
const alert: AgentAlertDocumentModel = {
  ...who, operators: [{ name: 'DBA', enabled: true, email: true, pager: false, netSend: false, pagerDays: 127, weekday: always, saturday: always, sunday: always }], notifications: [{ operator: 'DBA', methods: 1 }], jobs: [], databases: ['master'],
  alert: { ...severity17, database: '', keyword: '', condition: '', wmiNamespace: '', wmiQuery: '', jobId: '', jobName: '', delay: 60, includeIn: 1, message: '', occurrences: 3, lastOccurred: '2026-11-20T02:00:00' }
}
const operator: AgentOperatorDocumentModel = { ...who, operator: dba, alerts: [severity17], notifications: notified, jobs: notifying }
const operators: AgentOperatorsModel = { ...who, operators: [dba], alerts: [severity17], notifications: notified, jobs: notifying }
const proxy: AgentProxyDocumentModel = {
  proxy: { id: 5, name: 'FileShareWriter', enabled: true, description: '', credential: 'FileShareWriterCred', credentialIdentity: 'CONTOSO\\svc-fswriter', subsystems: [3], principals: [{ name: 'CONTOSO\\etl', kind: 'login' }] },
  platform: 'windows', subsystems: [{ id: 3, name: 'CmdExec' }], credentials: [{ name: 'FileShareWriterCred', identity: 'CONTOSO\\svc-fswriter' }], credentialsTruncated: false, canCreateCredential: true,
  principalChoices: [{ name: 'CONTOSO\\etl', kind: 'login' }], references: [], referencesTruncated: false
}
const credential: CredentialDocumentModel = {
  credential: { id: 9, name: 'FileShareWriterCred', identity: 'CONTOSO\\svc-fswriter', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' },
  platform: 'box', providers: [], usedBy: [{ proxy: 'FileShareWriter', subsystems: ['CmdExec'], steps: [{ job: 'Export', stepId: 2, step: 'Upload' }] }], usedByTruncated: false
}
const created = { model: databaseModel(), canCreate: true, linux: false, dataPath: 'D:\\DATA', logPath: 'L:\\LOG' }
const server = { separator: '\\', dataPath: 'D:\\DATA\\', logPath: 'L:\\LOG\\', backupPath: 'B:\\Backup\\', canRestore: true, destinations: [], destinationsTruncated: false, files: [], filesTruncated: false }
const backup = {
  id: '22222222-2222-2222-2222-222222222222', name: 'full', type: 'full', server: 'SQLHOST', database: 'AppData', position: 1, firstLsn: '43200001', lastLsn: '45600001', checkpointLsn: '43200001', databaseBackupLsn: '0',
  start: '2026-10-29T21:05:40', finish: '2026-10-29T21:05:40', sizeBytes: 2_097_152, userName: 'sa', copyOnly: false, damaged: false, devices: ['B:\\Backup\\AppData.bak']
}
type Fixture = ReturnType<typeof workbenchFixture>
const openNewDatabase = (fixture: Fixture) => fixture.newDatabase.open({ id: 3, connectionId: 'c1', ref: { type: 'folder', folder: 'databases', owner: { kind: 'server' } }, kind: 'folder', label: 'Databases', lost: false })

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
    facts: [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].map(item => [item.querySelector('dt')!.textContent, item.querySelector<HTMLElement>('dd')!.dataset.reserve ?? (item.dataset.fill && 'the rest of the row')]),
    tabs: [...host.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => [tab.dataset.inspectorTab, !!tab.querySelector('.inspector-tab-count[data-room]')]),
    // The room of the state the read brings, which the title would otherwise give way to.
    room: host.querySelector<HTMLElement>('.document-heading > .document-state-room')?.dataset.room,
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
    expect(before.room).toBe('Idle · Last run succeeded')
    expect(view.texts('.document-progress')).toEqual(['Reading the job…'])
    expect(view.texts('.document-state-room > .document-progress')).toEqual(['Reading the job…'])
    // A tab chosen meanwhile is the one the job opens at.
    await act(async () => view.host.querySelector<HTMLElement>('[data-inspector-tab="notifications"]')!.click())
    expect(view.host.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('data-inspector-tab')).toBe('notifications')
    await view.answer({ ok: true, value: { agentJobDocument: job, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.host.querySelectorAll('.inspector-kpi-wait')).toHaveLength(0)
    expect(view.texts('.document-state-room > *')).toEqual(['Idle · Last run succeeded'])
    expect(view.host.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('data-inspector-tab')).toBe('notifications')
  })
  it('starts no row for a job\'s owner, and saves none, whatever the length of the name: it is cut where its row ends', async () => {
    const view = await opening(JobDocument, fixture => fixture.jobDocuments.openJob('c1', 'Nightly load'))
    const owner = () => [...view.host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].at(-1)!
    expect(view.shape().facts.map(([, room]) => !!room)).toEqual([true, true, true, true])
    expect(owner().dataset.fill).toBe('true')
    const name = 'CONTOSO\\svc-sqlagent-production'
    await view.answer({ ok: true, value: { agentJobDocument: { ...job, job: { ...job.job!, owner: name } }, elapsedMs: 1 } })
    expect([owner().dataset.fill, owner().title]).toEqual(['true', `Owner: ${name}`])
    const declared = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
    // A fixed basis, not the content's: it alone decides whether the row has room.
    expect(declared('.inspector-kpi-item[data-fill]').flex).toMatch(/^1 1 \d+ch$/)
    expect(declared('.inspector-kpi-item[data-fill] > .inspector-kpi-value > :where(span):not(.inspector-kpi-wait)')).toMatchObject({ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' })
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
    expect(view.shape()).toEqual({ controls: [], facts: [], tabs: [], room: undefined, banner: [], vitals: 0 })
    act(() => focusJobDocument(view.id))
    expect(document.activeElement).toBe(view.host.querySelector('.agent-job-awaited'))
    await view.answer({ ok: true, value: { agentJobDocument: { ...job, job: undefined, steps: [], alerts: undefined, jobs: ['Nightly load'], jobIds: [job.job!.jobId] }, elapsedMs: 1 } })
    expect(view.shape().controls).toEqual([])
    expect(document.activeElement).toBe(view.host.querySelector('.agent-job-start-choice'))
    expect(document.activeElement!.textContent).toContain('Blank Job')
  })
  it('has a table\'s facts, Vitals and tab counts\' room from the start, and says what it reads in the header', async () => {
    const view = await opening(TableProperties, fixture => fixture.tableProperties.open(orders))
    const before = view.shape()
    // The two counted when their tabs are opened come last, and are listed before that.
    expect(before.facts.map(([label]) => label)).toEqual(['Rows', 'Total Space', 'Partitions', 'Columns', 'Indexes & Keys'])
    expect(before.facts.every(([, reserve]) => reserve)).toBe(true)
    expect(before.tabs.filter(([, room]) => room).map(([tab]) => tab)).toEqual(['columns', 'indexes', 'dependencies', 'permissions', 'extendedProperties'])
    expect([before.vitals, before.banner]).toEqual([1, []])
    expect(view.texts('.document-progress')).toEqual(['Reading the table…'])
    await view.answer({ ok: true, value: { tableProperties: table, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.texts('.document-progress')).toEqual([''])
  })
  it('keeps the tabs of a partitioned table where they were: its partitions are counted in the facts and on Storage & Layout', async () => {
    const view = await opening(TableProperties, fixture => fixture.tableProperties.open(orders))
    const before = view.shape()
    await view.answer({ ok: true, value: { tableProperties: { ...table, storage: { ...table.storage, partitioned: true, partitions: [{ number: 1, rows: 700 }, { number: 2, rows: 500 }] } }, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.host.querySelector('[data-inspector-tab="storage"] .inspector-tab-count')).toBeNull()
  })
  it.each([
    ['table', TableProperties, (fixture: Fixture) => fixture.tableProperties.open(orders), { tableProperties: { ...table, readOnlyReason: 'You do not have permission to change dbo.Orders.' } }, 'You do not have permission to change dbo.Orders.'],
    ['job', JobDocument, (fixture: Fixture) => fixture.jobDocuments.openJob('c1', 'Nightly load'), { agentJobDocument: { ...job, sysadmin: false, readOnly: agentJobText.readOnly('sa') } }, 'Owned by sa: only its owner and sysadmin can change it.'],
    ['database', DatabaseProperties, (fixture: Fixture) => fixture.properties.open(appData), { databaseProperties: databaseModel({ readOnlyReason: 'A database snapshot is read-only.' }) }, 'A database snapshot is read-only.'],
    ['read-only database', DatabaseProperties, (fixture: Fixture) => fixture.properties.open(appData), { databaseProperties: databaseModel({}, { readOnly: 'true' }) }, greyNotes.readOnlyDatabase],
    ['alert', AlertDocument, (fixture: Fixture) => fixture.alertDocuments.open('c1', { kind: 'agentAlert', name: 'Severity 017' }), { agentAlertDocument: { ...alert, sysadmin: false, readOnly: agentAlertText.readOnly } }, 'SQL Server Agent\'s roles may view alerts, not change them; only sysadmin can.']
  ] as const)('says in the header that the %s is read-only, moving nothing', async (_name, component, open, value, reason) => {
    const view = await opening(component, open)
    const before = view.shape()
    await view.answer({ ok: true, value: { ...value, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    const chips = [...view.host.querySelectorAll<HTMLButtonElement>('.document-heading button')].filter(button => button.textContent === 'Read-only')
    expect(chips).toHaveLength(1)
    expect(view.texts('.document-heading .status-pill')).not.toContain('Read-only')
    act(() => chips[0].click())
    expect(document.querySelector('.state-chip-popover')!.textContent).toContain(reason)
    expect(document.querySelector('.state-chip-popover')!.textContent).not.toContain('Read-only. ')
  })
  it.each([
    ['alert', AlertDocument, (fixture: Fixture) => fixture.alertDocuments.open('c1', { kind: 'agentAlert', name: 'Severity 017' }), { agentAlertDocument: alert }, [], 'Last fired 2026-10-20 20:00:00 · 99 times'],
    ['operator', OperatorDocument, (fixture: Fixture) => fixture.operatorDocuments.open('c1', { kind: 'agentOperator', name: 'DBA' }), { agentOperatorDocument: operator }, ['notifications'], 'Enabled'],
    ['operators', OperatorsDocument, (fixture: Fixture) => fixture.operatorsDocuments.open('c1', { kind: 'agent' }), { agentOperators: operators }, ['matrix', 'jobs'], undefined],
    ['proxy', ProxyDocument, (fixture: Fixture) => fixture.proxyDocuments.openProxy('c1', 'FileShareWriter'), { agentProxyDocument: proxy }, ['principals', 'references'], 'Enabled'],
    ['credential', CredentialDocument, (fixture: Fixture) => fixture.credentialDocuments.openCredential('c1', 'FileShareWriterCred'), { credentialDocument: credential }, ['usedBy'], undefined]
  ] as const)('keeps the tabs, the room of their counts and of its state, and Save of the %s page through its read', async (_name, component, open, value, rooms, state) => {
    const view = await opening(component, open)
    const before = view.shape()
    expect(before.tabs.filter(([, room]) => room).map(([tab]) => tab)).toEqual(rooms)
    expect(before.room).toBe(state)
    expect(before.controls).toContain('Save')
    expect(before.controls).not.toContain('Create')
    await view.answer({ ok: true, value: { ...value, elapsedMs: 1 } })
    expect(view.host.querySelectorAll('.inspector-kpi-wait')).toHaveLength(0)
    // The Operators page's own tools, which only sysadmin has, come to the left of its buttons.
    const after = view.shape()
    expect({ ...after, controls: after.controls.filter(label => !['Add Recommended Alerts…', 'New Operator'].includes(label)) }).toEqual(before)
  })
  it.each([
    ['alert', AlertDocument, (fixture: Fixture) => fixture.alertDocuments.open('c1', { kind: 'agentAlert', name: 'Severity 017' })],
    ['operator', OperatorDocument, (fixture: Fixture) => fixture.operatorDocuments.open('c1', { kind: 'agentOperator', name: 'DBA' })],
    ['proxy', ProxyDocument, (fixture: Fixture) => fixture.proxyDocuments.openProxy('c1', 'FileShareWriter')],
    ['credential', CredentialDocument, (fixture: Fixture) => fixture.credentialDocuments.openCredential('c1', 'FileShareWriterCred')]
  ] as const)('keeps Save instead of Create when an existing %s cannot be read', async (_name, component, open) => {
    const view = await opening(component, open)
    expect(view.shape().controls).toContain('Save')
    expect(view.shape().controls).not.toContain('Create')
    await view.answer(failure)
    expect(view.shape().controls).toContain('Save')
    expect(view.shape().controls).not.toContain('Create')
  })
  it.each([
    ['Database Properties', DatabaseProperties, (fixture: Fixture) => fixture.properties.open(appData), { databaseProperties: databaseModel() }, 'Reading the database…', 'Normal'],
    ['New Database', NewDatabase, openNewDatabase, { newDatabase: created }, 'Reading the server…', undefined],
    ['Restore Database', RestoreDatabase, (fixture: Fixture) => fixture.restore.open('c1', 'AppData', 41), { restore: { server, historyDatabases: ['AppData'], sets: [backup], setsTruncated: false, files: [], filesTruncated: false } }, 'Reading the backups…', undefined]
  ] as const)('says what %s reads in the header, with no line above the page', async (_name, component, open, value, reading, room) => {
    const view = await opening(component, open)
    const before = view.shape()
    expect(before.room).toBe(room)
    expect(view.texts('.document-progress')).toEqual([reading])
    expect(view.host.querySelector('.document-status')).toBeNull()
    // Restore reads the backup sets after the server, and says so in the same place.
    for (let reads = 0; reads < 3; reads++) await view.answer({ ok: true, value: { ...value, elapsedMs: 1 } })
    expect(view.texts('.document-progress')).toEqual([''])
    expect(view.host.querySelector('.document-status')).toBeNull()
    expect(view.shape()).toEqual(before)
  })
  it('says in New Database\'s header, and on OK, that the login may not create one, moving nothing', async () => {
    const view = await opening(NewDatabase, openNewDatabase)
    const before = view.shape()
    await view.answer({ ok: true, value: { newDatabase: { ...created, canCreate: false }, elapsedMs: 1 } })
    expect(view.shape()).toEqual(before)
    expect(view.host.querySelector('.document-status')).toBeNull()
    const chip = [...view.host.querySelectorAll<HTMLButtonElement>('.document-heading button')].find(button => button.textContent === 'No permission')!
    expect(chip.title).toBe(newDatabaseMessages.cannotCreate)
    expect(view.host.querySelector<HTMLElement>('[data-command="newDatabase.ok"]')!.title).toContain(newDatabaseMessages.cannotCreate)
  })
})
