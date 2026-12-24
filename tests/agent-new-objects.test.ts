// @vitest-environment happy-dom
// New Agent objects and credentials open clean: no error before a field is left or Save is tried, no unsaved mark before anything changes, and a
// Create that says what it still needs. With it, the shared field rows and their one value column.
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { agentAlertText, notifyEmail } from '../src/shared/actions/agent-alert'
import { agentJobText, uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { agentOperatorText, type AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import { agentProxyText, credentialText } from '../src/shared/actions/agent-proxy'
import { scheduleNameField, type AgentSchedulesModel } from '../src/shared/actions/agent-schedule'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import { leaveFields, shownProblems, stillMissing } from '../src/shared/agent/required'
import { scheduleText } from '../src/shared/agent/schedule'
import AlertDocument from '../src/renderer/src/agent/AlertDocument'
import CredentialDocument from '../src/renderer/src/agent/CredentialDocument'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import OperatorDocument from '../src/renderer/src/agent/OperatorDocument'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
import ProxyDocument from '../src/renderer/src/agent/ProxyDocument'
import SchedulesDocument from '../src/renderer/src/agent/SchedulesDocument'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { localStorage.clear(); cleanups.splice(0).forEach(cleanup => cleanup()) })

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
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, platform: 'win32' } as unknown as Workbench, children: createElement(document, { documentId }) })); await settled() })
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
    expect(host.querySelector('[data-problem="error"]')).toBeNull()
    expect(host.querySelector('[aria-invalid="true"]')).toBeNull()
    expect(fixture.documents.get(id)?.dirty).toBe(false)
    // Unavailable, with why.
    const create = [...host.querySelectorAll<HTMLButtonElement>('.document-verb')].find(button => button.textContent === 'Create')!
    expect(create.disabled).toBe(true)
    for (const message of missing) expect(create.title).toContain(message)
    // The room for the error is kept, so leaving the field moves no row.
    const row = rowOf(host, 'Name')
    expect(row.querySelector('.property-field-reserve')?.getAttribute('data-reserve')).toBe(name)
    await leave(host, 'Name')
    expect(errors(host)).toEqual([name])
    expect(row.querySelector('input')!.getAttribute('aria-invalid')).toBe('true')
    expect(row.querySelector('.property-field-reserve')).toBeNull()
    expect(fixture.documents.get(id)?.dirty).toBe(false)
    // Save says the rest.
    await act(async () => { expect(await save(fixture, id)).toBe(false); await settled() })
    expect(errors(host)).toEqual(expect.arrayContaining([...missing]))
    await act(async () => { change(fixture, id); await settled() })
    expect(fixture.documents.get(id)?.dirty).toBe(true)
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
})

describe('the Agent\'s fields and facts', () => {
  const rules = stylesheetRules()
  const value = (selector: string, property: string) => rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).includes(selector)).flatMap(rule => rule.declarations).filter(declaration => declaration.property === property).at(-1)?.value
  it('shows an existing credential\'s name as text, not as a box to type in', async () => {
    const fixture = workbench({ credentialDocument: { credential: { id: 9, name: 'Cred', identity: 'CONTOSO\\svc', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' }, platform: 'box', providers: [], usedBy: [], usedByTruncated: false } })
    const id = fixture.credentialDocuments.openCredential('c1', 'Cred')
    const host = await mount(fixture, CredentialDocument, id)
    const input = rowOf(host, 'Name').querySelector('input')!
    expect([input.readOnly, input.className]).toEqual([true, 'property-input'])
    const readOnly = 'input.property-input:read-only:not(:disabled)'
    expect([value(readOnly, 'background'), value(readOnly, 'border-color')]).toEqual(['transparent', 'transparent'])
  })
  it('keeps the labels of Add Recommended Alerts and Delete apart from their fields, in the shared rows', async () => {
    const fixture = workbench()
    const id = fixture.operatorsDocuments.open('c1', { kind: 'agent' })
    const host = await mount(fixture, OperatorsDocument, id)
    const press = async (words: string) => { await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.startsWith(words))!.click(); await settled() }) }
    await press('Add Recommended Alerts')
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const labels = () => [...dialog.querySelectorAll('.property-field-label')].map(label => label.textContent!.trim())
    expect(labels()).toEqual(['Notify operator', 'Notify by', 'Delay between responses (minutes)'])
    expect([...rowOf(dialog, 'Notify by').querySelectorAll('.checkbox-label')].map(label => label.textContent)).toEqual(['E-mail', 'Pager'])
    // Choosing nobody takes no row away.
    const select = rowOf(dialog, 'Notify operator').querySelector('select')!
    await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); await settled() })
    expect(labels()).toHaveLength(3)
    expect([...dialog.querySelectorAll<HTMLInputElement>('.agent-recommended-by input')].map(input => [input.disabled, input.checked])).toEqual([[true, false], [true, false]])
    await act(async () => { [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!.click(); await settled() })
    await press('Delete & reassign')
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
    expect(value('.agent-job-schedules-fill .agent-job-schedules-scroll > :not(ul)', 'margin-inline')).toBe('calc(var(--varia-space-2) + 1px)')
  })
  it('sets each header fact\'s label on its value\'s baseline', () => {
    for (const selector of ['.document-facts > div', '.inspector-kpi-item', '.inspector-kpi-value']) expect(value(selector, 'align-items'), selector).toBe('baseline')
  })
})
