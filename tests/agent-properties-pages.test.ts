// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { agentPropertiesText, initialAgentPropertiesDraft, type AgentPropertiesModel } from '../src/shared/actions/agent-properties'
import { jobNameEnds } from '../src/shared/agent/job-name'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'
import { AgentGeneralPage, AgentHistoryPage } from '../src/renderer/src/dialogs/pages/AgentPropertiesPages'

const model = (changes: Partial<AgentPropertiesModel> = {}): AgentPropertiesModel => ({
  settings: { sqlserverRestart: true, monitorAutostart: true, historyMaxRows: 1000, historyMaxRowsPerJob: 100 },
  serverNow: '2026-03-31T10:00:00', serverOffsetMinutes: 0, history: { total: 10, recent: 0, jobs: [], jobsTruncated: false, ages: [] }, ...changes
})
function draw(page: typeof AgentGeneralPage, described: AgentPropertiesModel): HTMLElement {
  const open = { id: 1, dialog: 'agentProperties', phase: 'ready', target: { kind: 'agent' }, server: 'box', connectionId: 'a', model: described, draft: initialAgentPropertiesDraft(described) } as unknown as OpenObjectDialog
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: { dialogs: {} } as unknown as Workbench, children: createElement(page, { open, editable: true }) }))
  return host
}

function controls(section: Element | null) {
  expect(section).not.toBeNull()
  return [...section!.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')]
}

describe('SQL Server Agent Properties pages', () => {
  it('on Linux show the settings read-only with the reason and keep Delete old history usable', () => {
    const linux = model({ settingsNote: agentPropertiesText.linux })
    const general = draw(AgentGeneralPage, linux), history = draw(AgentHistoryPage, linux)
    expect(general.textContent).toContain(agentPropertiesText.linux)
    const generalService = general.querySelector('[role="group"][aria-labelledby="agent-props-service-heading"]')
    expect(controls(generalService).length).toBeGreaterThan(0)
    expect(controls(generalService).every(control => control.disabled)).toBe(true)
    expect(history.textContent).toContain(agentPropertiesText.linux)
    const historyLog = history.querySelector('[role="group"][aria-labelledby="agent-props-history-heading"]')
    const purgeSection = history.querySelector('[role="group"][aria-labelledby="agent-purge-caption"]')
    expect(controls(historyLog).length).toBeGreaterThan(0)
    expect(controls(historyLog).every(control => control.disabled)).toBe(true)
    expect(controls(purgeSection).length).toBeGreaterThan(0)
    expect(controls(purgeSection).every(control => !control.disabled)).toBe(true)
  })
  it('keeps the settings editable where they can change and disables all controls when readOnly', () => {
    const history = draw(AgentHistoryPage, model())
    expect(history.textContent).not.toContain(agentPropertiesText.linux)
    const historyLog = history.querySelector('[role="group"][aria-labelledby="agent-props-history-heading"]')
    expect(controls(historyLog).every(control => !control.disabled)).toBe(true)

    const readOnlyOpen = { id: 1, dialog: 'agentProperties', phase: 'ready', target: { kind: 'agent' }, server: 'box', connectionId: 'a', model: model({ readOnly: agentPropertiesText.notSysadmin }), draft: initialAgentPropertiesDraft(model()) } as unknown as OpenObjectDialog
    const host = document.createElement('div')
    host.innerHTML = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: { dialogs: {} } as unknown as Workbench, children: createElement(AgentHistoryPage, { open: readOnlyOpen, editable: false }) }))
    const readOnlyHistory = host.querySelector('[role="group"][aria-labelledby="agent-props-history-heading"]')
    const readOnlyPurge = host.querySelector('[role="group"][aria-labelledby="agent-purge-caption"]')
    expect(controls(readOnlyHistory).every(control => control.disabled)).toBe(true)
    expect(controls(readOnlyPurge).every(control => control.disabled)).toBe(true)
  })
  it('keeps the Kept after OK column, puts the server-tighter warning below Delete history, and uses UI font for headers', () => {
    const described = model({
      history: { total: 980, recent: 1200, jobs: [{ name: 'Nightly', rows: 100, recent: 50 }], jobsTruncated: false, ages: [] }
    })
    const host = draw(AgentHistoryPage, described)
    const headers = [...host.querySelectorAll('.agent-retention-table thead th')].map(th => th.textContent)
    expect(headers).toEqual(['Job', 'Rows written', 'Kept now', 'Kept after OK'])
    expect(host.querySelectorAll('.agent-retention-table tbody td')[3]?.textContent).toBe('—')
    const purge = host.querySelector('.agent-purge')!
    const warning = host.querySelector('.object-dialog-warnings')!
    expect(purge).not.toBeNull()
    expect(warning).not.toBeNull()
    expect(purge.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Names that differ only at their end stay apart where they are cut.
    const named = draw(AgentHistoryPage, model({ history: { total: 9, recent: 9, jobs: ['DatabaseBackup - USER_DATABASES - FULL', 'Backup, all user databases on the primary - DIFF', 'PRODSQL01\\SALES-Warehouse-Orders-REPL01-12'].map(name => ({ name, rows: 1, recent: 1 })), jobsTruncated: false, ages: [] } }))
    expect([...named.querySelectorAll('.agent-retention-table td:first-child')].map(cell => [cell.getAttribute('title'), cell.querySelector('.middle-ellipsis > :last-child')?.textContent]))
      .toEqual([['DatabaseBackup - USER_DATABASES - FULL', 'S - FULL'], ['Backup, all user databases on the primary - DIFF', 'y - DIFF'], ['PRODSQL01\\SALES-Warehouse-Orders-REPL01-12', 'EPL01-12']])
    // A cut falls between letters as they are read, and a name with right-to-left letters is not taken apart, as its parts would change places.
    for (const letter of ['e\u0301', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u{1F1EB}\u{1F1F7}']) {
      expect(jobNameEnds(`Backup of ab${letter}1234567`)).toEqual({ start: 'Backup of ab', end: `${letter}1234567` })
      expect(jobNameEnds(`Backup of ab${letter}12345678`)).toEqual({ start: `Backup of ab${letter}`, end: '12345678' })
    }
    for (const name of ['\u05D2\u05D9\u05D1\u05D5\u05D9 \u05DC\u05D9\u05DC\u05D9 \u05DE\u05DC\u05D0', 'Purge \u0627\u0644\u0633\u062C\u0644 of every year 2026']) expect(jobNameEnds(name)).toEqual({ start: name, end: '' })
    // Switching the size limit off keeps the exact same 4 columns and removes the warning below Delete history.
    const unCappedDraft = { ...initialAgentPropertiesDraft(described), limit: false }
    const open = { id: 1, dialog: 'agentProperties', phase: 'ready', target: { kind: 'agent' }, server: 'box', connectionId: 'a', model: described, draft: unCappedDraft } as unknown as OpenObjectDialog
    const afterHost = document.createElement('div')
    afterHost.innerHTML = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: { dialogs: {} } as unknown as Workbench, children: createElement(AgentHistoryPage, { open, editable: true }) }))
    expect([...afterHost.querySelectorAll('.agent-retention-table thead th')].map(th => th.textContent)).toEqual(headers)
    expect(afterHost.querySelectorAll('.agent-retention-table tbody td')[3]?.textContent).not.toBe('—')
    expect(afterHost.querySelector('.object-dialog-warnings')).toBeNull()
    // The columns are as wide whatever their cells say.
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.agent-retention-table { table-layout: fixed; }')
    expect(css).toMatch(/\.agent-retention-table td:first-child \{[^}]*unicode-bidi: plaintext;/)
    expect(css).toMatch(/\.agent-retention-table \.agent-retention-rate \{ width: calc\(/)
    expect(css).toMatch(/\.agent-retention-table \.agent-retention-kept \{ width: calc\(/)
    for (const page of [host, afterHost]) expect([...page.querySelectorAll('.agent-retention-table col')].map(col => col.className)).toEqual(['', 'agent-retention-rate', 'agent-retention-kept', 'agent-retention-kept'])
    expect(css).toContain('.agent-table .num { text-align: right; font-variant-numeric: tabular-nums; }')
    expect(css).toContain('.agent-table tbody .num { font-family: var(--varia-font-mono); }')
  })

  it('words its reasons as the backend sends them', () => {
    const backend = readFileSync('backend/Varia.Backend/Actions/AgentProperties.cs', 'utf8')
    for (const text of [agentPropertiesText.linux, agentPropertiesText.managedInstance, agentPropertiesText.notSysadmin, agentPropertiesText.historyHidden]) expect(backend).toContain(`"${text}"`)
  })
})
