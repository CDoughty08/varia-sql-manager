// @vitest-environment happy-dom
// New Agent objects and credentials open clean: no error before a field is left or Save is tried, no unsaved mark before anything changes, and a
// Create that says what it still needs. With it, the shared field rows and their one value column.
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { agentAlertText, notifyEmail, notifyPager } from '../src/shared/actions/agent-alert'
import { agentJobText, uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { agentOperatorText, withCell, type AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import { agentProxyText, credentialText } from '../src/shared/actions/agent-proxy'
import { jobScheduleText, scheduleFieldsOf, scheduleNameField, type AgentScheduleRecord, type AgentSchedulesModel } from '../src/shared/actions/agent-schedule'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import { createSeveralText } from '../src/shared/agent/create-several'
import { agentLimits } from '../src/shared/agent/catalog'
import { mailCheck } from '../src/shared/agent/overview'
import { leaveFields, markedProblems, notShownYet, shownProblems, stillMissing } from '../src/shared/agent/required'
import { defaultSchedule, scheduleText } from '../src/shared/agent/schedule'
import AgentOverview from '../src/renderer/src/agent/AgentOverview'
import AlertDocument from '../src/renderer/src/agent/AlertDocument'
import CredentialDocument from '../src/renderer/src/agent/CredentialDocument'
import JobActivityMonitor from '../src/renderer/src/agent/JobActivityMonitor'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { focusJobDocument } from '../src/renderer/src/agent/JobDocumentService'
import { jobHistoryCopy } from '../src/renderer/src/agent/JobHistory'
import OperatorDocument from '../src/renderer/src/agent/OperatorDocument'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
import ProxyDocument from '../src/renderer/src/agent/ProxyDocument'
import SchedulesDocument from '../src/renderer/src/agent/SchedulesDocument'
import { newScheduleKey } from '../src/renderer/src/agent/SchedulesService'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { dropDisabledFocus } from './fixtures/focus'
import { disconnectedListText, disconnectedText, disconnectedViewText } from '../src/renderer/src/agent/DocumentState'
import FleetJobActivity from '../src/renderer/src/agent/FleetJobActivity'
import LogFileViewer from '../src/renderer/src/agent/LogFileViewer'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { localStorage.clear(); cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })

const mail = { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Ops' }
const duty = { start: 80000, end: 180000 }
const operator = { id: 9, name: 'DBA Team', enabled: true, email: 'dba@example.test', pager: '', netSend: '', pagerDays: 127, weekday: duty, saturday: duty, sunday: duty }
const server = { login: 'sa', sysadmin: true, platform: 'windows' as const, mail }
const jobModel = {
  ...server, startsOwnOnly: false, owners: ['sa'], categories: [uncategorizedCategory], operators: [], proxies: [], databases: ['master'], subsystems: ['TSQL'], jobs: [], steps: [], schedules: []
} as unknown as AgentJobDocumentModel
const schedulesModel: AgentSchedulesModel = { schedules: [], jobs: [], login: 'sa', sysadmin: true, platform: 'windows', now: '2026-11-22T14:00:00', idleDefined: false }
const operatorsModel: AgentOperatorsModel = {
  ...server, operators: [operator], alerts: [{ id: 7, name: 'Severity 017', enabled: true, kind: 'event', messageId: 0, severity: 17 }],
  notifications: [{ alertId: 7, operatorId: 9, methods: notifyEmail }], jobs: []
}
const described = {
  agentAlertDocument: { ...server, operators: [], notifications: [], jobs: [], databases: ['master'] },
  agentOperatorDocument: { ...server, alerts: [], notifications: [], jobs: [] },
  agentProxyDocument: { platform: 'windows', subsystems: [{ id: 3, name: 'CmdExec' }], credentials: [{ name: 'Cred', identity: 'CONTOSO\\svc' }], credentialsTruncated: false, canCreateCredential: true, principalChoices: [] },
  credentialDocument: { platform: 'box', providers: [], usedBy: [], usedByTruncated: false },
  agentJobDocument: jobModel, agentSchedules: schedulesModel, agentOperators: operatorsModel, elapsedMs: 1
} as unknown as ActionDescribeResult

function workbench(patch: Partial<ActionDescribeResult> = {}) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { ...described, ...patch } }))
  return fixture
}
type Fixture = ReturnType<typeof workbench>
async function mount(fixture: Fixture, document: ComponentType<{ documentId: string }>, documentId: string): Promise<HTMLElement> {
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, platform: 'win32' } as unknown as Workbench, children: createElement(document, { documentId }) })); await settled() })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return host
}
const errors = (host: HTMLElement) => [...host.querySelectorAll('.property-field-error')].map(error => error.textContent)
const rowOf = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLElement>('.property-field')].find(row => row.querySelector('.property-field-label')!.textContent!.trim() === label)!
/** The focus goes to a row's field and then out of the row. */
async function leave(host: HTMLElement, label: string) {
  await act(async () => {
    const field = rowOf(host, label).querySelector<HTMLElement>('input, select')!
    field.focus()
    field.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    field.blur()
    await settled()
  })
}

describe('required fields of something new', () => {
  const name = { severity: 'error' as const, message: 'It needs a name.', required: 'name' }, wrong = { severity: 'error' as const, message: 'That is taken.' }
  it('are said once left empty or once Save was tried, and what is wrong always is', () => {
    expect(shownProblems([name, wrong])).toEqual([wrong])
    expect(leaveFields(undefined, [wrong], ['name'])).toBeUndefined()
    const seen = leaveFields(undefined, [name, wrong], ['name'])
    expect(seen).toEqual({ left: ['name'] })
    expect(leaveFields(seen, [name], ['name'])).toBe(seen)
    expect(shownProblems([name, wrong], seen)).toEqual([name, wrong])
    expect(shownProblems([name], { saveTried: true })).toEqual([name])
    expect(stillMissing([name, wrong, name, { severity: 'warning', message: 'Careful.' }])).toBe('It needs a name.\nThat is taken.')
    expect(stillMissing([])).toBeUndefined()
    expect([notShownYet([name, wrong]), notShownYet([name, wrong], seen), notShownYet([wrong])]).toEqual([name.message, undefined, undefined])
    const careful = { severity: 'warning' as const, message: 'Careful.' }
    expect([markedProblems([wrong, careful], true), markedProblems([wrong, careful], false)]).toEqual([[wrong], [wrong, careful]])
  })
})

interface Case {
  readonly title: string
  readonly document: ComponentType<{ documentId: string }>
  readonly open: (fixture: Fixture) => string
  readonly save: (fixture: Fixture, id: string) => Promise<boolean>
  readonly change: (fixture: Fixture, id: string) => void
  /** Required by an empty Name, and everything Save asks for. */
  readonly name: string
  readonly missing: readonly string[]
}
const cases: readonly Case[] = [
  { title: 'New Alert', document: AlertDocument, open: f => f.alertDocuments.openNew('c1'), save: (f, id) => f.alertDocuments.save(id), change: (f, id) => f.alertDocuments.updateDraft(id, draft => ({ ...draft, delay: 5 })), name: agentAlertText.nameRequired, missing: [agentAlertText.nameRequired] },
  { title: 'New Operator', document: OperatorDocument, open: f => f.operatorDocuments.open('c1', { kind: 'agent' }), save: (f, id) => f.operatorDocuments.save(id), change: (f, id) => f.operatorDocuments.updateDraft(id, draft => ({ ...draft, enabled: false })), name: agentOperatorText.nameRequired, missing: [agentOperatorText.nameRequired] },
  { title: 'New Proxy', document: ProxyDocument, open: f => f.proxyDocuments.newProxy('c1'), save: (f, id) => f.proxyDocuments.save(id), change: (f, id) => f.proxyDocuments.updateDraft(id, { description: 'Copies' }), name: agentProxyText.nameRequired, missing: [agentProxyText.nameRequired, agentProxyText.credentialRequired] },
  { title: 'New Credential', document: CredentialDocument, open: f => f.credentialDocuments.newCredential('c1'), save: (f, id) => f.credentialDocuments.save(id), change: (f, id) => f.credentialDocuments.updateDraft(id, { identity: 'CONTOSO\\svc' }), name: credentialText.nameRequired, missing: [credentialText.nameRequired, credentialText.identityRequired, credentialText.secretRequired] },
  { title: 'New Job', document: JobDocument, open: f => f.jobDocuments.newJob('c1'), save: (f, id) => f.jobDocuments.save(id), change: (f, id) => f.jobDocuments.updateDraft(id, { description: 'Loads' }), name: agentJobText.nameRequired, missing: [agentJobText.nameRequired] }
]

const nightly = {
  jobId: '11111111-2222-3333-4444-555555555555', name: 'Nightly', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
  netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastOutcome: 5
} as const

/** Every Agent document with a header of its own for its server's state. */
const documentCases: readonly Pick<Case, 'title' | 'document' | 'open'>[] = [
  ...cases,
  { title: 'Operators and Notifications', document: OperatorsDocument, open: f => f.operatorsDocuments.open('c1', { kind: 'agent' }) },
  { title: 'Schedules', document: SchedulesDocument, open: f => f.schedules.open('c1') }
]
/** The Agent pages that follow the server, with the buttons of their headers. */
const livePages: readonly { readonly title: string; readonly document: ComponentType<{ documentId: string }>; readonly open: (fixture: Fixture) => string; readonly verbs: readonly string[] }[] = [
  { title: 'Agent Overview', document: AgentOverview, open: f => f.agentOverview.open('c1'), verbs: ['Check Again'] },
  { title: 'Job Activity Monitor', document: JobActivityMonitor as ComponentType<{ documentId: string }>, open: f => f.jobActivity.open('c1'), verbs: ['Refresh'] },
  { title: 'Log File Viewer', document: LogFileViewer, open: f => f.logViewer.open('c1'), verbs: ['Refresh'] },
  { title: 'Fleet Job Activity', document: FleetJobActivity, open: f => f.fleetJobActivity.open(), verbs: ['Refresh'] }
]
const disconnect = async (fixture: Fixture) => { await act(async () => { fixture.connections.markLostBefore(2); await settled() }) }
/** Presses a header chip and gives its popover's Reconnect…. */
async function reconnectOf(host: HTMLElement, chip: string, about: string): Promise<HTMLButtonElement | undefined> {
  await act(async () => { headerButton(host, chip)!.click(); await settled() })
  return [...window.document.querySelectorAll<HTMLButtonElement>(`[aria-label="${about}"] button`)].find(button => button.textContent === 'Reconnect…')
}
const headerButton = (host: HTMLElement, text: string) => [...host.querySelectorAll<HTMLButtonElement>('.document-header button')].find(button => button.textContent === text)

describe('an Agent document\'s header', () => {
  async function shown({ title, document, open }: (typeof documentCases)[number]) {
    const fixture = workbench(), id = open(fixture)
    await settled()
    if (title === 'New Job') fixture.jobDocuments.startBlank(id)
    return { fixture, id, host: await mount(fixture, document, id) }
  }
  it.each(documentCases)('of $title keeps its commands while a document of another kind and engine is active beside it', async item => {
    const { fixture, id, host } = await shown(item)
    const read = headerButton(host, item.title === 'Schedules' ? 'Refresh' : 'Reload')!
    expect(read.disabled).toBe(false)
    await act(async () => { fixture.documents.newQuery('', undefined, null, undefined, false, 'bigquery'); await settled() })
    expect(fixture.documents.active?.id).not.toBe(id)
    expect(fixture.context.get().activeDocumentProvider).toBe('bigquery')
    expect(read.disabled).toBe(false)
    const reads = fixture.api.describeObject.mock.calls.length
    await act(async () => { read.click(); await settled() })
    expect(fixture.api.describeObject.mock.calls.length).toBeGreaterThan(reads)
  })
  it('offers Save on a changed job while another document is active', async () => {
    const { fixture, id, host } = await shown(documentCases.find(({ title }) => title === 'New Job')!)
    await act(async () => { fixture.jobDocuments.updateDraft(id, { name: 'Fresh' }); fixture.documents.newQuery(); await settled() })
    expect(headerButton(host, 'Create')!.disabled).toBe(false)
  })
  it.each(documentCases)('of $title says that its server was disconnected, with Reconnect, until it is back', async item => {
    const { fixture, host } = await shown(item)
    const heading = host.querySelector<HTMLElement>('.document-heading')!, before = heading.textContent
    expect(before).not.toContain('Disconnected')
    // The chip stands in the room it had all along, with that of the state it takes the place of, so the title stays where it is.
    const room = () => { const { room: state, notice } = heading.querySelector<HTMLElement>(':scope > .document-state-room')!.dataset; return { state, notice } }, kept = room()
    expect(kept.notice).toBe('Disconnected')
    await disconnect(fixture)
    expect(room()).toEqual(kept)
    expect(headerButton(host, 'Disconnected')!.parentElement!.className).toBe('document-state-room')
    expect(heading.querySelectorAll('.status-pill')).toHaveLength(0)
    expect(heading.querySelector('[role="status"]')?.textContent).toBe(disconnectedText)
    if (item.title === 'Schedules') expect(headerButton(host, 'New Schedule')!.disabled).toBe(true)
    if (item.title === 'Operators and Notifications') expect(headerButton(host, 'New Operator')!.disabled).toBe(true)
    const reconnect = (await reconnectOf(host, 'Disconnected', 'Server disconnected'))!
    expect(reconnect.disabled).toBe(false)
    await act(async () => { reconnect.click(); await settled() })
    expect(fixture.host.reconnect).toHaveBeenCalledWith('c1', { keepFocus: true })
    await act(async () => { fixture.connect(connectionInfo('c1', 2)); await settled() })
    expect(heading.textContent).toBe(before)
  })
  it.each([
    { title: 'Operators and Notifications', state: undefined, described: { agentOperators: { ...operatorsModel, sysadmin: false, readOnly: 'Only sysadmin can change them.' } } },
    { title: 'New Credential', state: undefined, described: { credentialDocument: { ...described.credentialDocument, readOnly: 'Only sysadmin can change it.' } } },
    { title: 'New Alert', state: 'Not saved yet', described: { agentAlertDocument: { ...described.agentAlertDocument, sysadmin: false, readOnly: 'Only sysadmin can change it.' } } }
  ])('of $title says Read-only beside the title or the state, in the same place once its server is gone', async ({ title, state, described: patch }) => {
    const { document, open } = documentCases.find(item => item.title === title)!, fixture = workbench(patch as unknown as Partial<ActionDescribeResult>), id = open(fixture)
    await settled()
    const host = await mount(fixture, document, id), chip = headerButton(host, 'Read-only')!
    const before = () => { const item = chip.previousElementSibling!; return item.matches('.document-state-room') ? [...item.children].map(child => child.textContent) : item.className }
    // The room of a page without a state is empty, and wide while it holds the progress: the chip comes before it.
    expect(before()).toEqual(state ? [state] : 'document-title')
    await disconnect(fixture)
    expect(headerButton(host, 'Read-only')).toBe(chip)
    expect(before()).toEqual(state ? ['Disconnected'] : 'document-title')
  })
  it.each(livePages)('of $title keeps its commands while a query of another engine is active beside it', async ({ document, open, verbs }) => {
    const fixture = workbench()
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile: { platform: 'windows', engineEdition: 3, msdbAccess: true, sysadmin: true, userRole: false, readerRole: false, operatorRole: false, purgeHistory: true, serverServices: true, sessions: true, alterAnyCredential: true, clustered: false, databaseMail: true } } } as never)
    const id = open(fixture)
    await settled()
    const host = await mount(fixture, document, id)
    const enabled = () => verbs.map(verb => [verb, headerButton(host, verb)?.disabled])
    expect(enabled()).toEqual(verbs.map(verb => [verb, false]))
    await act(async () => { fixture.documents.newQuery('', undefined, null, undefined, false, 'bigquery'); await settled() })
    expect(fixture.context.get().activeDocumentProvider).toBe('bigquery')
    expect(enabled()).toEqual(verbs.map(verb => [verb, false]))
  })
  it.each(livePages.filter(({ title }) => title !== 'Fleet Job Activity'))('of $title says Disconnected in place of its live state, with Reconnect', async ({ title, document, open }) => {
    const fixture = workbench(), id = open(fixture)
    await settled()
    const host = await mount(fixture, document, id), said = () => [...host.querySelectorAll('.document-header [role="status"]')].some(item => item.textContent === (title === 'Agent Overview' ? disconnectedViewText : disconnectedListText))
    const pills = () => host.querySelectorAll('.document-heading .status-pill, .document-heading .live-pill, .agent-overview-status').length
    expect([headerButton(host, 'Disconnected'), said()]).toEqual([undefined, false])
    expect(pills()).toBeGreaterThan(0)
    await disconnect(fixture)
    expect([pills(), said()]).toEqual([0, true])
    const reconnect = (await reconnectOf(host, 'Disconnected', 'Server disconnected'))!
    await act(async () => { reconnect.click(); await settled() })
    expect(fixture.host.reconnect).toHaveBeenCalledWith('c1', { keepFocus: true })
    await act(async () => { fixture.connect(connectionInfo('c1', 2)); await settled() })
    expect([headerButton(host, 'Disconnected'), said()]).toEqual([undefined, false])
  })
  it.each([...documentCases, ...livePages.filter(({ title }) => title !== 'Fleet Job Activity')])('of $title keeps the focus of its Disconnected chip in the page once the server is back', async ({ title, document, open }) => {
    const fixture = workbench(), id = open(fixture)
    await settled()
    if (title === 'New Job') fixture.jobDocuments.startBlank(id)
    const host = await mount(fixture, document, id), chip = () => headerButton(host, 'Disconnected')!
    for (const [round, focus] of [() => chip().focus(), async () => (await reconnectOf(host, 'Disconnected', 'Server disconnected'))!.focus()].entries()) {
      await act(async () => { fixture.connections.markLostBefore(round + 2); await settled() })
      await focus()
      await act(async () => { fixture.connect(connectionInfo('c1', round + 2)); await settled() })
      expect(chip()).toBeUndefined()
      expect(host.contains(window.document.activeElement), round ? 'from its popover' : 'from the chip').toBe(true)
    }
  })
  it('turns Duplicate off with New Schedule while the server is gone', async () => {
    const schedule: AgentScheduleRecord = { ...defaultSchedule(20261122, 'Nightly'), id: 4, jobCount: 0, owner: 'sa', version: 1, modified: '2026-11-20T01:02:03.456' }
    const fixture = workbench({ agentSchedules: { ...schedulesModel, schedules: [schedule] } }), id = fixture.schedules.open('c1')
    await settled()
    fixture.schedules.select(id, '4')
    const host = await mount(fixture, SchedulesDocument, id)
    const duplicate = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.startsWith('Duplicate'))!.disabled
    expect(duplicate()).toBe(false)
    await disconnect(fixture)
    expect(duplicate()).toBe(true)
  })
  it("says Disconnected in a job's Vitals too", async () => {
    const fixture = workbench({ agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true } as unknown as AgentJobDocumentModel })
    const id = fixture.jobDocuments.openJob('c1', 'Nightly')
    await settled()
    const host = await mount(fixture, JobDocument, id)
    const state = () => [...host.querySelectorAll('[id$="-vitals"] .status-pill')].map(pill => pill.textContent)
    expect(state()).not.toContain('Disconnected')
    await disconnect(fixture)
    expect(state()).toContain('Disconnected')
  })
  it('offers Reconnect on the chip of changes kept from the last session', async () => {
    const first = workbench({ agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true } as unknown as AgentJobDocumentModel })
    const kept = first.jobDocuments.openJob('c1', 'Nightly')
    await settled()
    first.jobDocuments.updateDraft(kept, { description: 'Mine' })
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const targetId = '00000000-0000-4000-8000-000000000001'
    fixture.connectionTargets.add({ id: targetId, options: { server: 'server-a', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true, encrypt: 'mandatory' }, details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: false })
    const id = fixture.documents.reopenKept('agentJob', { name: 'Job Properties - Nightly', state: first.documents.keepCustom(kept)!, targetId }).id
    const host = await mount(fixture, JobDocument, id)
    expect(headerButton(host, 'Disconnected')).toBeUndefined()
    // Another document in use does not change which server it reconnects.
    fixture.documents.newQuery()
    const button = await reconnectOf(host, 'Kept from last session', 'Unsaved changes from last session')
    expect(button?.disabled).toBe(false)
    const execute = vi.spyOn(fixture.commands, 'execute').mockResolvedValue(undefined as never)
    await act(async () => { button!.click(); await settled() })
    expect(execute).toHaveBeenCalledWith('connection.reconnect', expect.objectContaining({ keepFocus: true, target: expect.objectContaining({ node: expect.objectContaining({ connectionId: fixture.connections.get(targetId)!.id }) }) }), 'toolbar')
  })
  it('never opens a new object on another server than its document\'s', async () => {
    const fixture = workbench(), id = fixture.operatorsDocuments.open('c1', { kind: 'agent' })
    await settled()
    await disconnect(fixture)
    fixture.connect(connectionInfo('c2', 2))
    await settled()
    expect(fixture.commands.isEnabled('agent.newOperator', { tabId: id })).toBe(false)
    await fixture.commands.execute('agent.newOperator', { tabId: id }, 'toolbar')
    await settled()
    expect(fixture.documents.getSnapshot().documents.filter(document => document.connectionId === 'c2')).toEqual([])
    // From the palette, which names no server, it opens on the one connected.
    expect(fixture.commands.isEnabled('agent.newOperator')).toBe(true)
    // View History of a monitor whose server is gone would look its jobs up on the other one.
    const monitor = fixture.jobActivity.open('c2')
    fixture.connections.markLostBefore(3)
    fixture.connect(connectionInfo('c3', 3))
    expect(fixture.commands.unavailableReason('agent.viewHistory', { tabId: monitor })).toBe('Reconnect to the server to view its history.')
  })
})

describe('a document a command opens', () => {
  /** Opens with the server still reading, as a command does, and lets the read land. */
  async function openAndRead(open: (fixture: Fixture) => string, document: ComponentType<{ documentId: string }>, meanwhile?: (fixture: Fixture) => void) {
    const fixture = workbench()
    let land = () => {}
    const reading = new Promise<void>(resolve => { land = resolve })
    fixture.api.describeObject.mockImplementation(async () => { await reading; return { ok: true, value: described } })
    const host = await mount(fixture, document, open(fixture))
    await act(async () => { fixture.documents.focusActive(); await settled() })
    const before = window.document.activeElement
    expect(before?.getAttribute('role')).toBe('tab')
    meanwhile?.(fixture)
    await act(async () => { land(); await settled() })
    return { host, before }
  }
  it.each(cases.filter(({ title }) => title !== 'New Job'))('$title goes to its Name once read, unless the user has pressed something', async ({ document, open }) => {
    const { host } = await openAndRead(open, document)
    expect(window.document.activeElement).toBe(rowOf(host, 'Name').querySelector('input'))
    const pressed = await openAndRead(open, document, () => vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(windows.inputRevision + 1))
    expect(window.document.activeElement).toBe(pressed.before)
  })
  it('leaves the focus alone once another document is the active one', async () => {
    const { document, open } = cases.find(({ title }) => title === 'New Alert')!
    const { host, before } = await openAndRead(open, document, fixture => { fixture.documents.newQuery() })
    expect(rowOf(host, 'Name').querySelector('input')).not.toBeNull()
    expect(window.document.activeElement).toBe(before)
  })
  it('takes the focus without bringing its window in front of the application the user has gone to', async () => {
    const { document, open } = cases.find(({ title }) => title === 'New Alert')!
    let raised: MockInstance<typeof window.focus> | undefined
    const { host } = await openAndRead(open, document, () => {
      vi.spyOn(window.document, 'hasFocus').mockReturnValue(false)
      raised = vi.spyOn(window, 'focus')
    })
    expect(window.document.activeElement).toBe(rowOf(host, 'Name').querySelector('input'))
    expect(raised).not.toHaveBeenCalled()
  })
  it('Operators and notifications goes to the matrix, whose arrow keys then work', async () => {
    await openAndRead(f => f.operatorsDocuments.open('c1', { kind: 'agent' }), OperatorsDocument)
    expect(window.document.activeElement?.getAttribute('data-cell')).toBe('0:0')
  })
})

describe('the Agent Script preview', () => {
  it('explains a missing error number before and after leaving the field, even when a previous script returns late', async () => {
    const fixture = workbench(), alerts = fixture.alertDocuments, id = alerts.openNew('c1')
    await settled()
    alerts.updateDraft(id, draft => ({ ...draft, name: 'Disk', raiseOn: 'message' }))
    alerts.setFrame(id, { ...alerts.get(id)!.frame, scriptOpen: true })
    await vi.waitFor(() => expect(alerts.get(id)?.script).toEqual({ state: 'idle', message: agentAlertText.messageRequired }), { timeout: 5000 })
    expect(alerts.shownProblems(id).some(problem => problem.severity === 'error')).toBe(false)
    expect(fixture.api.scriptObjectAction).not.toHaveBeenCalled()
    alerts.leaveField(id, 'errorNumber')
    let finish!: () => void
    fixture.api.scriptObjectAction.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: false, error: 'Too late.' }) }))
    alerts.updateDraft(id, draft => ({ ...draft, messageId: '823' }))
    await vi.waitFor(() => expect(fixture.api.scriptObjectAction).toHaveBeenCalledOnce(), { timeout: 5000 })
    alerts.updateDraft(id, draft => ({ ...draft, messageId: '' }))
    const blocked = { state: 'idle', message: 'Fix the marked fields first.' }
    await vi.waitFor(() => expect(alerts.get(id)?.script).toEqual(blocked), { timeout: 5000 })
    finish()
    await settled()
    expect(alerts.get(id)?.script).toEqual(blocked)
    expect(fixture.api.scriptObjectAction).toHaveBeenCalledOnce()
  })
  it('names the alert over the notification limit when there is no individual field to mark', async () => {
    const operators = Array.from({ length: agentLimits.notificationChanges + 1 }, (_, i) => ({ ...operator, id: i + 1, name: `Operator ${i}` }))
    const fixture = workbench({ agentOperators: { ...operatorsModel, operators, notifications: [] } })
    const service = fixture.operatorsDocuments, id = service.open('c1', { kind: 'agent' })
    await settled()
    service.updateDraft(id, draft => operators.reduce((matrix, item) => withCell(matrix, 'Severity 017', item.name, notifyEmail), draft))
    await service.deliver(id, 'clipboard')
    expect(service.get(id)?.script).toEqual({ state: 'idle', message: `Severity 017: ${agentAlertText.tooManyChanges}` })
    expect(fixture.api.scriptObjectAction).not.toHaveBeenCalled()
  })
  it('distinguishes an unchanged document from a draft with errors', async () => {
    const fixture = workbench({ agentJobDocument: { ...jobModel, job: nightly } })
    const jobs = fixture.jobDocuments, job = jobs.openJob('c1', nightly.name)
    const proxies = fixture.proxyDocuments, proxy = proxies.newProxy('c1')
    await settled()
    await jobs.deliver(job, 'clipboard')
    expect(jobs.get(job)?.script).toEqual({ state: 'idle', message: 'There is no action to be scripted.' })
    jobs.updateDraft(job, { name: '' })
    proxies.leaveField(proxy, 'name')
    await jobs.deliver(job, 'clipboard')
    await proxies.deliver(proxy, 'clipboard')
    for (const state of [jobs.get(job), proxies.get(proxy)]) expect(state?.script).toEqual({ state: 'idle', message: 'Fix the marked fields first.' })
    expect(fixture.api.scriptObjectAction).not.toHaveBeenCalled()
  })
})

describe('a new object\'s document', () => {
  it.each(cases)('$title opens without an error, an unsaved mark or its title twice, and says each as it comes', async ({ title, document, open, save, change, name, missing }) => {
    const fixture = workbench()
    const id = open(fixture)
    await settled()
    if (title === 'New Job') fixture.jobDocuments.startBlank(id)
    const host = await mount(fixture, document, id)
    const heading = host.querySelector('.document-heading')!.textContent!
    expect(heading.split(title)).toHaveLength(2)
    expect(errors(host)).toEqual([])
    // Neither an error nor a warning marks a tab nobody has worked in.
    expect(host.querySelector('[data-problem]')).toBeNull()
    expect(host.querySelector('[aria-invalid="true"]')).toBeNull()
    expect(fixture.documents.get(id)?.dirty).toBe(false)
    // Vitals never says that all is well while Create is unavailable.
    if (title === 'New Job') {
      const problems = [...host.querySelectorAll<HTMLElement>('.vitals-block')].find(block => block.querySelector('h4')!.textContent === 'Problems')!
      expect(problems.querySelector('.field-note')!.textContent).toBe(name)
      await act(async () => { fixture.jobDocuments.updateDraft(id, { name: 'Fresh' }); await settled() })
      expect(problems.querySelector('.field-note')!.textContent).toBe('No problems found.')
      await act(async () => { fixture.jobDocuments.updateDraft(id, { name: '' }); await settled() })
    }
    // A name typed and taken back leaves nothing unsaved.
    const rename = title === 'New Alert' ? (to: string) => fixture.alertDocuments.updateDraft(id, draft => ({ ...draft, name: to }))
      : title === 'New Operator' ? (to: string) => fixture.operatorDocuments.updateDraft(id, draft => ({ ...draft, name: to })) : undefined
    if (rename) for (const [typed, dirty] of [['Disk', true], ['', false]] as const) {
      await act(async () => { rename(typed); await settled() })
      expect(fixture.documents.get(id)?.dirty, `name "${typed}"`).toBe(dirty)
    }
    // Unavailable, with why.
    const create = [...host.querySelectorAll<HTMLButtonElement>('.document-verb')].find(button => button.textContent === 'Create')!
    expect(create.disabled).toBe(true)
    for (const message of missing) expect(create.title).toContain(message)
    // The room for the error is kept, so leaving the field moves no row.
    const row = rowOf(host, 'Name')
    expect(row.querySelector('.property-field-reserve')?.getAttribute('data-reserve')).toBe(name)
    const room = (selector: string) => stylesheetRules().filter(rule => !rule.at.length && rule.selector === selector).flatMap(rule => rule.declarations)
    expect(room('.property-field-reserve::before')).toContainEqual({ property: 'content', value: 'attr(data-reserve)' })
    expect(room('.property-field-reserve').filter(({ property }) => property === 'visibility' || property === 'display')).toEqual([{ property: 'visibility', value: 'hidden' }])
    // Going to another window leaves no field: it still has the document's focus.
    await act(async () => { const field = row.querySelector('input')!; field.focus(); field.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null })); await settled() })
    expect(errors(host)).toEqual([])
    await leave(host, 'Name')
    expect(errors(host)).toEqual([name])
    expect(row.querySelector('input')!.getAttribute('aria-invalid')).toBe('true')
    expect(row.querySelector('.property-field-reserve')).toBeNull()
    expect(fixture.documents.get(id)?.dirty).toBe(false)
    // Save says the rest, and all of it where no field was left.
    await act(async () => { expect(await save(fixture, id)).toBe(false); await settled() })
    expect(errors(host)).toEqual(expect.arrayContaining([...missing]))
    const untouched = open(fixture)
    await settled()
    if (title === 'New Job') fixture.jobDocuments.startBlank(untouched)
    const fresh = await mount(fixture, document, untouched)
    expect(errors(fresh)).toEqual([])
    await act(async () => { expect(await save(fixture, untouched)).toBe(false); await settled() })
    expect(errors(fresh)).toEqual(missing)
    await act(async () => { change(fixture, id); await settled() })
    expect(fixture.documents.get(id)?.dirty).toBe(true)
  })
  it('keeps the room for the required errors through Create, so no row under them moves', async () => {
    const stamps = { created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }
    const alert = { id: 7, name: 'Disk', enabled: true, kind: 'event', messageId: 823, severity: 0, database: '', keyword: '', condition: '', wmiNamespace: '', wmiQuery: '', jobId: '', jobName: '', delay: 60, includeIn: 0, message: '', occurrences: 0 }
    const created: Readonly<Record<string, { readonly rows: readonly string[]; readonly fill: (fixture: Fixture, id: string) => void; readonly read: object }>> = {
      'New Alert': { rows: ['Name', 'Raise On'], fill: (f, id) => f.alertDocuments.updateDraft(id, draft => ({ ...draft, name: 'Disk', raiseOn: 'message', messageId: '823' })), read: { agentAlertDocument: { ...described.agentAlertDocument, alert } } },
      'New Operator': { rows: ['Name'], fill: (f, id) => f.operatorDocuments.updateDraft(id, draft => ({ ...draft, name: 'DBA Team' })), read: { agentOperatorDocument: { ...described.agentOperatorDocument, operator } } },
      'New Proxy': { rows: ['Name', 'Credential'], fill: (f, id) => f.proxyDocuments.updateDraft(id, { name: 'Writer', credential: 'Cred' }),
        read: { agentProxyDocument: { ...described.agentProxyDocument, proxy: { id: 5, name: 'Writer', enabled: true, description: '', credential: 'Cred', credentialIdentity: 'CONTOSO\\svc', subsystems: [], principals: [] }, references: [], referencesTruncated: false } } },
      'New Credential': { rows: ['Name', 'Identity'], fill: (f, id) => { f.credentialDocuments.updateDraft(id, { name: 'Cred', identity: 'CONTOSO\\svc' }); f.credentialDocuments.setSecret(id, 'secret', 'a'); f.credentialDocuments.setSecret(id, 'confirm', 'a') },
        read: { credentialDocument: { ...described.credentialDocument, credential: { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', ...stamps } } } },
      'New Job': { rows: ['Name'], fill: (f, id) => f.jobDocuments.updateDraft(id, { name: 'Nightly' }), read: { agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true } } }
    }
    for (const { title, document, open, save } of cases) {
      const fixture = workbench(), id = open(fixture), { rows, fill, read } = created[title]!
      await settled()
      if (title === 'New Job') fixture.jobDocuments.startBlank(id)
      const host = await mount(fixture, document, id)
      const room = () => rows.map(row => rowOf(host, row).querySelector<HTMLElement>('.property-field-reserve')?.dataset.reserve)
      await act(async () => { fill(fixture, id); await settled() })
      const before = room()
      expect(before.every(Boolean), title).toBe(true)
      answers(fixture, read as Partial<ActionDescribeResult>)
      await act(async () => { expect(await save(fixture, id), title).toBe(true); await settled() })
      expect(host.querySelector('.document-subtitle')!.textContent, title).toContain('Properties')
      expect(room(), title).toEqual(before)
    }
    // Nor does what comes above the form with the created object: a job's own tools in the header, a schedule's owner under its name.
    const above = (selector: string, property: string) => stylesheetRules().find(rule => !rule.at.length && rule.selector.split(/,\s*/).includes(selector) && rule.declarations.some(declaration => declaration.property === property))?.declarations.find(declaration => declaration.property === property)?.value
    expect(['.agent-job-tool', '.agent-job-start-split > button', '.document-verb'].map(selector => above(selector, 'height'))).toEqual(Array(3).fill('var(--varia-control)'))
    expect([above('.agent-schedules-detail-title', 'min-height'), above('.agent-schedules-detail-title > .field-note', 'height')]).toEqual(['calc(var(--varia-line-md) + 2px + var(--varia-line-xs))', 'var(--varia-line-xs)'])
    // A job's notification, whose operator was required too.
    const fixture = workbench({ agentJobDocument: { ...jobModel, operators: [operator] } as unknown as AgentJobDocumentModel }), service = fixture.jobDocuments, id = service.newJob('c1')
    await settled()
    service.startBlank(id)
    service.updateDraft(id, { name: 'Nightly', emailLevel: 2, emailOperator: 'DBA Team' })
    service.setFrame(id, { ...service.get(id)!.frame, section: 'notifications' })
    const host = await mount(fixture, JobDocument, id)
    const room = () => rowOf(host, 'E-mail').querySelector<HTMLElement>('.property-field-reserve')?.dataset.reserve
    expect(room()).toBe(agentJobText.operatorRequired)
    answers(fixture, { agentJobDocument: { ...jobModel, operators: [operator], job: { ...nightly, emailLevel: 2, emailOperator: 'DBA Team' }, alerts: [], alertsEditable: true } as unknown as AgentJobDocumentModel })
    await act(async () => { expect(await service.save(id)).toBe(true); await settled() })
    expect(room()).toBe(agentJobText.operatorRequired)
  })
  it('New Schedule in Schedules, and a new schedule on a job, say an empty name the same way', async () => {
    const fixture = workbench()
    const id = fixture.schedules.open('c1', true)
    const host = await mount(fixture, SchedulesDocument as ComponentType<{ documentId: string }>, id)
    const create = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Create')!
    expect([errors(host), create.disabled, create.title.includes(scheduleText.nameRequired), fixture.documents.get(id)?.dirty]).toEqual([[], true, true, false])
    // Closing it asks nothing, and Ctrl+S says what is missing rather than nothing at all.
    await act(async () => { expect(await fixture.schedules.save(id)).toBe(false); await settled() })
    expect(errors(host)).toEqual([scheduleText.nameRequired])
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, enabled: false }); await settled() })
    expect(fixture.documents.get(id)?.dirty).toBe(true)

    const job = fixture.jobDocuments.newJob('c1')
    await settled()
    fixture.jobDocuments.startBlank(job)
    fixture.jobDocuments.updateDraft(job, { name: 'Fresh' })
    fixture.jobDocuments.newSchedule(job)
    const key = fixture.jobDocuments.get(job)!.draft!.schedules[0]!.key
    expect(fixture.jobDocuments.canSave(job)).toBe(false)
    expect(fixture.jobDocuments.shownProblems(job).filter(problem => problem.severity === 'error')).toEqual([])
    // Going to another schedule leaves this one's name too; the one shown now has not been left.
    fixture.jobDocuments.newSchedule(job)
    expect(fixture.jobDocuments.shownProblems(job).filter(problem => problem.severity === 'error').map(problem => problem.required)).toEqual([scheduleNameField(key)])
  })
  it('picking another schedule leaves the one shown, in Schedules and in a job', async () => {
    const listed: AgentScheduleRecord = { ...defaultSchedule(20261122, 'Nightly 02:00'), id: 1, owner: 'sa', version: 1, jobCount: 0, modified: '2026-11-08T16:02:11.123' }
    const fixture = workbench({ agentSchedules: { ...schedulesModel, schedules: [listed] } })
    const id = fixture.schedules.open('c1', true)
    await settled()
    const required = (problems: readonly { readonly required?: string }[]) => problems.flatMap(problem => problem.required ?? [])
    expect([fixture.schedules.get(id)!.selected, required(fixture.schedules.shownProblems(id))]).toEqual([newScheduleKey, []])
    fixture.schedules.select(id, '1')
    expect(fixture.schedules.get(id)!.selected).toBe('1')
    fixture.schedules.select(id, newScheduleKey)
    expect(required(fixture.schedules.shownProblems(id))).toEqual(['name'])

    const job = fixture.jobDocuments.newJob('c1')
    await settled()
    fixture.jobDocuments.startBlank(job)
    fixture.jobDocuments.newSchedule(job)
    const key = fixture.jobDocuments.get(job)!.draft!.schedules[0]!.key
    expect(required(fixture.jobDocuments.shownProblems(job))).not.toContain(scheduleNameField(key))
    fixture.jobDocuments.selectSchedule(job, 'pick:1')
    expect(required(fixture.jobDocuments.shownProblems(job))).toContain(scheduleNameField(key))
  })
  it('New alert for this job opens New Alert with the focus', async () => {
    const fixture = workbench({ agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true } as unknown as AgentJobDocumentModel })
    const host = await mount(fixture, JobDocument, fixture.jobDocuments.openJob('c1', 'Nightly')), focused: (string | undefined)[] = []
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-inspector-tab="notifications"]')!.click(); await settled() })
    vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.kind) })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === agentJobText.alertsNew)!.click(); await settled() })
    expect(focused).toEqual(['agentAlert'])
  })
  it('a job with a warning still says in Vitals that its new schedule needs a name, once, and on the schedule\'s row', async () => {
    // The last step goes to a next one that is not there: a warning, which does not stop Save.
    const fixture = workbench({ agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true, steps: [{ id: 1, name: 'Load', subsystem: 'TSQL', onSuccessAction: 3, onFailAction: 2 }] } as unknown as AgentJobDocumentModel }), service = fixture.jobDocuments
    const id = service.openJob('c1', 'Nightly')
    const host = await mount(fixture, JobDocument, id)
    const vitals = () => [...host.querySelectorAll<HTMLElement>('.vitals-block')].find(block => block.querySelector('h4')!.textContent!.startsWith('Problems'))!
    const listed = () => [...vitals().querySelectorAll('li')].map(item => item.dataset.severity)
    expect([listed(), vitals().querySelector('.field-note')]).toEqual([['warning'], null])
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-inspector-tab="schedules"]')!.click(); await settled() })
    await act(async () => { service.newSchedule(id); await settled() })
    expect(service.canSave(id)).toBe(false)
    expect([listed(), vitals().querySelector('.field-note')?.textContent]).toEqual([['warning'], scheduleText.nameRequired])
    // The rail says it in the row's own second line and adds none over the search.
    const scroll = host.querySelector<HTMLElement>('.agent-job-schedules-scroll')!, parts = scroll.children.length
    await leave(host, 'Name')
    expect([listed(), vitals().querySelector('.field-note')]).toEqual([['warning', 'error'], null])
    const row = scroll.querySelector<HTMLElement>('.agent-schedule-item')!
    expect([row.title, row.textContent]).toEqual([`(no name)\n${scheduleText.nameRequired}`, `(no name) · new${scheduleText.nameRequired} ${jobScheduleText.needsFix}`])
    expect(scroll.children).toHaveLength(parts)
    // What is wrong with the list as a whole goes under the part that scrolls.
    await act(async () => { for (let at = 0; at < agentLimits.schedulesPerJob; at++) service.newSchedule(id); await settled() })
    expect(scroll.querySelector('.property-field-error')).toBeNull()
    expect(scroll.nextElementSibling?.textContent).toBe(jobScheduleText.tooMany)
  })
  it('Save with nothing to save does nothing, so a password asked for later is not an error yet', async () => {
    const credential = { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }
    const fixture = workbench({ credentialDocument: { credential, platform: 'box', providers: [], usedBy: [], usedByTruncated: false } }), service = fixture.credentialDocuments
    const id = service.openCredential('c1', 'Cred')
    await settled()
    expect(await service.save(id)).toBe(true)
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()
    service.setChange(id, true)
    expect(service.shownProblems(id)).toEqual([])
    expect(await service.save(id)).toBe(false)
    expect(service.shownProblems(id).map(problem => problem.message)).toContain(credentialText.secretRequired)
  })
  it('a proxy\'s new credential shows each error at its own field', async () => {
    const fixture = workbench()
    const id = fixture.proxyDocuments.newProxy('c1')
    await settled()
    fixture.proxyDocuments.updateDraft(id, { name: 'Writer', credentialMode: 'new' })
    const host = await mount(fixture, ProxyDocument, id)
    expect(errors(host)).toEqual([])
    await act(async () => { await fixture.proxyDocuments.save(id); await settled() })
    expect(errors(host)).toEqual([agentProxyText.newCredentialName, agentProxyText.newCredentialIdentity, credentialText.secretRequired])
    expect(rowOf(host, 'Identity').querySelector('input')!.getAttribute('aria-invalid')).toBe('true')
  })
  it('a password corrected after its confirmation matched is said not to match', async () => {
    const credential = { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }
    for (const kind of ['new', 'existing', 'proxy'] as const) {
      const fixture = workbench(kind === 'existing' ? { credentialDocument: { credential, platform: 'box', providers: [], usedBy: [], usedByTruncated: false } } : {})
      const service = kind === 'proxy' ? fixture.proxyDocuments : fixture.credentialDocuments
      const id = kind === 'new' ? fixture.credentialDocuments.newCredential('c1') : kind === 'existing' ? fixture.credentialDocuments.openCredential('c1', 'Cred') : fixture.proxyDocuments.newProxy('c1')
      const again = async (on: boolean) => { await act(async () => {
        if (kind === 'existing') fixture.credentialDocuments.setChange(id, on)
        if (kind === 'proxy') fixture.proxyDocuments.setCredentialMode(id, on ? 'new' : 'existing')
        await settled()
      }) }
      await settled()
      await again(true)
      const host = await mount(fixture, kind === 'proxy' ? ProxyDocument : CredentialDocument, id)
      const type = async (field: 'secret' | 'confirm', value: string) => { await act(async () => { service.setSecret(id, field, value); await settled() }) }
      await type('secret', 'a')
      await leave(host, 'Password')
      // Not while the confirmation is still being typed.
      await type('confirm', 'x')
      expect(errors(host), kind).toEqual([])
      await type('confirm', 'a')
      await leave(host, 'Confirm Password')
      expect(errors(host), kind).toEqual([])
      await type('secret', 'ab')
      await leave(host, 'Password')
      expect(errors(host), kind).toEqual([credentialText.secretMismatch])
      expect(rowOf(host, 'Confirm Password').querySelector('input')!.getAttribute('aria-invalid'), kind).toBe('true')
      expect(host.querySelector('.inspector-tab [data-problem="error"]'), kind).not.toBeNull()
      if (kind === 'new') continue
      // Both fields emptied and asked for again start over.
      await again(false)
      await again(true)
      await type('secret', 'a')
      expect(errors(host), kind).toEqual([])
    }
  })
})

/** Runs a save with its answer held back, so the focus drops from what it turns off as it does in Chromium, then answers it. */
async function saveDropping(fixture: Fixture, save: () => unknown): Promise<boolean> {
  let answer!: () => void
  fixture.api.executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }) }))
  await act(async () => { void save(); await settled() })
  const dropped = dropDisabledFocus()
  await act(async () => { answer(); await settled() })
  return dropped
}
const answers = (fixture: Fixture, patch: Partial<ActionDescribeResult>) => fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { ...described, ...patch } }))
const buttonOf = (root: ParentNode, words: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === words)!

describe('the keyboard focus after a save or a read', () => {
  it('goes from New Job\'s first choice to the new job\'s Name, blank or copied, and stays with someone who has gone elsewhere', async () => {
    for (const way of ['blank', 'copy', 'elsewhere'] as const) {
      const fixture = workbench()
      const id = fixture.jobDocuments.newJob('c1')
      await settled()
      const host = await mount(fixture, JobDocument, id)
      const choice = host.querySelector<HTMLButtonElement>('.agent-job-start-choice')!, other = document.createElement('button')
      const hints = [...host.querySelectorAll('.agent-job-start .field-note')].map(note => note.textContent)
      expect(hints).toEqual([expect.stringContaining('Create'), expect.stringContaining('until Create'), expect.stringContaining('until Create')])
      document.body.append(other)
      cleanups.push(() => other.remove())
      await act(async () => { (way === 'elsewhere' ? other : choice).focus(); await settled() })
      if (way === 'copy') answers(fixture, { agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true } as AgentJobDocumentModel })
      await act(async () => { if (way === 'copy') void fixture.jobDocuments.startCopy(id, 'Nightly'); else fixture.jobDocuments.startBlank(id); await settled() })
      expect(host.querySelector('.agent-job-start'), way).toBeNull()
      const field = host.querySelector<HTMLInputElement>('input[data-agent-job-focus]')!
      expect(field.value, way).toBe(way === 'copy' ? 'Copy of Nightly' : '')
      expect(document.activeElement, way).toBe(way === 'elsewhere' ? other : field)
    }
  })
  it('goes into the part a button opens in its own place, and back when that part closes', async () => {
    const press = async (button: HTMLElement) => { await act(async () => { button.focus(); button.click(); await settled() }) }
    const proxies = workbench()
    const proxy = await mount(proxies, ProxyDocument, proxies.proxyDocuments.newProxy('c1'))
    await press(buttonOf(proxy, 'New Credential'))
    expect(document.activeElement).toBe(proxy.querySelector('[aria-label="New credential"] input'))
    await press(buttonOf(proxy, 'Use an existing one'))
    expect(document.activeElement).toBe(rowOf(proxy, 'Credential').querySelector('select'))
    // Someone who only comes back to the list has not left it empty.
    expect(errors(proxy)).toEqual([])

    const alerts = workbench()
    const alert = await mount(alerts, AlertDocument, alerts.alertDocuments.openNew('c1'))
    expect(buttonOf(alert, 'New Operator')).toBeDefined()
    for (const close of ['Cancel', 'Add']) {
      await press(buttonOf(alert, 'New Operator'))
      const field = alert.querySelector<HTMLInputElement>('[aria-label="New Operator Name"]')!
      for (const address of ['E-mail Address', 'Pager Address']) {
        expect(alert.querySelector(`[aria-label="New Operator ${address}"]`)?.getAttribute('placeholder')).toBe(address)
      }
      expect(document.activeElement, close).toBe(field)
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Night shift')
        field.dispatchEvent(new Event('input', { bubbles: true }))
        await settled()
      })
      await press(buttonOf(alert, close))
      expect(document.activeElement, close).toBe(buttonOf(alert, 'New Operator'))
    }
  })
  it('goes to the schedule\'s row when a job\'s schedule is attached, removed, put back or copied', async () => {
    const [own, other] = [{ id: 4, name: 'Hourly' }, { id: 5, name: 'Quarter end' }].map(item => ({ ...defaultSchedule(20261122), ...item, owner: 'sa', jobCount: 2, version: 1, modified: '2026-11-20T10:00:00.000' }) as AgentScheduleRecord)
    const fixture = workbench({ agentJobDocument: { ...jobModel, job: nightly, alerts: [], alertsEditable: true, schedules: [own] } as AgentJobDocumentModel, agentSchedules: { ...schedulesModel, schedules: [own!, other!] } })
    const service = fixture.jobDocuments, id = service.openJob('c1', 'Nightly')
    await settled()
    service.setFrame(id, { ...service.get(id)!.frame, section: 'schedules' })
    const host = await mount(fixture, JobDocument, id)
    const press = async (words: string) => { await act(async () => { const button = buttonOf(host, words); button.focus(); button.click(); await settled() }) }
    const row = () => host.querySelector('.agent-job-schedules-rail [aria-current]')
    const select = async (key: string) => { await act(async () => { service.selectSchedule(id, key); await settled() }) }
    const steps = [
      { from: 's:4', words: 'Remove from This Job', row: 'Hourly · removed' }, { from: 's:4', words: 'Undo', row: 'Hourly' }, { from: 's:4', words: jobScheduleText.copy, row: jobScheduleText.copyName('Hourly') },
      { from: 'pick:5', words: 'Attach to This Job', row: 'Quarter end · attached on save' }
    ]
    await act(async () => { service.setScheduleSearch(id, 'Quarter'); await settled() })
    for (const step of steps) {
      await select(step.from)
      await press(step.words)
      expect(row()?.textContent, step.words).toContain(step.row)
      expect(document.activeElement, step.words).toBe(row())
    }
    // One not saved yet leaves the list, with nothing chosen in its place.
    await press('Remove from This Job')
    expect(row()).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('.agent-schedule-add'))
  })
  it('goes into Create several and stays there through a full editor, the resets and the review', async () => {
    const offered = { ...jobModel, owners: ['sa', 'etl'], categories: [uncategorizedCategory, 'Reports'] }
    const fixture = workbench({ agentJobDocument: offered }), service = fixture.jobDocuments, id = service.newJob('c1')
    await settled()
    answers(fixture, { agentJobDocument: { ...offered, job: nightly, alerts: [], alertsEditable: true } as AgentJobDocumentModel })
    await service.startCopy(id, 'Nightly')
    const focus = vi.spyOn(service, 'focus').mockImplementation(shown => { setImmediate(() => focusJobDocument(shown)) })
    const host = await mount(fixture, JobDocument, id)
    const press = async (button: HTMLElement) => { await act(async () => { button.focus(); button.click(); await settled() }) }
    const named = (label: string) => host.querySelector(`[aria-label="${label}"]`)
    expect(host.textContent).toContain(agentJobText.newHint)
    await press(buttonOf(host, createSeveralText.start))
    expect(named('Name, row 1')).not.toBeNull()
    expect(document.activeElement).toBe(named('Name, row 1'))
    // A row's full editor, and back to that row.
    await press(buttonOf(host, createSeveralText.addRow))
    await press(buttonOf(host, createSeveralText.openEditor))
    const editorId = Object.values(service.getSnapshot().documents).find(state => state.row)!.id
    const editor = await mount(fixture, JobDocument, editorId)
    // The app waits for the new tab to be drawn; here it is mounted after the move was asked for, so that move is made again.
    await act(async () => { focusJobDocument(focus.mock.lastCall![0]); await settled() })
    expect(editor.contains(document.activeElement)).toBe(true)
    await press([...editor.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent?.includes('Changes from source'))!)
    expect(editor.querySelector('[data-agent-job-copy]')).not.toBeNull()
    expect(editor.textContent).not.toContain(agentJobText.newHint)
    expect(editor.textContent).toContain(createSeveralText.editorBanner(2))
    // The same button goes to the editor it already opened.
    await press(buttonOf(host, createSeveralText.openEditor))
    expect(editor.contains(document.activeElement)).toBe(true)
    await act(async () => { service.updateDraft(editorId, { name: 'Weekly', description: 'Loads', owner: 'etl', category: 'Reports' }); await settled() })
    await press(buttonOf(editor, 'Back to the table'))
    expect(document.activeElement).toBe(named('Name, row 2'))
    // Each Reset takes its difference away: the next one has the focus, then the row, and never the button that leaves the table.
    const resets = () => [...host.querySelectorAll<HTMLElement>('[aria-label="Differences"] button')]
    const count = resets().length
    expect(count).toBe(3)
    const second = resets()[1]!.getAttribute('aria-label')
    await press(resets()[0]!)
    expect(resets()).toHaveLength(count - 1)
    expect(document.activeElement!.getAttribute('aria-label')).toBe(second)
    while (resets().length > 1) { await press(resets().at(-1)!); expect(document.activeElement).toBe(resets().at(-1)) }
    await press(resets()[0]!)
    expect(resets()).toHaveLength(0)
    expect(document.activeElement).toBe(named('Name, row 2'))
    const review = () => host.querySelector<HTMLButtonElement>('.agent-several-bar .primary')!
    expect(review().disabled).toBe(false)
    await act(async () => { review().focus(); review().click(); await settled() })
    const back = buttonOf(host, 'Back to the Table')
    expect(document.activeElement).toBe(back)
    await act(async () => { back.click(); await settled() })
    expect(document.activeElement).toBe(review())
    // While jobs are being created no button leads back: the focus waits, off the Open link of a job already there, for the results' way back.
    await act(async () => { service.setSeveralCell(id, 'r1', 'name', 'Hourly'); await settled() })
    await act(async () => { review().focus(); review().click(); await settled() })
    const answer: ((ok: boolean) => void)[] = []
    fixture.api.executeObjectAction.mockImplementation(() => new Promise(resolve => { answer.push(ok => resolve(ok ? { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } } : { ok: false, error: 'Refused.' })) }))
    await press(buttonOf(host, createSeveralText.create(2)))
    await act(async () => { answer[0]!(true); await settled() })
    expect(answer).toHaveLength(2)
    const link = buttonOf(host, createSeveralText.open)
    expect(service.get(id)?.several?.phase).toBe('creating')
    expect(link).toBeDefined()
    expect(document.activeElement).toBe(document.body)
    await act(async () => { answer[1]!(false); await settled() })
    expect(service.get(id)?.several?.phase).toBe('done')
    expect(document.activeElement).toBe(buttonOf(host, createSeveralText.backToTableButton))
    expect(host.textContent).toContain(createSeveralText.backHint)
    await press(buttonOf(host, createSeveralText.backToTableButton))
    await press(review())
    await press(buttonOf(host, createSeveralText.create(1)))
    await act(async () => { answer[2]!(true); await settled() })
    expect(document.activeElement).toBe(buttonOf(host, createSeveralText.close))
    expect(buttonOf(host, createSeveralText.backToTableButton)).toBeUndefined()
    expect(host.textContent).not.toContain(createSeveralText.backHint)
    const success = '.agent-several-results tr[data-state="created"] [data-icon="pass"]'
    expect(host.querySelectorAll(success)).toHaveLength(2)
    expect(stylesheetRules().find(rule => rule.selector === success)?.declarations).toContainEqual({ property: 'color', value: 'var(--varia-successForeground)' })
  })
  const record = { ...defaultSchedule(20261122), id: 4, name: 'Hourly', owner: 'sa', jobCount: 0, version: 1, modified: '2026-11-20T10:00:00.000' } as AgentScheduleRecord
  it('goes to a created schedule\'s row, and back to the field a save turned off', async () => {
    const fixture = workbench()
    const id = fixture.schedules.open('c1', true)
    const host = await mount(fixture, SchedulesDocument as ComponentType<{ documentId: string }>, id)
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, name: 'Hourly' }); await settled() })
    const room = () => rowOf(host, 'Name').querySelector<HTMLElement>('.property-field-reserve')?.dataset.reserve
    expect(room()).toBe(scheduleText.nameRequired)
    const create = buttonOf(host, 'Create')
    create.focus()
    answers(fixture, { agentSchedules: { ...schedulesModel, schedules: [record] } })
    await saveDropping(fixture, () => create.click())
    const row = host.querySelector<HTMLElement>('.agent-schedules-row[aria-current]')!
    expect(row.textContent).toBe('Hourly')
    expect(document.activeElement).toBe(row)
    // As every schedule does, the created one keeps the room, so its fields stay where they were.
    expect(room()).toBe(scheduleText.nameRequired)
    // Ctrl+S from Name.
    const field = host.querySelector<HTMLInputElement>('[data-schedule-name]')!
    await act(async () => { fixture.schedules.update(id, { ...scheduleFieldsOf(record), name: 'Every hour' }); field.focus(); await settled() })
    answers(fixture, { agentSchedules: { ...schedulesModel, schedules: [{ ...record, name: 'Every hour', version: 2 }] } })
    expect(await saveDropping(fixture, () => fixture.schedules.save(id))).toBe(true)
    expect(document.activeElement).toBe(field)
  })
  it('stays in the document when a credential is saved from a password field', async () => {
    const saved = { credential: { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }, platform: 'box' as const, providers: [], usedBy: [], usedByTruncated: false }
    const type = (service: Fixture['credentialDocuments'], id: string) => { service.setSecret(id, 'secret', 'a test value'); service.setSecret(id, 'confirm', 'a test value') }
    for (const existing of [false, true]) {
      const fixture = workbench(existing ? { credentialDocument: saved } : {}), service = fixture.credentialDocuments
      const id = existing ? service.openCredential('c1', 'Cred') : service.newCredential('c1')
      const host = await mount(fixture, CredentialDocument, id)
      await act(async () => { if (existing) service.setChange(id, true); else service.updateDraft(id, { name: 'Cred', identity: 'CONTOSO\\svc' }); type(service, id); await settled() })
      rowOf(host, 'Confirm Password').querySelector('input')!.focus()
      answers(fixture, { credentialDocument: saved })
      expect(await saveDropping(fixture, () => service.save(id))).toBe(true)
      expect(document.activeElement, existing ? 'existing' : 'new').toBe(host.querySelector('[data-inspector-tab="credential"]'))
    }
  })
  const operatorsCase: Pick<Case, 'title' | 'document' | 'open' | 'change'> = {
    title: 'Operators and Notifications', document: OperatorsDocument, open: f => f.operatorsDocuments.open('c1', { kind: 'agent' }),
    change: (f, id) => f.operatorsDocuments.updateDraft(id, matrix => withCell(matrix, 'Severity 017', 'DBA Team', notifyEmail | notifyPager))
  }
  it.each([...cases, operatorsCase].map(item => ({ ...item, noun: item === operatorsCase ? 'notifications' : item.title.replace('New ', '').toLowerCase() })))('$title asks before Reload drops changes, and Reload keeps the focus through the read', async ({ title, document: view, open, change, noun }) => {
    const fixture = workbench()
    const id = open(fixture)
    await settled()
    if (title === 'New Job') fixture.jobDocuments.startBlank(id)
    const host = await mount(fixture, view, id)
    await act(async () => { change(fixture, id); await settled() })
    const services = [fixture.alertDocuments, fixture.operatorDocuments, fixture.proxyDocuments, fixture.credentialDocuments, fixture.jobDocuments, fixture.operatorsDocuments]
    const service = services.find(item => item.get(id))!
    const reload = buttonOf(host, 'Reload'), question = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
    reload.focus()
    await act(async () => { service.reload(id); await settled() })
    expect(question()?.textContent).toContain(`Discard your changes and read the ${noun} again?`)
    const reads = fixture.api.describeObject.mock.calls.length
    let read!: () => void
    fixture.api.describeObject.mockImplementationOnce(() => new Promise(resolve => { read = () => resolve({ ok: true, value: described }) }))
    await act(async () => { buttonOf(question()!, 'Discard and Reload').click(); await settled() })
    expect(question()).toBeNull()
    expect(fixture.api.describeObject.mock.calls.length).toBe(reads + 1)
    expect(service.get(id)!.phase).toBe('loading')
    expect(document.activeElement).toBe(reload)
    // Reading turns Reload off, which drops the focus.
    dropDisabledFocus()
    await act(async () => { read(); await settled() })
    expect(fixture.documents.get(id)?.dirty).toBe(false)
    // As it opened, so no tab is marked again either.
    expect(host.querySelector('.inspector-tab [data-problem]')).toBeNull()
    // New Job goes back to its first choice, which has no Reload.
    expect(document.activeElement).toBe(title === 'New Job' ? host.querySelector('.agent-job-start-choice') : reload)
  })
})

describe('an Agent document\'s header, tabs and Vitals', () => {
  it('has a job\'s last outcome in a word, its usual time listed before History is read, and room for a run in progress', async () => {
    const job = {
      jobId: '11111111-2222-3333-4444-555555555555', name: 'Nightly', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
      netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastRun: '2026-11-20T02:00:00', lastOutcome: 0
    }
    const fixture = workbench({ agentJobDocument: { ...jobModel, job, alerts: [], alertsEditable: true } as AgentJobDocumentModel })
    const id = fixture.jobDocuments.openJob('c1', 'Nightly')
    const host = await mount(fixture, JobDocument, id)
    const fact = (label: string) => [...host.querySelectorAll<HTMLElement>('.inspector-vitals-body .fact-grid-row')].find(row => row.querySelector('dt')!.textContent === label)!.querySelector('dd')!
    expect(fixture.jobDocuments.history.get(id)?.loaded).toBeFalsy()
    expect([fact('Usual Time').textContent, fact('Usual Time').title]).toEqual(['—', 'Known once the job has succeeded in the runs msdb keeps.'])
    expect(fact('State').textContent).toBe('Failed')
    expect(fact('State').querySelector('[title]')!.getAttribute('title')).toBe('Idle · Last run failed')
    const headerFact = (label: string) => [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].find(item => item.querySelector('dt')!.textContent === label)!
    const duration = headerFact('Duration')
    expect(duration.title).toBe('Reading the run history…')
    // The run box is in the panel before the first sample, so nothing moves as History arrives.
    await act(async () => { fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' }); fixture.jobDocuments.setStepsView(id, 'flow'); fixture.jobDocuments.setFlowOverlay(id, 'last'); await settled() })
    const panel = host.querySelector<HTMLElement>('.agent-flow-side .agent-flow-sec')!
    expect(fixture.jobDocuments.history.get(id)?.loaded).toBe(false)
    expect(panel.querySelector<HTMLSelectElement>('select[aria-label="Run to Draw"]')?.disabled).toBe(true)
    expect(panel.querySelector('[role="status"]')!.textContent).toBe("Reading the job's history…")
    // As wide as it gets, so Next Run and Owner stay in place as a run starts and ends.
    expect(['Last Run', 'Duration', 'Next Run'].map(label => headerFact(label).querySelector('dd')!.dataset.reserve)).toEqual(['Succeeded 2026-10-20 20:00', 'In progress usual 00:00:00', 'Mon 2026-10-20 20:00\nWed 2026-10-20 20:00'])
    const room = stylesheetRules().find(rule => rule.selector === '.inspector-kpi-value[data-reserve]::after')?.declarations
    expect(room).toEqual(expect.arrayContaining([{ property: 'content', value: "attr(data-reserve) / ''" }, { property: 'height', value: '0' }, { property: 'visibility', value: 'hidden' }, { property: 'white-space', value: 'pre' }]))
    // A value alone is not wider than the same words kept as room, by the gap before a second one.
    expect(stylesheetRules().find(rule => rule.selector === '.inspector-kpi-value[data-reserve] > :where(span):only-child')?.declarations).toEqual([{ property: 'grid-column', value: '1 / -1' }])
    expect(host.textContent).not.toContain('Multi-server')
  })
  it('says of a job without runs that it has not run yet, in place of its duration', async () => {
    const job = {
      jobId: '11111111-2222-3333-4444-555555555555', name: 'Nightly', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
      netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastOutcome: 5
    }
    const fixture = workbench({ agentJobDocument: { ...jobModel, job, alerts: [], alertsEditable: true } as AgentJobDocumentModel })
    const host = await mount(fixture, JobDocument, fixture.jobDocuments.openJob('c1', 'Nightly'))
    const duration = [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].find(item => item.querySelector('dt')!.textContent === 'Duration')!
    expect([duration.querySelector('dd')!.textContent, duration.title]).toEqual(['—', 'The job has not run yet.'])
  })
  it('says of a job reopened without its connection that its history waits for it, not that it is being read', async () => {
    const job = {
      jobId: '11111111-2222-3333-4444-555555555555', name: 'Nightly', enabled: true, description: '', category: uncategorizedCategory, owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '',
      netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 7, startStepId: 1, lastRun: '2026-11-20T02:00:00', lastOutcome: 0
    }
    const first = workbench({ agentJobDocument: { ...jobModel, job, alerts: [], alertsEditable: true } as AgentJobDocumentModel })
    const kept = first.jobDocuments.openJob('c1', 'Nightly')
    await settled()
    first.jobDocuments.updateDraft(kept, { description: 'Mine' })
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const id = fixture.documents.reopenKept('agentJob', { name: 'Job Properties - Nightly', state: first.documents.keepCustom(kept)!, targetId: '00000000-0000-4000-8000-000000000001' }).id
    const host = await mount(fixture, JobDocument, id)
    const duration = [...host.querySelectorAll<HTMLElement>('.inspector-kpi-item')].find(item => item.querySelector('dt')!.textContent === 'Duration')!
    expect(fixture.jobDocuments.get(id)?.restored).toBe(true)
    expect([duration.querySelector('dd')!.textContent, duration.title]).toEqual(['—', jobHistoryCopy.disconnected])
    await act(async () => { fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' }); fixture.jobDocuments.setStepsView(id, 'flow'); fixture.jobDocuments.setFlowOverlay(id, 'last'); await settled() })
    expect(host.querySelector('.agent-flow-side')!.textContent).toContain(jobHistoryCopy.disconnected)
    expect(host.textContent).not.toMatch(/Reading the /)
  })
  it('marks the tab of a saved alert or operator whose notifications reach no one with a warning', async () => {
    const quiet = { ...operator, email: '' }
    const fixture = workbench({
      agentOperatorDocument: { ...server, operator: quiet, alerts: [], notifications: [], jobs: [] },
      agentAlertDocument: {
        ...server, operators: [quiet], notifications: [{ operator: 'DBA Team', methods: notifyEmail }], jobs: [], databases: ['master'],
        alert: { id: 7, name: 'Severity 017', enabled: true, kind: 'event', messageId: 0, severity: 17, database: '', keyword: '', condition: '', wmiNamespace: '', wmiQuery: '', jobId: '', jobName: '', delay: 60, includeIn: 0, message: '', occurrences: 0 }
      }
    } as unknown as Partial<ActionDescribeResult>)
    const marks = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.inspector-tab-mark')].map(lead => lead.dataset.problem)
    expect(marks(await mount(fixture, OperatorDocument, fixture.operatorDocuments.open('c1', { kind: 'agentOperator', name: 'DBA Team' })))).toEqual(['warning', undefined, undefined])
    expect(marks(await mount(fixture, AlertDocument, fixture.alertDocuments.open('c1', { kind: 'agentAlert', name: 'Severity 017' })))).toEqual(['warning'])
  })
  it('names SQL Server Agent once in the header of the overview and of Job Activity Monitor', async () => {
    const fixture = workbench()
    for (const [document, id] of [[AgentOverview, fixture.agentOverview.open('c1')], [JobActivityMonitor, fixture.jobActivity.open('c1')]] as const) {
      const host = await mount(fixture, document as ComponentType<{ documentId: string }>, id)
      expect(host.querySelector('.document-heading')!.textContent!.split('SQL Server Agent')).toHaveLength(2)
    }
  })
  it('titles a saved object by its name before it is read', async () => {
    const fixture = workbench()
    fixture.api.describeObject.mockImplementation(() => new Promise(() => {}))
    const opened: readonly (readonly [ComponentType<{ documentId: string }>, string, string, string])[] = [
      [AlertDocument, fixture.alertDocuments.open('c1', { kind: 'agentAlert', name: 'Severity 017' }), 'Severity 017', 'Alert Properties'],
      [OperatorDocument, fixture.operatorDocuments.open('c1', { kind: 'agentOperator', name: 'DBA Team' }), 'DBA Team', 'Operator Properties'],
      [ProxyDocument, fixture.proxyDocuments.openProxy('c1', 'Writer'), 'Writer', 'Proxy Account Properties'],
      [CredentialDocument, fixture.credentialDocuments.openCredential('c1', 'Cred'), 'Cred', 'Credential Properties'],
      [JobDocument, fixture.jobDocuments.openJob('c1', 'Nightly'), 'Nightly', 'Job Properties']
    ]
    for (const [document, id, name, subtitle] of opened) {
      const host = await mount(fixture, document, id)
      expect(['.document-title', '.document-subtitle'].map(part => host.querySelector(part)!.textContent)).toEqual([name, subtitle])
    }
  })
  it('has no notes about what Varia does not do yet', () => {
    const facts = { reads: { mail: { state: 'ok' }, jobs: { state: 'ok' }, alerts: { state: 'ok' }, agent: { state: 'ok' } }, mailXps: 0, jobs: [], alerts: [] } as unknown as Parameters<typeof mailCheck>[0]
    expect(mailCheck(facts)).toMatchObject({ title: 'Agent mail is not set up', detail: expect.stringContaining('Configure Database Mail and SQL Server Agent\'s mail profile in a query window') })
    expect([mailCheck(facts).detail, agentAlertText.wmiReadOnly].filter(text => /\byet\b/.test(text))).toEqual([])
  })
})

describe('the Agent\'s fields and facts', () => {
  const rules = stylesheetRules()
  const value = (selector: string, property: string) => rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).includes(selector)).flatMap(rule => rule.declarations).filter(declaration => declaration.property === property).at(-1)?.value
  it('shows an existing credential\'s name as text, not as a box to type in', async () => {
    const fixture = workbench({ credentialDocument: { credential: { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }, platform: 'box', providers: [], usedBy: [], usedByTruncated: false } })
    const id = fixture.credentialDocuments.openCredential('c1', 'Cred')
    const host = await mount(fixture, CredentialDocument, id)
    const input = rowOf(host, 'Name').querySelector('input')!
    expect([input.readOnly, input.matches('.property-input[data-fixed]')]).toEqual([true, true])
    const readOnly = 'input.property-input[data-fixed]'
    // No border at all: forced colors would paint a transparent one.
    expect([value(readOnly, 'background'), value(readOnly, 'border')]).toEqual(['transparent', '0'])
    // Being read-only is not enough: the Device box of Restore Database is too, and its button fills it.
    expect(rules.map(({ selector }) => selector).filter(selector => selector.includes(':read-only'))).toEqual([])
    const fresh = workbench()
    expect(rowOf(await mount(fresh, CredentialDocument, fresh.credentialDocuments.newCredential('c1')), 'Name').querySelector('[data-fixed]')).toBeNull()
    // The focus ring, inside the box, stays clear of the words, which start where the facts' do.
    expect([value(readOnly, 'padding-inline'), value(readOnly, 'margin-inline-start')]).toEqual(['var(--varia-space-1)', 'calc(-1 * var(--varia-space-1))'])
  })
  it.each(documentCases.filter(item => ['New Alert', 'New Operator', 'New Proxy'].includes(item.title)))('shows the switch state in $title', async ({ title, document, open }) => {
    const fixture = workbench()
    const host = await mount(fixture, document, open(fixture))
    const field = rowOf(host, 'Enabled')
    const control = field.querySelector<HTMLInputElement>('[role="switch"]')!
    const text = () => field.querySelector('.switch-state')?.textContent
    expect(text()).toBe('Enabled')
    await act(async () => { control.click(); await settled() })
    expect(text()).toBe('Disabled')
    if (title === 'New Proxy') {
      const group = host.querySelector('.agent-proxy-subsystems')!
      const count = group.querySelector('[aria-live="polite"]')!
      expect(count.classList.contains('visually-hidden')).toBe(true)
      await act(async () => { group.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); await settled() })
      expect(host.querySelector('.agent-proxy-subsystems')?.previousElementSibling?.textContent).toBe('Active subsystems · 1 of 1')
      expect(count.textContent).toBe('1 of 1 subsystems')
    }
  })
  it('keeps the labels of Add Recommended Alerts and Delete apart from their fields, in the shared rows', async () => {
    const fixture = workbench()
    const id = fixture.operatorsDocuments.open('c1', { kind: 'agent' })
    const host = await mount(fixture, OperatorsDocument, id)
    const press = async (words: string) => { await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.startsWith(words))!.click(); await settled() }) }
    await press('Add Recommended Alerts')
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    // The list scrolls, so it keeps room of its own for the focus ring of the checkboxes at its edge.
    expect(dialog.querySelectorAll('.agent-recommended-list > li')).toHaveLength(11)
    expect(value('.agent-recommended-list', 'max-height')).toBe('min(320px, 40vh)')
    expect(value('.agent-recommended-list', 'overflow')).toBe('auto')
    // The labels are the size of the dialog's own text, here and in Delete, also Object Explorer's.
    for (const place of ['.sub-dialog', '.object-dialog-delete']) expect([value(`${place} .property-field-label`, 'font-size'), value(`${place} .property-field-label`, 'line-height')], place).toEqual(['var(--varia-size-sm)', 'var(--varia-line-sm)'])
    expect([value('.connection-modal', 'font-size'), !!dialog.closest('.sub-dialog')]).toEqual(['var(--varia-size-sm)', true])
    expect([value('.agent-recommended-list', 'padding'), value('.agent-recommended-list', 'margin')]).toEqual(['0 var(--varia-space-1)', 'var(--varia-space-2) calc(-1 * var(--varia-space-1))'])
    const labels = () => [...dialog.querySelectorAll('.property-field-label')].map(label => label.textContent!.trim())
    expect(labels()).toEqual(['Notify Operator', 'Notify By', 'Delay Between Responses (minutes)'])
    expect([...rowOf(dialog, 'Notify By').querySelectorAll('.checkbox-label')].map(label => label.textContent)).toEqual(['E-mail', 'Pager'])
    // Choosing nobody takes no row away.
    const select = rowOf(dialog, 'Notify Operator').querySelector('select')!
    await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); await settled() })
    expect(labels()).toHaveLength(3)
    expect([...dialog.querySelectorAll<HTMLInputElement>('.agent-recommended-by input')].map(input => [input.disabled, input.checked])).toEqual([[true, false], [true, false]])
    await act(async () => { [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!.click(); await settled() })
    await press('Delete & Reassign')
    expect(rowOf(document.querySelector<HTMLElement>('[role="alertdialog"]')!, agentOperatorText.reassign).querySelector('select')).not.toBeNull()
  })
  it('starts facts and fields in one column', () => {
    // A fact's label holds the gap, a field's row has it between its columns.
    const facts = '.inspector-pane-flow .agent-object-flow .fact-grid:not(.compact)', gap = 'var(--varia-space-3)'
    for (const [fact, field] of [[facts, '.inspector-pane-flow .agent-object-flow .property-field'], ['.agent-props-facts', '.agent-properties .property-field']] as const) {
      expect(value(field, 'grid-template-columns')).toBe('160px minmax(0, 1fr)')
      expect(value(field, 'column-gap')).toBe(gap)
      expect(value(fact, 'grid-template-columns')).toBe(`calc(160px + ${gap}) minmax(0, 1fr)`)
      expect(value(`${fact} .fact-grid-row > dt`, 'padding-right')).toBe(gap)
    }
    // Checkboxes too, without the browser's own margin before them.
    const boxes = rules.find(rule => rule.selector.includes('.agent-alert-include') && rule.selector.includes('> label > input'))!
    for (const group of ['.agent-alert-include', '.agent-operator-days', '.agent-step-inline', '.agent-proxy-checks', '.agent-step-row > label > input']) expect(boxes.selector).toContain(group)
    expect(boxes.declarations).toEqual([{ property: 'margin-inline-start', value: '0' }])
  })
  it('gives the words of a job\'s Schedules rail one edge, with the search under the heading of what it searches', async () => {
    const fixture = workbench()
    const id = fixture.jobDocuments.newJob('c1')
    await settled()
    fixture.jobDocuments.startBlank(id)
    const host = await mount(fixture, JobDocument, id)
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-inspector-tab="schedules"]')!.click(); await settled() })
    const scroll = host.querySelector<HTMLElement>('.agent-job-schedules-scroll')!
    const search = scroll.querySelector('.search-field')!
    expect(search.previousElementSibling?.textContent).toBe('Add shared schedule')
    // Said once: the rail only says that there are none, and the page beside it what that means.
    expect(host.textContent!.split('it runs only when started').length).toBe(2)
    expect(value('.agent-job-schedules-fill .agent-job-schedules-scroll > p', 'margin-inline')).toBe('calc(var(--varia-space-2) + 1px)')
  })
  it('sets each header fact\'s label on its value\'s baseline', () => {
    for (const selector of ['.document-facts > div', '.inspector-kpi-item', '.inspector-kpi-value']) expect(value(selector, 'align-items'), selector).toBe('baseline')
  })
})
