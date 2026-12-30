// @vitest-environment happy-dom
// The Schedules document's grid (AG-10): the SQLAgentOperatorRole answer arrives after the schedules, and the grid's Enabled box on
// another login's schedule follows it at once, not only after the next selection or filter.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import JobSchedules from '../src/renderer/src/agent/JobSchedules'
import SharedScheduleNotice, { noticeNames } from '../src/renderer/src/agent/SharedScheduleNotice'
import SchedulesDocument from '../src/renderer/src/agent/SchedulesDocument'
import { focusSchedules, scheduleJobNames, schedulesText } from '../src/renderer/src/agent/SchedulesService'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { keepToastsClear } from '../src/renderer/src/kit/toast-clearance'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { AgentScheduleRecord, AgentSchedulesModel } from '../src/shared/actions/agent-schedule'
import { freq, noEndDate, subday } from '../src/shared/agent/schedule'
import { compare, selectorParts, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import { documentToast, connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const record = (id: number, name: string, owner: string): AgentScheduleRecord => ({
  name, enabled: false, freqType: freq.daily, freqInterval: 1, freqSubdayType: subday.once, freqSubdayInterval: 0, freqRelativeInterval: 0, freqRecurrenceFactor: 0,
  activeStartDate: 20260101, activeEndDate: noEndDate, activeStartTime: 23000, activeEndTime: 235959, id, jobCount: 0, owner, version: 3, modified: '2026-11-20T01:02:03.456'
})
const model: AgentSchedulesModel = { login: 'sa', sysadmin: false, platform: 'windows', now: '2026-11-22T14:30:00', schedules: [record(3, 'Off', 'dana')], jobs: [], durations: [] }
const profile = { platform: 'windows', engineEdition: 3, msdbAccess: true, sysadmin: false, userRole: false, readerRole: false, operatorRole: true, purgeHistory: true, serverServices: false, sessions: false, alterAnyCredential: false, clustered: false, databaseMail: false } as const

/** The shared notice: its sentence, the line of names under it, and the unseen wordings that keep its height. */
const namesOf = (notice: Element | null | undefined) => notice!.querySelector<HTMLElement>('.agent-schedule-shared-names')!
const noticeText = (notice: Element | null | undefined) => `${notice!.querySelector('p')!.textContent} ${namesOf(notice).textContent}`.trim()
const keptWords = (notice: Element | null | undefined) => [...notice!.querySelectorAll('[data-kept]')].map(item => item.textContent)

describe('The Schedules grid', () => {
  it("enables the Enabled box on another login's schedule once the operator role is read", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: model, elapsedMs: 1 } as ActionDescribeResult }))
    let answer: (value: unknown) => void = () => {}
    fixture.api.agentProfile.mockImplementation(() => new Promise(resolve => { answer = resolve }) as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const box = () => {
      const label = [...host.querySelectorAll('label')].find(item => item.textContent === 'Enabled: Off')
      const id = label?.getAttribute('for')
      return id ? host.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) : null
    }
    await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })
    expect(box()?.getAttribute('role')).toBe('switch')
    expect(box()?.disabled).toBe(true)
    await act(async () => { answer({ ok: true, value: { elapsedMs: 1, profile } }); for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })
    expect(box()?.disabled).toBe(false)
  })

  it.each([false, true])('opened for a schedule by its name goes to that schedule once read, unless the user has pressed something (%s)', async pressed => {
    const places: (() => void)[] = [], drawn = () => { act(() => { places.splice(0).forEach(place => place()) }) }
    const fixture = workbenchFixture({ placeFocus: place => { places.push(place) } })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    let land = () => {}
    const reading = new Promise<void>(resolve => { land = resolve })
    fixture.api.describeObject.mockImplementation(async () => { await reading; return { ok: true, value: { agentSchedules: { ...model, schedules: [record(1, 'Nightly', 'sa'), ...model.schedules] }, elapsedMs: 1 } as ActionDescribeResult } })
    const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { fixture.schedules.open('c1', false, 'Off'); await settle() })
    drawn()
    const box = host.querySelector('input[type="search"]')
    expect(document.activeElement).toBe(box)
    const input = pressed ? vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(windows.inputRevision + 1) : undefined
    await act(async () => { land(); await settle() })
    input?.mockRestore()
    drawn()
    expect(host.querySelector('button[aria-current]')?.textContent).toContain('Off')
    expect(document.activeElement).toBe(pressed ? box : host.querySelector('button[aria-current]'))
    // Read already: at once, from anywhere.
    await act(async () => { fixture.schedules.open('c1', false, 'Nightly'); await settle() })
    drawn()
    expect(document.activeElement?.textContent).toContain('Nightly')
  })

  it('says that no schedule matches, and Clear filters shows them all and returns to the filter box', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: model, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { await settle(); fixture.schedules.setFilter(id, 'nothing like it'); fixture.schedules.setView(id, 'disabled'); await settle() })
    expect(host.querySelector('.empty-state')?.textContent).toContain('No schedules match the filters')
    expect(host.textContent).not.toContain(schedulesText.unusedNote)
    // An empty Unused view says what it counts in its one message, not in a line of its own under it.
    await act(async () => { fixture.schedules.setView(id, 'unused'); await settle() })
    expect(host.querySelector('.empty-state-detail')?.textContent).toContain(schedulesText.unusedNote)
    expect(host.querySelector('.agent-schedules-note')).toBeNull()
    const clear = [...host.querySelectorAll<HTMLButtonElement>('.empty-state button')].find(button => button.textContent === 'Clear filters')!
    await act(async () => { clear.click(); await settle() })
    const box = host.querySelector<HTMLInputElement>('input[type="search"]')!
    expect(box.value).toBe('')
    expect(document.activeElement).toBe(box)
    expect(host.querySelector('[role="radio"][aria-checked="true"][data-value="all"]')).not.toBeNull()
    expect(host.querySelectorAll('table.agent-table tbody tr')).toHaveLength(1)
  })

  it('renders DocumentFrame header, Next Run column, ResizableSplit detail sash, and ScheduleEditor summary/cards', async () => {
    const enabledModel: AgentSchedulesModel = {
      ...model,
      schedules: [
        { ...record(1, 'Nightly 02:30', 'sa'), enabled: true, jobCount: 2 },
        record(3, 'Off', 'dana')
      ]
    }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: enabledModel, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })
    await act(async () => { fixture.schedules.select(id, '1'); for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) })

    // DocumentFrame header & body (no .document-content outer scroller)
    expect(host.querySelector('.document-frame > .document-header .document-title')?.textContent).toBe('Schedules')
    expect(host.querySelector('.document-frame > .document-content')).toBeNull()
    expect(host.querySelector('.document-frame > .document-header')?.textContent).toContain('2 schedules')
    expect(host.querySelectorAll('.document-header [role="radiogroup"] [role="radio"]').length).toBe(2)

    // Grid columns include Next Run & tabular Jobs
    const headers = [...host.querySelectorAll('table.agent-table thead th')].map(th => th.textContent)
    expect(headers).toEqual(['Name', 'When', 'Enabled', 'Jobs', 'Used by', 'Next Run', 'Owner'])
    const rows = [...host.querySelectorAll('table.agent-table tbody tr')]
    expect(rows[0].querySelectorAll('td')[3].className).toContain('num')
    expect(rows[0].querySelectorAll('td')[5].textContent).toMatch(/^\w{3} \d{4}-\d{2}-\d{2} 02:30$/)
    expect(rows[1].querySelectorAll('td')[5].textContent).toBe('Disabled')

    // ResizableSplit separator
    const sash = host.querySelector('[role="separator"][aria-label="Resize schedule detail"]')
    expect(sash).not.toBeNull()
    expect(sash?.getAttribute('aria-valuenow')).toBe('472')

    // ScheduleEditor summary leads .properties-fields and renders 2-card preview
    const editor = host.querySelector('.agent-schedule-editor')!
    expect(editor.firstElementChild?.className).toContain('agent-schedule-sentence')
    expect(editor.querySelector('[aria-label="Next 5 runs"]')).not.toBeNull()
    expect(editor.querySelector('[aria-label="Jobs using it"]')).not.toBeNull()

    // The header says what is under way, beside the count, which stays.
    const progress = () => host.querySelector('.document-header .document-progress')!.textContent
    const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
    let saved: () => void = () => {}, read: () => void = () => {}
    fixture.api.executeObjectAction.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }) }))
    expect(progress()).toBe('')
    let toggled: Promise<unknown> = Promise.resolve()
    await act(async () => { toggled = fixture.schedules.setEnabled(id, 1, false); await settle() })
    expect(progress()).toBe(schedulesText.busy.toggling)
    expect(host.querySelector('.document-header [role="status"]')?.textContent).toBe(schedulesText.busy.toggling)
    expect(host.querySelector('.document-header')?.textContent).toContain('2 schedules')
    await act(async () => { saved(); await toggled; await settle() })
    expect(progress()).toBe('')
    fixture.api.describeObject.mockImplementationOnce(() => new Promise(resolve => { read = () => resolve({ ok: true, value: { agentSchedules: enabledModel, elapsedMs: 1 } as ActionDescribeResult }) }))
    await act(async () => { fixture.schedules.refresh(id); await settle() })
    expect(progress()).toBe(schedulesText.reading)
    await act(async () => { read(); await settle() })
    expect(progress()).toBe('')
  })

  it('names the jobs that use each schedule, and turns its notice to a warning in place once a shared schedule is edited, with Save as new schedule', async () => {
    const job = (n: number, name: string) => ({ id: `0000000${n}-0000-4000-8000-000000000000`, name, enabled: true, owner: 'sa', version: 1 })
    const sysadmin: AgentSchedulesModel = {
      ...model, sysadmin: true,
      schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), enabled: true, jobCount: 2 }, { ...record(2, 'Month end', 'sa'), jobCount: 1 }, record(3, 'Off', 'dana')],
      jobs: [job(1, 'ETL – Sales load'), job(2, 'Copy of ETL – Sales load'), job(3, 'GL close extract')],
      links: [{ scheduleId: 1, jobId: job(1, '').id }, { scheduleId: 1, jobId: job(2, '').id }, { scheduleId: 2, jobId: job(3, '').id }]
    }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: sysadmin, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()

    // Used by: the Shared tag and the first job where two use it, the one job's name, nothing for an unused schedule; the title lists them all.
    const usedBy = () => [...host.querySelectorAll('table.agent-table tbody tr')].map(row => row.querySelectorAll('td')[4])
    // Screen readers hear "Shared:" and the full list (hidden text); the title gives the list on hover.
    expect(usedBy().map(cell => cell.textContent)).toEqual(['Shared: ETL – Sales load, +1 (ETL – Sales load, Copy of ETL – Sales load)', 'GL close extract', ''])
    expect(usedBy()[0].querySelector('.agent-schedule-shared')?.textContent).toBe('Shared')
    expect(usedBy()[0].getAttribute('title')).toBe('ETL – Sales load\nCopy of ETL – Sales load')

    // Selecting a shared schedule names both jobs; an edit turns that into the warning, and Save says how many jobs it changes.
    await act(async () => { fixture.schedules.select(id, '1') })
    await settle()
    const banner = () => host.querySelector('[role="group"][aria-label="Shared schedule"]')
    const save = () => [...host.querySelectorAll<HTMLButtonElement>('.agent-schedules-detail-actions button')].at(-1)!
    const line = () => noticeText(banner())
    const wordings = [schedulesText.sharedQuiet, schedulesText.sharedRuns, schedulesText.sharedRenamed].map(lead => `Shared by 2 jobs. ${lead} ETL – Sales load, Copy of ETL – Sales load.`)
    // Unseen in the same place, every state's words, for a number of jobs no Attach soon outgrows: the notice is as tall before the edit as after it.
    const room = [schedulesText.sharedQuiet, schedulesText.sharedRuns, schedulesText.sharedRenamed].map(lead => `Shared by 10 jobs. ${lead}`)
    const newButton = () => [...banner()!.querySelectorAll('button')].find(button => button.textContent === 'Save as new schedule')!
    expect(line()).toBe(wordings[0])
    expect(keptWords(banner())).toEqual(room)
    expect(namesOf(banner()).title).toBe('ETL – Sales load\nCopy of ETL – Sales load')
    expect([banner()!.hasAttribute('data-edited'), banner()!.querySelector('[role="alert"]'), newButton().disabled]).toEqual([false, null, true])
    const rules = (selector: string) => stylesheetRules().filter(rule => !rule.at.length && rule.selector === selector).flatMap(rule => rule.declarations)
    expect(rules('.agent-schedule-shared-lines > p')).toContainEqual({ property: 'grid-area', value: '1 / 1' })
    expect(rules('.agent-schedule-shared-lines > [data-kept]')).toContainEqual({ property: 'visibility', value: 'hidden' })
    // Its hidden alert stays inside it.
    expect(rules('.agent-schedule-shared-banner')).toContainEqual({ property: 'position', value: 'relative' })
    // However many jobs there are and whatever their names, they take one line.
    expect(rules('.agent-schedule-shared-banner .agent-schedule-shared-names')).toEqual(expect.arrayContaining([{ property: 'height', value: 'var(--varia-line-sm)' }, { property: 'white-space', value: 'nowrap' }, { property: 'overflow', value: 'hidden' }]))
    // Neither the mark of an edited schedule nor a long text asks for width; what is cut is in the tooltip.
    for (const column of ['name', 'when', 'usedby']) expect(rules(`.agent-schedules-grid .agent-schedules-${column}`), column).toContainEqual({ property: 'max-width', value: '0' })
    expect(['name', 'when', 'usedby'].map(column => host.querySelectorAll(`table.agent-table .agent-schedules-${column}`).length)).toEqual([4, 4, 4])
    const when = host.querySelector<HTMLElement>('td.agent-schedules-when')!
    expect(when.title).toBe(when.textContent)
    expect(save().textContent).toBe('Save')
    // The button keeps room for the words this schedule can show; the name gets the rest, and what is cut of it is in its tooltip.
    expect(save().dataset.reserve).toBe(schedulesText.saveShared(10))
    const heading = host.querySelector<HTMLElement>('.agent-schedules-detail-title > h3')!
    expect(heading.title).toBe(heading.textContent)
    expect(stylesheetRules().filter(rule => rule.selector === '.agent-schedules-detail-title > h3').flatMap(rule => rule.declarations)).toEqual(expect.arrayContaining([{ property: 'display', value: 'block' }, { property: 'text-overflow', value: 'ellipsis' }]))
    // So does its row in the list.
    expect(host.querySelector('.agent-schedules-row[aria-current] > .agent-schedules-row-name')!.closest('td')!.title).toBe(heading.textContent)
    expect(stylesheetRules().filter(rule => rule.selector === '.agent-schedules-row-name').flatMap(rule => rule.declarations)).toContainEqual({ property: 'text-overflow', value: 'ellipsis' })
    // The dot of an edit lies in room that every row keeps after its name, so it cuts nothing off the name.
    const row = () => host.querySelector('.agent-schedules-row[aria-current]')!
    expect(row().querySelector('.dirty-dot')).toBeNull()
    expect(rules('.agent-schedules-row')).toContainEqual({ property: 'padding-inline-end', value: 'calc(6px + var(--varia-space-1))' })
    expect(rules('.agent-schedules-row > .dirty-dot')).toEqual([{ property: 'margin-inline-end', value: 'calc(-6px - var(--varia-space-1))' }])
    const draft = fixture.schedules.draft(id)!
    await act(async () => { fixture.schedules.update(id, { ...draft.fields, activeStartTime: 33000 }) })
    expect([row().textContent, row().lastElementChild!.className, row().lastElementChild!.getAttribute('aria-label')]).toEqual([heading.textContent, 'dirty-dot', 'Unsaved changes'])
    expect(line()).toBe(wordings[1])
    // Typed back to what was read, there is nothing to save and no dot.
    await act(async () => { fixture.schedules.update(id, draft.fields) })
    expect([row().querySelector('.dirty-dot'), fixture.schedules.isDirty(id)]).toEqual([null, false])
    await act(async () => { fixture.schedules.update(id, { ...draft.fields, activeStartTime: 33000 }) })
    expect(keptWords(banner())).toEqual(room)
    expect([banner()!.hasAttribute('data-edited'), banner()!.querySelector('[role="alert"]')?.textContent, newButton().disabled]).toEqual([true, 'Shared by 2 jobs. Saving changes when all of them run.', false])
    expect(save().textContent).toBe('Save · changes 2 jobs')

    // A schedule one job uses is edited without the warning.
    await act(async () => { fixture.schedules.select(id, '2') })
    await settle()
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, activeStartTime: 33000 }) })
    expect(banner()).toBeNull()
    expect(save().textContent).toBe('Save · 1 change')
    // The button draws "Save · 1", so its tooltip says what is counted.
    expect(save().title.split('\n')[0]).toBe('Save · 1 change')
    expect(save().dataset.reserve).toBe('Save · 10')

    // Save as new schedule: the edits move to a new schedule's draft, and the shared one goes back to its settings as read.
    await act(async () => { fixture.schedules.select(id, '1') })
    await settle()
    await act(async () => { newButton().click() })
    const state = fixture.schedules.get(id)!
    expect(state.selected).toBe('new')
    expect(state.drafts['1']).toBeUndefined()
    expect(state.drafts.new.fields).toMatchObject({ name: 'Nightly 02:00 (copy)', activeStartTime: 33000 })
    expect(documentToast(fixture.notifications, id)).toContain('Nightly 02:00 keeps its settings')
    expect(banner()).toBeNull()

    // Attaching a second job in the draft puts the notice under the fields, once there is an edit to warn of: nothing above them moves.
    const under = () => !!banner() && !!(banner()!.compareDocumentPosition(host.querySelector('.agent-schedule-editor')!) & Node.DOCUMENT_POSITION_PRECEDING)
    await act(async () => { fixture.schedules.discard(id); fixture.schedules.select(id, '2'); fixture.schedules.discard(id) })
    await settle()
    await act(async () => { fixture.schedules.toggleJob(id, job(1, '').id, true) })
    expect(banner()).toBeNull()
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, name: 'Month start' }) })
    expect([under(), line()]).toEqual([true, 'Shared by 2 jobs. Renaming it renames it for all of them: GL close extract, ETL – Sales load.'])
    // One that a detach leaves to one job keeps its notice, and its room, until it is saved.
    await act(async () => { fixture.schedules.discard(id); fixture.schedules.select(id, '1') })
    await settle()
    await act(async () => { fixture.schedules.toggleJob(id, job(1, '').id, false) })
    expect([under(), line()]).toEqual([false, schedulesText.sharedOver])
    expect(keptWords(banner())).toEqual(room)
    // One more job is one more name in the same line, and no longer words.
    await act(async () => { fixture.schedules.discard(id); fixture.schedules.toggleJob(id, job(3, '').id, true) })
    expect([under(), line()]).toEqual([false, `Shared by 3 jobs. ${schedulesText.sharedQuiet} ETL – Sales load, Copy of ETL – Sales load, GL close extract.`])
    expect(keptWords(banner())).toEqual(room)
  })

  it('says what Unused counts under the list, so choosing the view moves no row, and keeps a sign of a change that is not read back', async () => {
    const listed: AgentSchedulesModel = { ...model, sysadmin: true, links: [], schedules: [record(3, 'Off', 'sa')] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const read = async () => ({ ok: true, value: { agentSchedules: listed, elapsedMs: 1 } as ActionDescribeResult }) as const
    fixture.api.describeObject.mockImplementation(read)
    fixture.api.executeObjectAction.mockImplementation(async () => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }))
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const grid = () => host.querySelector('table.agent-schedules-grid')!
    /** What stands before the grid, from the toolbar on, down each box that holds it. */
    const above = () => {
      const found: string[] = []
      for (let box: Element = grid(); !box.matches('.agent-schedules-doc'); box = box.parentElement!) for (let item = box.previousElementSibling; item; item = item.previousElementSibling) found.push(item.className)
      return found
    }
    const before = above()
    expect(before).toEqual([expect.stringContaining('agent-schedules-tools')])
    await act(async () => { fixture.schedules.setView(id, 'unused') })
    const note = [...host.querySelectorAll('p')].filter(item => item.textContent === schedulesText.unusedNote)
    expect(note).toHaveLength(1)
    expect(grid().compareDocumentPosition(note[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(above()).toEqual(before)

    // The switch went through and its read did not: the header keeps saying so once the notification is dismissed, and until a read lands.
    const pill = () => host.querySelector('.document-heading .status-pill:not(.document-progress *)')?.textContent
    expect(pill()).toBe('1 schedule')
    fixture.api.describeObject.mockImplementation(async () => ({ ok: false, code: 'SQL_ERROR', error: 'The read timed out.' }) as never)
    await act(async () => { await fixture.schedules.setEnabled(id, 3, true) })
    expect(documentToast(fixture.notifications, id)).toContain(`${schedulesText.savedUnread} The read timed out.`)
    const toast = fixture.notifications.getSnapshot().visible.at(-1)!
    expect(toast.actions?.map(action => action.label)).toEqual(['Refresh'])
    await act(async () => { fixture.notifications.dismiss(toast.id) })
    expect(pill()).toBe(schedulesText.unreadLabel)
    // A Refresh that fails too says why and leaves the sign; one that lands takes it away.
    await act(async () => { fixture.schedules.refresh(id) })
    await settle()
    expect(pill()).toBe(schedulesText.unreadLabel)
    fixture.api.describeObject.mockImplementation(read)
    await act(async () => { fixture.notifications.run(fixture.notifications.getSnapshot().visible.at(-1)!.id, fixture.notifications.getSnapshot().visible.at(-1)!.actions![0]!) })
    await settle()
    expect(pill()).toBe('1 schedule')
  })

  it('tags a shared schedule from its Jobs count below sysadmin before its jobs are read, and says when none of them are yours', async () => {
    const below: AgentSchedulesModel = { ...model, schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), jobCount: 3 }, { ...record(2, 'Theirs', 'sa'), jobCount: 2 }] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: { agentSchedules: params.schedule !== undefined ? { ...below, schedules: [], scheduleJobs: [] } : below, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const usedBy = () => [...host.querySelectorAll('table.agent-table tbody tr')].map(row => row.querySelectorAll('td')[4])
    expect(usedBy().map(cell => cell.textContent)).toEqual(['Shared: 3 jobs', 'Shared: 2 jobs'])
    expect(usedBy()[1].getAttribute('title')).toBe('Select it to list the jobs you can see.')
    await act(async () => { fixture.schedules.select(id, '2') })
    await settle()
    expect(usedBy()[1].textContent).toBe('Shared: 2 jobs you cannot see')
    expect(usedBy()[1].getAttribute('title')).toBe('None of the jobs that use it are yours, so none are listed.')
  })

  it("waits for a schedule's jobs before offering Attach below sysadmin, offers Read again when the read fails, and counts a pending detach before the read", async () => {
    const own = { id: '0000000a-0000-4000-8000-000000000000', name: 'Mine', enabled: true, owner: 'sa', version: 2 }
    const below: AgentSchedulesModel = { ...model, schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), jobCount: 2 }], jobs: [own, { ...own, id: '0000000b-0000-4000-8000-000000000000', name: 'Other mine' }] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    let jobsRead: () => Promise<unknown> = async () => ({ ok: true, value: { agentSchedules: { ...below, schedules: [], scheduleJobs: [own] }, elapsedMs: 1 } })
    fixture.api.describeObject.mockImplementation(async params => (params.schedule !== undefined ? jobsRead() : { ok: true, value: { agentSchedules: below, elapsedMs: 1 } }) as never)
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const attach = () => host.querySelector('select[aria-label="Attach a Job"]')
    const retry = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Read again')
    // While the read is under way nothing is offered; once it lists Mine, Other mine can be attached.
    let finish: (value: unknown) => void = () => {}
    jobsRead = () => new Promise(resolve => { finish = resolve })
    await act(async () => { fixture.schedules.select(id, '1') })
    expect(attach()).toBeNull()
    await act(async () => { finish({ ok: true, value: { agentSchedules: { ...below, schedules: [], scheduleJobs: [own] }, elapsedMs: 1 } }) })
    await settle()
    expect([...attach()!.querySelectorAll('option')].map(option => option.textContent)).toEqual(['Attach a Job…', 'Other mine'])
    // A failed read (here a Refresh's) offers Read again and Attach; Read again lists the jobs.
    jobsRead = async () => ({ ok: false, code: 'SQL_ERROR', error: 'Refused.' })
    await act(async () => { fixture.schedules.refresh(id) })
    await settle()
    expect(fixture.schedules.get(id)?.scheduleJobs?.[1]?.state).toBe('failed')
    expect(attach()).not.toBeNull()
    jobsRead = async () => ({ ok: true, value: { agentSchedules: { ...below, schedules: [], scheduleJobs: [own] }, elapsedMs: 1 } })
    await act(async () => { retry()!.click() })
    await settle()
    expect(fixture.schedules.get(id)?.scheduleJobs?.[1]?.state).toBe('ready')
    expect(retry()).toBeUndefined()
    // Detach Mine and edit: one job (unseen) is left, so no warning, and none either while a Refresh reads the jobs again.
    await act(async () => { fixture.schedules.toggleJob(id, own.id, false) })
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, activeStartTime: 33000 }) })
    expect(fixture.schedules.sharedEdit(id)).toBe(0)
    jobsRead = () => new Promise(() => {})
    await act(async () => { fixture.schedules.refresh(id) })
    await settle()
    expect(fixture.schedules.get(id)?.scheduleJobs?.[1]?.state).toBe('loading')
    expect(fixture.schedules.sharedEdit(id)).toBe(0)
  })

  it('counts a schedule by its newer jobs read in the grid, and treats sysadmin links without the jobs read as unlisted', async () => {
    const jobX = { id: '0000000c-0000-4000-8000-000000000000', name: 'X', enabled: true, owner: 'sa', version: 1 }
    const noJobs: AgentSchedulesModel = { ...model, sysadmin: true, schedules: [{ ...record(1, 'Two', 'sa'), jobCount: 2 }], jobs: undefined, links: [{ scheduleId: 1, jobId: jobX.id }, { scheduleId: 1, jobId: 'ffffffff-0000-4000-8000-000000000000' }] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: noJobs, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })
    const cell = () => host.querySelectorAll('table.agent-table tbody tr td')[4]
    expect(cell().textContent).toBe('Shared: 2 jobs')
    expect(cell().getAttribute('title')).toBe('Which jobs use it could not be read.')
    expect(fixture.schedules.jobsRead(id, 1)).toBe('failed')
    expect(scheduleJobNames({ ...model, schedules: [record(1, 'One', 'sa')] }, { 1: { state: 'ready', jobs: [jobX, { ...jobX, id: 'y', name: 'Y' }] } }).get(1)).toEqual(['X', 'Y'])
  })

  const renderBelow = async (jobCount: number) => {
    const jobX = { id: '0000000c-0000-4000-8000-000000000000', name: 'X', enabled: true, owner: 'sa', version: 1 }
    const below: AgentSchedulesModel = { ...model, schedules: [{ ...record(1, 'One', 'sa'), jobCount }], jobs: [jobX] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: { agentSchedules: params.schedule !== undefined ? { ...below, schedules: [], scheduleJobs: [jobX, { ...jobX, id: '0000000d-0000-4000-8000-000000000000', name: 'Y' }] } : below, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const cell = () => host.querySelectorAll('table.agent-table tbody tr td')[4]
    const before = cell().textContent
    await act(async () => { fixture.schedules.select(id, '1') })
    await settle()
    const after = cell().textContent
    await act(async () => { fixture.schedules.toggleJob(id, jobX.id, false); fixture.schedules.toggleJob(id, '0000000d-0000-4000-8000-000000000000', false) })
    return { before, after, note: host.querySelector('[aria-label="Jobs using it"]')?.textContent }
  }

  it("draws a selected schedule's newer jobs read in the grid when it lists more than the Jobs count", async () => {
    const { before, after, note } = await renderBelow(1)
    expect(before).toBe('1 job')
    expect(after).toBe('Shared: X, +1 (X, Y)')
    // Detaching both jobs says so, rather than that none use it or that the read failed.
    expect(note).toContain('Every job that uses it is detached on save.')
  })

  it("does not call every job detached when another login's job still uses the schedule", async () => {
    const { note } = await renderBelow(3)
    expect(note).not.toContain('Every job that uses it is detached on save.')
    expect(note).toContain('Only your own jobs are listed.')
  })

  it("warns in the job document once a shared schedule is edited, counting the newer read's jobs, and Copy for this job only clears it", async () => {
    const self = '0000000d-0000-4000-8000-000000000000', other = { id: '0000000e-0000-4000-8000-000000000000', name: 'Backup', enabled: true, owner: 'sa', version: 1 }
    const third = { ...other, id: '0000000f-0000-4000-8000-000000000000', name: 'Report' }
    // The job was read when only it used the schedule; the shared read since lists Backup and Report too.
    const jobDoc: AgentJobDocumentModel = {
      job: { jobId: self, name: 'ETL', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-01T00:00:00', modified: '2026-11-20T00:00:00.000', version: 4, startStepId: 1 },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'], operators: [], owners: ['sa'], steps: [], alerts: [], alertsEditable: true, mail: { checked: false, sysadmin: true },
      schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), enabled: true, jobCount: 1 }], now: '2026-11-22T14:30:00'
    }
    const shared: AgentSchedulesModel = { ...model, sysadmin: true, schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), enabled: true, jobCount: 3 }], jobs: [{ ...other, id: self, name: 'ETL' }, other, third],
      links: [self, other.id, third.id].map(jobId => ({ scheduleId: 1, jobId })) }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async params => ({ ok: true, value: (params.dialog === 'agentSchedules' ? { agentSchedules: shared, elapsedMs: 1 }
      : { agentJobDocument: jobDoc, elapsedMs: 1 }) as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'ETL')
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    fixture.jobDocuments.ensureShared(id)
    await settle()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const draw = async () => {
      const state = fixture.jobDocuments.get(id)!
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobSchedules, { state, model: state.model!, draft: state.draft!, editable: true, service: fixture.jobDocuments }) })) })
    }
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    fixture.jobDocuments.selectSchedule(id, 's:1')
    await draw()
    const banner = () => host.querySelector('[role="group"][aria-label="Shared schedule"]')
    expect(noticeText(banner())).toBe('Also used by 2 other jobs. A change here applies to them too: Backup, Report.')
    expect(banner()?.querySelector('[role="alert"]')).toBeNull()
    const before = keptWords(banner())
    expect(before).toHaveLength(3)
    // The notice's names are cut to one line; the card under the fields lists them all.
    const card = () => [...host.querySelectorAll('[aria-label="Also used by"] li')].map(item => item.textContent)
    expect(card()).toEqual(['Backup', 'Report'])
    fixture.jobDocuments.updateSchedule(id, 's:1', { ...fixture.jobDocuments.get(id)!.draft!.schedules[0].fields, activeStartTime: 40000 })
    await draw()
    expect(banner()?.querySelector('[role="alert"]')?.textContent).toBe('Also used by 2 other jobs. Saving changes when they run too.')
    expect(noticeText(banner())).toBe('Also used by 2 other jobs. Saving changes when they run too: Backup, Report.')
    expect(keptWords(banner())).toEqual(before)
    expect(card()).toEqual(['Backup', 'Report'])
    // The row counts as the banner does (the shared read's two other jobs, though the job read said none).
    expect(host.querySelector('.agent-schedule-item')?.textContent).toContain('shared with 2 jobs')
    // A rename alone says the other jobs take the new name, not that their runs change.
    const timed = fixture.jobDocuments.get(id)!.draft!.schedules[0].fields
    fixture.jobDocuments.updateSchedule(id, 's:1', { ...timed, activeStartTime: 23000, name: 'Nightly 03:00' })
    await draw()
    expect(noticeText(banner())).toBe('Also used by 2 other jobs. Renaming it renames it for those jobs too: Backup, Report.')
    const copy = [...banner()!.querySelectorAll('button')].find(button => button.textContent === 'Copy for this job only')!
    await act(async () => { copy.click() })
    await draw()
    expect(banner()).toBeNull()
    // The copy keeps the name the user gave it.
    expect(fixture.jobDocuments.get(id)!.draft!.schedules.at(-1)!.fields.name).toBe('Nightly 03:00')
  })

  it("still warns in the job document when sysadmin's capped links miss a shared schedule's other jobs", async () => {
    const self = '0000000d-0000-4000-8000-000000000000'
    const jobDoc: AgentJobDocumentModel = {
      job: { jobId: self, name: 'ETL', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa', emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0, created: '2026-01-01T00:00:00', modified: '2026-11-20T00:00:00.000', version: 4, startStepId: 1 },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'], operators: [], owners: ['sa'], steps: [], alerts: [], alertsEditable: true, mail: { checked: false, sysadmin: true },
      schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), enabled: true, jobCount: 3 }], now: '2026-11-22T14:30:00'
    }
    // The links list stopped at its cap before this schedule's other two links.
    const shared: AgentSchedulesModel = { ...model, sysadmin: true, schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), enabled: true, jobCount: 3 }], jobs: [{ id: self, name: 'ETL', enabled: true, owner: 'sa', version: 1 }], links: [{ scheduleId: 1, jobId: self }] }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    let answerShared: (() => void) | undefined
    fixture.api.describeObject.mockImplementation(async params => params.dialog === 'agentSchedules'
      ? await new Promise<{ ok: true, value: ActionDescribeResult }>(resolve => { answerShared = () => resolve({ ok: true, value: { agentSchedules: shared, elapsedMs: 1 } as ActionDescribeResult }) })
      : { ok: true, value: { agentJobDocument: jobDoc, elapsedMs: 1 } as ActionDescribeResult })
    const id = fixture.jobDocuments.openJob('c1', 'ETL')
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const draw = async () => {
      const state = fixture.jobDocuments.get(id)!
      await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(JobSchedules, { state, model: state.model!, draft: state.draft!, editable: true, service: fixture.jobDocuments }) })) })
    }
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    fixture.jobDocuments.selectSchedule(id, 's:1')
    await draw()
    // Before any shared read starts, nothing claims one is under way; while it runs, the notice says so rather than listing only yours.
    expect(host.textContent).not.toContain('Reading which jobs use it')
    fixture.jobDocuments.ensureShared(id)
    await settle()
    await draw()
    const notice = () => host.querySelector('[role="group"][aria-label="Shared schedule"]'), room = keptWords(notice())
    expect(noticeText(notice())).toBe('Also used by 2 other jobs. A change here applies to them too. Reading which jobs use it…')
    expect(host.textContent).not.toContain('Only your own jobs are listed')
    fixture.jobDocuments.updateSchedule(id, 's:1', { ...fixture.jobDocuments.get(id)!.draft!.schedules[0].fields, activeStartTime: 40000 })
    await draw()
    expect(host.querySelector('[role="group"][aria-label="Shared schedule"]')?.textContent).toContain('Reading which jobs use it')
    answerShared!()
    await settle()
    await draw()
    expect(host.textContent).not.toContain('Reading which jobs use it')
    const banner = host.querySelector('[role="group"][aria-label="Shared schedule"]')
    expect(banner?.querySelector('[role="alert"]')?.textContent).toBe('Also used by 2 other jobs. Saving changes when they run too.')
    // What the read says lands in the line already there, and the words that give the notice its height stay.
    expect(noticeText(banner)).toBe('Also used by 2 other jobs. Saving changes when they run too: 2 jobs Varia could not list.')
    expect(keptWords(banner)).toEqual(room)
    expect(host.querySelector('.agent-schedule-item')?.textContent).toContain('shared with 2 jobs')
  })

  it('names a bounded number of jobs in the shared notice and marks the disabled ones', () => {
    const text = (count: number, unnamed?: string) => {
      const jobs = Array.from({ length: count }, (_, index) => ({ id: String(index), name: `Job ${index + 1}`, enabled: index > 0 }))
      const host = document.createElement('div'), root = createRoot(host)
      act(() => root.render(createElement(SharedScheduleNotice, { count, words: () => ({ title: 'T.', quiet: 'Q:', runs: 'R:', renamed: 'N:' }), jobs, ...unnamed ? { unnamed } : {}, children: null })))
      const words = noticeText(host)
      act(() => root.unmount())
      return words
    }
    expect(text(0)).toBe('T. Q.')
    expect(text(0, 'one job you cannot see')).toBe('T. Q: one job you cannot see.')
    expect(text(1, 'one job you cannot see')).toBe('T. Q: Job 1 (disabled) and one job you cannot see.')
    expect(text(noticeNames + 3)).toBe(`T. Q: Job 1 (disabled), ${Array.from({ length: noticeNames - 1 }, (_, index) => `Job ${index + 2}`).join(', ')}, and 3 more.`)
    expect(text(noticeNames + 3, 'one job you cannot see')).toMatch(/Job 8, 3 more, and one job you cannot see\.$/)
  })

  it('words the Schedules banner for unseen and unread jobs, joins one name with "and", and opens a named job', async () => {
    const own = { id: '0000000a-0000-4000-8000-000000000000', name: 'Mine', enabled: true, owner: 'sa', version: 2 }
    const below: AgentSchedulesModel = { ...model, schedules: [{ ...record(1, 'Nightly 02:00', 'sa'), jobCount: 2 }], jobs: [own] }
    const opened: string[] = []
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    let jobsRead: () => Promise<unknown> = async () => ({ ok: false, code: 'SQL_ERROR', error: 'Refused.' })
    fixture.api.describeObject.mockImplementation(async params => (params.schedule !== undefined ? jobsRead() : { ok: true, value: { agentSchedules: below, elapsedMs: 1 } }) as never)
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    const id = fixture.schedules.open('c1')
    const openJob = vi.spyOn(fixture.schedules, 'openJob').mockImplementation((_id, name) => { opened.push(name) })
    cleanups.push(() => openJob.mockRestore())
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()
    const text = () => noticeText(host.querySelector('[role="group"][aria-label="Shared schedule"]'))
    // The read failed: both jobs are counted as ones Varia could not list.
    await act(async () => { fixture.schedules.select(id, '1') })
    await settle()
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, activeStartTime: 33000 }) })
    expect(text()).toBe('Shared by 2 jobs. Saving changes when all of them run: 2 jobs Varia could not list.')
    // Read again lists Mine: one name, " and ", and the other as one the login cannot see; a rename alone says so.
    jobsRead = async () => ({ ok: true, value: { agentSchedules: { ...below, schedules: [], scheduleJobs: [own] }, elapsedMs: 1 } })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Read again')!.click() })
    await settle()
    expect(text()).toBe('Shared by 2 jobs. Saving changes when all of them run: Mine and one job you cannot see.')
    await act(async () => { fixture.schedules.update(id, { ...fixture.schedules.draft(id)!.fields, activeStartTime: 23000, name: 'Nightly 03:00' }) })
    expect(text()).toBe('Shared by 2 jobs. Renaming it renames it for all of them: Mine and one job you cannot see.')
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Shared schedule"] button')].find(button => button.textContent === 'Mine')!.click() })
    expect(opened).toEqual(['Mine'])
  })

  it('preserves forced-colors Highlight/HighlightText and forced-colors: none selection vs disabled tokens on .agent-schedules-grid rows', () => {
    const table = document.createElement('table')
    table.className = 'agent-table borderless agent-schedules-grid'
    const tbody = document.createElement('tbody')
    const unselected = document.createElement('tr')
    const unselectedDisabled = document.createElement('tr')
    unselectedDisabled.setAttribute('data-disabled', 'true')
    const selected = document.createElement('tr')
    selected.setAttribute('aria-selected', 'true')
    const selectedDisabled = document.createElement('tr')
    selectedDisabled.setAttribute('aria-selected', 'true')
    selectedDisabled.setAttribute('data-disabled', 'true')
    tbody.append(unselected, unselectedDisabled, selected, selectedDisabled)
    table.append(tbody)
    document.body.append(table)
    cleanups.push(() => table.remove())

    const rules = stylesheetRules()
    const colorProperty: Record<string, string> = { background: 'background-color' }
    const resolveRowStyles = (tr: HTMLTableRowElement, { hover = false, forcedColors = false } = {}) => {
      const winners = new Map<string, { value: string; rank: [number, number, number]; order: number }>()
      rules.forEach((rule, order) => {
        if (rule.at.length) {
          const media = rule.at.join(' ')
          if (forcedColors ? media !== '@media (forced-colors: active)' : media !== '@media (forced-colors: none)') return
        }
        for (const part of selectorParts(rule.selector)) {
          if (part.includes('::')) continue
          const hasHover = /:hover\b/.test(part)
          if (hasHover && !hover) continue
          const candidate = hasHover ? part.replace(/:hover\b/g, '') : part
          let matched = false
          try { matched = tr.matches(candidate) } catch { matched = false }
          if (!matched) continue
          const rank = specificity(part)
          for (const { property, value } of rule.declarations) {
            const name = colorProperty[property] ?? property, current = winners.get(name)
            if (!current || compare(rank, current.rank) > 0 || (compare(rank, current.rank) === 0 && order >= current.order)) winners.set(name, { value, rank, order })
          }
        }
      })
      return new Map([...winners].map(([name, { value }]) => [name, value]))
    }

    // forced-colors: active — selected+hovered, selected+disabled, and selected+disabled+hovered keep Highlight/HighlightText; unselected+hovered stays transparent
    const fcSelectedHover = resolveRowStyles(selected, { hover: true, forcedColors: true })
    expect(fcSelectedHover.get('background-color')).toBe('Highlight')
    expect(fcSelectedHover.get('color')).toBe('HighlightText')

    const fcSelectedDisabled = resolveRowStyles(selectedDisabled, { forcedColors: true })
    expect(fcSelectedDisabled.get('background-color')).toBe('Highlight')
    expect(fcSelectedDisabled.get('color')).toBe('HighlightText')

    const fcSelectedDisabledHover = resolveRowStyles(selectedDisabled, { hover: true, forcedColors: true })
    expect(fcSelectedDisabledHover.get('background-color')).toBe('Highlight')
    expect(fcSelectedDisabledHover.get('color')).toBe('HighlightText')

    const fcUnselectedHover = resolveRowStyles(unselected, { hover: true, forcedColors: true })
    expect(fcUnselectedHover.get('background-color')).toBe('transparent')

    // forced-colors: none — selected+disabled keeps inactiveSelectionForeground; unselected+disabled gets descriptionForeground
    const normalSelectedDisabled = resolveRowStyles(selectedDisabled, { forcedColors: false })
    expect(normalSelectedDisabled.get('background-color')).toBe('var(--varia-list-inactiveSelectionBackground)')
    expect(normalSelectedDisabled.get('color')).toBe('var(--varia-list-inactiveSelectionForeground)')

    const normalUnselectedDisabled = resolveRowStyles(unselectedDisabled, { forcedColors: false })
    expect(normalUnselectedDisabled.get('color')).toBe('var(--varia-descriptionForeground)')
  })

  it('docks Delete inline confirmation at the bottom of the detail pane, focuses Cancel, restores focus on Cancel/Escape, and styles confirming Delete with danger tokens', async () => {
    const places: (() => void)[] = [], drawn = () => { act(() => { places.splice(0).forEach(place => place()) }) }
    let currentModel: AgentSchedulesModel = {
      ...model, sysadmin: true, links: [],
      schedules: [{ ...record(1, 'Quarter end', 'sa'), enabled: true, jobCount: 1 }, { ...record(2, 'Nightly', 'sa'), enabled: true, jobCount: 0 }]
    }
    const fixture = workbenchFixture({ placeFocus: place => { places.push(place) } })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentSchedules: currentModel, elapsedMs: 1 } as ActionDescribeResult }))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    fixture.api.executeObjectAction.mockImplementation(async params => {
      if (params.action === 'agentSchedule' && params.agentSchedule.op === 'delete') {
        const goneId = params.agentSchedule.schedule?.id
        currentModel = { ...currentModel, schedules: currentModel.schedules.filter(item => item.id !== goneId) }
      }
      return { ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }
    })
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await settle()

    // Select Quarter end and click Delete in the toolbar.
    const rowButton = [...host.querySelectorAll<HTMLButtonElement>('.agent-schedules-row')].find(btn => btn.textContent?.includes('Quarter end'))!
    await act(async () => { rowButton.click() })
    await settle()
    const toolbarDelete = [...host.querySelectorAll<HTMLButtonElement>('.agent-schedules-tools button')].find(btn => btn.textContent?.includes('Delete'))!
    expect(toolbarDelete.disabled).toBe(false)

    const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    cleanups.push(() => scrollSpy.mockRestore())
    // The notice of an earlier save or delete is still up in the corner where the question opens.
    const toasts = document.body.appendChild(document.createElement('section'))
    const toastUp = () => parseFloat(toasts.style.getPropertyValue('--toast-up')) || 0
    for (const [name, at] of Object.entries<() => number>({ offsetLeft: () => 1048, offsetTop: () => 820 - toastUp(), offsetWidth: () => 380, offsetHeight: () => 44 })) Object.defineProperty(toasts, name, { get: at })
    const boxSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return this.classList.contains('agent-schedules-confirm') ? new DOMRect(968, 805, 472, 71) : new DOMRect() })
    const clear = keepToastsClear(toasts)
    cleanups.push(() => { clear(); boxSpy.mockRestore(); toasts.remove() })

    await act(async () => { toolbarDelete.click() })
    expect(toolbarDelete.disabled).toBe(true)
    expect(toastUp(), 'the notice rises above the question').toBe(864 - 797)

    const detail = host.querySelector<HTMLElement>('.agent-schedules-detail')!
    const detailBody = detail.querySelector<HTMLElement>('.agent-schedules-detail-body')!
    const confirm = detail.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Delete schedule"]')!
    expect(confirm).not.toBeNull()
    // Docked outside the scrolling detail body, directly after it in the detail pane.
    expect(confirm.parentElement).toBe(detail)
    expect(detailBody.contains(confirm)).toBe(false)
    expect(confirm.previousElementSibling).toBe(detailBody)
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })

    // Accessible description names the schedule and in-use warning.
    const describedBy = confirm.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    const desc = host.querySelector(`#${CSS.escape(describedBy!)}`)
    expect(desc?.textContent).toContain(schedulesText.deleteConfirm('Quarter end'))
    expect(desc?.textContent).toContain(schedulesText.inUse(1))

    // Cancel takes focus by default, and Delete carries the danger class.
    const confirmDeleteBtn = [...confirm.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Delete')!
    const confirmCancelBtn = [...confirm.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!
    expect(document.activeElement).toBe(confirmCancelBtn)
    expect(confirmDeleteBtn.classList.contains('danger')).toBe(true)
    expect(confirmDeleteBtn.disabled).toBe(false)

    // CSS cascade gives .agent-schedules-confirm docked footer styles and its Delete button danger color/weight (resting and hover).
    const rules = stylesheetRules()
    const resolveElement = (el: HTMLElement, { hover = false } = {}) => {
      const winners = new Map<string, { value: string; rank: [number, number, number]; order: number }>()
      rules.forEach((rule, order) => {
        if (rule.at.length) return
        for (const part of selectorParts(rule.selector)) {
          if (part.includes('::')) continue
          const hasHover = /:hover\b/.test(part)
          if (hasHover && !hover) continue
          const candidate = hasHover ? part.replace(/:hover\b/g, '') : part
          let matched = false
          try { matched = el.matches(candidate) } catch { matched = false }
          if (!matched) continue
          const rank = specificity(part)
          for (const { property, value } of rule.declarations) {
            const current = winners.get(property)
            if (!current || compare(rank, current.rank) > 0 || (compare(rank, current.rank) === 0 && order >= current.order)) winners.set(property, { value, rank, order })
          }
        }
      })
      return new Map([...winners].map(([name, { value }]) => [name, value]))
    }
    const confirmStyles = resolveElement(confirm)
    expect(confirmStyles.get('flex')).toBe('none')
    // In a narrow document the toolbar wraps: focus returning to a Delete cut off at the side would scroll the page sideways.
    expect(resolveElement(toolbarDelete.closest<HTMLElement>('[role="toolbar"]')!).get('flex-wrap')).toBe('wrap')
    expect(confirmStyles.get('border-top')).toBe('1px solid var(--varia-panel-border)')
    expect(confirmStyles.get('background')).toBe('var(--varia-editor-background)')
    const dangerRest = resolveElement(confirmDeleteBtn)
    expect(dangerRest.get('color')).toBe('var(--varia-errorForeground)')
    expect(dangerRest.get('border-color')).toBe('currentColor')
    expect(dangerRest.get('font-weight')).toBe('600')
    const dangerHover = resolveElement(confirmDeleteBtn, { hover: true })
    expect(dangerHover.get('color')).toBe('var(--varia-errorForeground)')
    expect(dangerHover.get('font-weight')).toBe('600')
    expect(rules.filter(rule => rule.selector === '.agent-schedules-split[data-stacked="true"] .agent-schedules-confirm').flatMap(rule => rule.declarations))
      .toEqual(expect.arrayContaining([{ property: 'position', value: 'sticky' }, { property: 'bottom', value: '0' }]))

    // Clicking Cancel closes the prompt and returns focus to the toolbar Delete button.
    await act(async () => { confirmCancelBtn.click() })
    expect(detail.querySelector('[role="alertdialog"]')).toBeNull()
    expect(toastUp(), 'and comes back down with it').toBe(0)
    expect(toolbarDelete.disabled).toBe(false)
    expect(document.activeElement).toBe(toolbarDelete)

    // Reopening focuses Cancel; modified Escape is ignored while plain Escape closes the prompt and returns focus to toolbar Delete.
    await act(async () => { toolbarDelete.click() })
    const confirmAgain = detail.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Delete schedule"]')!
    const deleteAgain = [...confirmAgain.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Delete')!
    const cancelAgain = [...confirmAgain.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Cancel')!
    expect(document.activeElement).toBe(cancelAgain)
    await act(async () => { deleteAgain.focus() })
    expect(document.activeElement).toBe(deleteAgain)
    const ctrlEsc = new KeyboardEvent('keydown', { key: 'Escape', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => { deleteAgain.dispatchEvent(ctrlEsc) })
    expect(ctrlEsc.defaultPrevented).toBe(false)
    expect(detail.querySelector('[role="alertdialog"]')).not.toBeNull()
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => { deleteAgain.dispatchEvent(esc) })
    expect(esc.defaultPrevented).toBe(true)
    expect(detail.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.activeElement).toBe(toolbarDelete)

    // Calling askDelete while already open (e.g. from the Command Palette), a queued default focusSchedules(id) frame,
    // or tab reactivation (schedules.focus(id)) all focus Cancel rather than stealing focus to the filter box.
    await act(async () => { toolbarDelete.click() })
    const nameInput = detail.querySelector<HTMLInputElement>('[data-schedule-name]')!
    await act(async () => { nameInput.focus() })
    expect(document.activeElement).toBe(nameInput)
    await act(async () => { fixture.schedules.askDelete(id) })
    drawn()
    const cancelNow = detail.querySelector<HTMLButtonElement>('[data-schedule-delete-cancel]')!
    expect(document.activeElement).toBe(cancelNow)
    await act(async () => { focusSchedules(id) })
    expect(document.activeElement).toBe(cancelNow)
    await act(async () => { fixture.schedules.focus(id) })
    drawn()
    expect(document.activeElement).toBe(cancelNow)

    // An IN_USE refusal closes the prompt, keeps the schedule selected, and restores focus to its selected row (never body).
    fixture.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1, error: { code: 'IN_USE', message: 'In use.', retryable: false } } })
    const refuseDelete = [...detail.querySelectorAll<HTMLButtonElement>('.agent-schedules-confirm button')].find(btn => btn.textContent === 'Delete')!
    await act(async () => { refuseDelete.click() })
    await settle()
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('.agent-schedules-row[aria-current]'))

    // While a modal dialog holds focus, opening confirmDelete does not steal focus from the modal.
    const modal = document.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    const modalButton = document.createElement('button')
    modal.append(modalButton)
    document.body.append(modal)
    cleanups.push(() => modal.remove())
    modalButton.focus()
    await act(async () => { fixture.schedules.askDelete(id) })
    expect(detail.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(document.activeElement).toBe(modalButton)
    modal.remove()
    await act(async () => { fixture.schedules.cancelDelete(id) })

    // Confirming Delete removes the schedule and leaves focus inside the document, never dropped to body.
    await act(async () => { toolbarDelete.click() })
    const confirmingDelete = [...detail.querySelectorAll<HTMLButtonElement>('.agent-schedules-confirm button')].find(btn => btn.textContent === 'Delete')!
    await act(async () => { confirmingDelete.click() })
    await settle()
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.activeElement).toBe(host.querySelector('input[type="search"]'))

    // Losing the connection while the delete prompt is open dismisses it, disables toolbar Delete, and keeps focus on the selected row.
    const nightlyRow = [...host.querySelectorAll<HTMLButtonElement>('.agent-schedules-row')].find(btn => btn.textContent?.includes('Nightly'))!
    await act(async () => { nightlyRow.click() })
    await settle()
    await act(async () => { toolbarDelete.click() })
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(document.activeElement).toBe(host.querySelector('[data-schedule-delete-cancel]'))
    await act(async () => { fixture.connections.markLostBefore(2) })
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(toolbarDelete.disabled).toBe(true)
    expect(document.activeElement).toBe(host.querySelector('.agent-schedules-row[aria-current]'))
  })

  it('offers Retry beside Copy details on an initial Schedules read failure and reloads on click (UI-317)', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.agentProfile.mockResolvedValue({ ok: true, value: { elapsedMs: 1, profile } } as never)
    fixture.api.describeObject
      .mockResolvedValueOnce({ ok: false, code: 'TIMEOUT', error: 'The schedules read timed out.' } as never)
      .mockResolvedValueOnce({ ok: true, value: { agentSchedules: model, elapsedMs: 1 } as ActionDescribeResult })
    const id = fixture.schedules.open('c1')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const settle = async () => { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }) }
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(SchedulesDocument, { documentId: id }) })) })
    await settle()

    const inline = host.querySelector('.inline-error')!
    expect(inline).not.toBeNull()
    expect(inline.textContent).toContain('The schedules read timed out.')
    const buttons = [...inline.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(btn => btn.textContent)).toEqual(['Retry', 'Copy details'])
    await act(async () => { buttons[0]!.click() })
    await settle()
    expect(host.querySelector('.inline-error')).toBeNull()
    expect(host.querySelectorAll('table.agent-table tbody tr')).toHaveLength(1)
  })
})
