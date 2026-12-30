// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { severalCell, severalRowDraft } from '../src/shared/agent/create-several'
import { liveProbes } from '../src/shared/live/catalog'
import CreateSeveral from '../src/renderer/src/agent/CreateSeveral'
import Toasts from '../src/renderer/src/kit/Toasts'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { focusJobDocument } from '../src/renderer/src/agent/JobDocumentService'
import JobSteps, { stepTypeBadge } from '../src/renderer/src/agent/JobSteps'
import { flowCamera, setFlowCamera } from '../src/renderer/src/agent/step-models'
import type { LiveTable } from '../src/renderer/src/live/LiveService'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { compare, selectorAlternatives, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import type { FakeLiveHandle } from './fixtures/live-handle'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const fakeMonaco = () => ({
  Uri: { parse: (value: string) => ({ toString: () => value }) },
  editor: {
    createModel: vi.fn((text: string, language: string) => {
      let currentText = text
      let disposed = false
      return {
        isDisposed: () => disposed,
        getLanguageId: () => language,
        getValue: () => currentText,
        setValue: (next: string) => { currentText = next },
        onDidChangeContent: () => ({ dispose: () => {} }),
        updateOptions: vi.fn(),
        dispose: vi.fn(() => { disposed = true })
      }
    }),
    setModelLanguage: vi.fn(),
    create: vi.fn(() => {
      let currentModel: unknown = null
      const domNode = document.createElement('div')
      return {
        getId: () => 'fake-editor-1',
        getDomNode: () => domNode,
        getContainerDomNode: () => domNode,
        onDidChangeModel: () => ({ dispose: () => {} }),
        getModel: () => currentModel,
        setModel: (model: unknown) => { currentModel = model },
        updateOptions: vi.fn(),
        createContextKey: vi.fn(),
        getContribution: () => undefined,
        onMouseUp: () => ({ dispose: () => {} }),
        onMouseMove: () => ({ dispose: () => {} }),
        onMouseLeave: () => ({ dispose: () => {} }),
        dispose: vi.fn()
      }
    })
  }
})

describe('JobSteps balanced 3-column step cards (CSS + DOM contract)', () => {
  const rules = stylesheetRules()
  const valueOf = (selector: string, property: string) =>
    rules.filter(rule => !rule.at.length && rule.selector.replace(/\s+/g, ' ').trim() === selector)
      .flatMap(rule => rule.declarations)
      .find(decl => decl.property === property)?.value

  it('defines a 44px fixed type badge + equal 1fr success/failure grid with instant selection transition', () => {
    expect(valueOf('.agent-job-steps-fill .agent-step-flow', 'display')).toBe('grid')
    expect(valueOf('.agent-job-steps-fill .agent-step-flow', 'grid-template-columns')).toBe('44px minmax(0, 1fr) minmax(0, 1fr)')
    expect(valueOf('.agent-job-steps-fill .agent-step-type', 'width')).toBe('44px')
    expect(valueOf('.agent-job-steps-fill .agent-step-type', 'overflow')).toBe('hidden')
    expect(valueOf('.agent-job-steps-fill .agent-step-type', 'text-overflow')).toBe('ellipsis')
    expect(valueOf('.agent-job-steps-fill .agent-step-type', 'white-space')).toBe('nowrap')
    expect(valueOf('.agent-job-steps-fill .agent-step-type', 'font-family')).toBe('var(--varia-font-mono)')
    expect(valueOf('.agent-job-steps-fill .agent-step-item[aria-selected="true"]', 'transition')).toBe('none')
    expect(valueOf('.agent-job-steps-fill .agent-step-ok, .agent-job-steps-fill .agent-step-bad', 'white-space')).toBe('nowrap')
  })

  it('sets On Success and On Failure side by side only where both lists show their choices, and a message icon on its first line', () => {
    const targets = '.agent-job-steps-fill .varia-split-main .agent-step-foot-targets'
    const wide = rules.filter(rule => rule.at.join(' ') === '@container step-edit (min-width: 640px)')
    expect(valueOf('.agent-step-foot-targets', 'flex-direction')).toBe('column')
    // List's editor and Flow's docked one share the footer: its spacing, and each label's icon beside its words.
    expect([valueOf('.agent-step-foot', 'display'), valueOf('.agent-step-foot', 'gap'), valueOf('.agent-step-foot-targets > .agent-step-row', 'align-items')]).toEqual(['flex', 'var(--varia-space-2)', 'center'])
    expect(['display', 'align-items', 'gap'].map(property => valueOf('.agent-step-foot-ok, .agent-step-foot-bad', property))).toEqual(['inline-flex', 'center', 'var(--varia-space-1)'])
    expect(valueOf(targets, 'grid-template-columns')).toBeUndefined()
    expect(wide.find(rule => rule.selector === targets)?.declarations).toContainEqual({ property: 'grid-template-columns', value: 'repeat(2, minmax(0, 1fr))' })
    expect(wide.find(rule => rule.selector === `${targets} .agent-step-row`)?.declarations).toContainEqual({ property: 'grid-template-columns', value: 'max-content minmax(26ch, 1fr)' })
    expect(rules.find(rule => rule.selector.includes('.agent-step-edit .field-note:has(> .codicon)'))?.declarations).toContainEqual({ property: 'align-items', value: 'flex-start' })
  })

  it('keeps Flow outcomes level with the first line even when the Loop tag wraps', () => {
    const icon = '.agent-flow-facts dd > span:has(> [data-icon])'
    expect(valueOf('.agent-flow-facts', 'line-height')).toBe('var(--varia-line-sm)')
    expect(valueOf(icon, 'height')).toBe('1lh')
    expect(valueOf(icon, 'vertical-align')).toBe('top')
    expect(valueOf('.agent-job-steps-fill .agent-step-ok, .agent-job-steps-fill .agent-step-bad', 'align-items')).toBe('center')
  })

  it('gives each row of Type choices the same height, leaving room between wrapped rows', () => {
    const group = '.agent-job-steps-fill .varia-split-main .agent-step-type-pick > .segmented'
    // A long option under More must wrap the menu below the group before it squeezes out the choices.
    expect(valueOf(group, 'flex-basis')).toBe('max-content')
    expect(valueOf('.agent-job-steps-fill .varia-split-main .agent-step-type-pick > select.property-input', 'max-width')).toBe('100%')
    expect(valueOf(group, 'row-gap')).toBe('var(--varia-space-0)')
    expect(valueOf(group + ' > .segmented-option', 'min-height')).toBe('calc(var(--varia-control) - 4px)')
    for (const [width, basis] of [[440, 'calc(50% - 1px)'], [300, '100%']] as const) {
      const rule = rules.find(r => r.selector === group + ' > .segmented-option' && r.at.includes(`@container step-edit (max-width: ${width}px)`))
      expect(rule?.declarations).toContainEqual({ property: 'flex-basis', value: basis })
    }
  })

  it('never lets the command be shorter than its header, editor and note, which the footer would then cover', () => {
    const command = '.agent-job-steps-fill .varia-split-main .agent-step-command'
    expect([valueOf(command, 'flex'), valueOf(command, 'min-height')]).toEqual(['1 0 185px', 'max-content'])
  })

  it('keeps the runs and the chosen run readable on a short History page, which then scrolls', () => {
    expect(valueOf('.agent-job-history-fill', 'overflow')).toBe('hidden auto')
    expect(valueOf('.agent-job-history-fill .agent-job-history-split', 'min-height')).toBe('320px')
  })

  it('prevents SSIS nested scrollers, stacks narrow SSIS/schedule fields, removes Create several columns cap, and keeps forced-colors selection visible', () => {
    const atValueOf = (atMatch: string, selector: string, property: string) =>
      rules.filter(rule => rule.at.some(at => at.includes(atMatch)) && rule.selector.replace(/\s+/g, ' ').trim() === selector)
        .flatMap(rule => rule.declarations)
        .find(decl => decl.property === property)?.value

    expect(valueOf('.agent-job-steps-fill .varia-split-main .agent-step-ssis', 'flex')).toBe('none')
    expect(valueOf('.agent-job-steps-fill .varia-split-main .agent-step-ssis', 'overflow')).toBe('visible')
    expect(valueOf('.agent-job-steps-fill .varia-split-main .agent-step-ssis', 'overflow-y')).toBeUndefined()
    // The SSIS package list is an overlay under its field, not a scroller in the step's flow.
    expect(valueOf('.agent-ssis-pop', 'position')).toBe('absolute')
    expect(atValueOf('job-schedules-main (max-width: 440px)', '.agent-job-schedules-main .property-field-note, .agent-job-schedules-main .property-field-error', 'grid-column')).toBe('1')
    // The columns panel is a popover that scrolls whole: its list never scrolls inside it.
    expect(valueOf('.agent-several-columns', 'max-height')).toBeUndefined()
    expect(valueOf('.agent-several-columns', 'overflow')).toBeUndefined()

    const forcedRules = rules.filter(rule => rule.at.some(at => at.includes('forced-colors: active')))
    for (const target of [
      '.agent-job-steps-fill .agent-step-item[aria-selected="true"]',
      '.agent-job-schedules-fill .agent-schedule-item[aria-current]',
      '.agent-job-history-fill .agent-job-history-runs button[aria-pressed="true"]'
    ]) {
      const decls = forcedRules.filter(rule => rule.selector.split(',').map(part => part.replace(/\s+/g, ' ').trim()).includes(target)).flatMap(rule => rule.declarations)
      expect(decls.find(d => d.property === 'background')?.value, target).toBe('Highlight')
      expect(decls.find(d => d.property === 'color')?.value, target).toBe('HighlightText')
      expect(decls.find(d => d.property === 'forced-color-adjust')?.value, target).toBe('none')
    }
  })

  it('maps subsystem badges case-insensitively while keeping full subsystem labels in titles', () => {
    expect(stepTypeBadge('TSQL')).toBe('TSQL')
    expect(stepTypeBadge(' tsql ')).toBe('TSQL')
    expect(stepTypeBadge('SSIS')).toBe('SSIS')
    expect(stepTypeBadge('PowerShell')).toBe('PS')
    expect(stepTypeBadge('powershell')).toBe('PS')
    expect(stepTypeBadge('CmdExec')).toBe('Cmd')
    expect(stepTypeBadge('cmdexec')).toBe('Cmd')
    expect(stepTypeBadge('ANALYSISCOMMAND')).toBe('SSAS')
    expect(stepTypeBadge('analysisquery')).toBe('SSAS')
    expect(stepTypeBadge('Distribution')).toBe('Repl')
    expect(stepTypeBadge('logreader')).toBe('Repl')
    expect(stepTypeBadge('ActiveScripting')).toBe('ActiveScripting')
  })

  it('renders identical 3-column flow children across TSQL, SSIS, and PowerShell step cards', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Mixed steps', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [
        { id: 1, name: 'Check integrity', subsystem: 'TSQL', command: 'SELECT 1;', flags: 0, cmdexecSuccessCode: 0, onSuccessAction: 3, onSuccessStepId: 0, onFailAction: 2, onFailStepId: 0, server: '', databaseName: 'master', databaseUserName: '', retryAttempts: 0, retryInterval: 0, osRunPriority: 0, outputFileName: '', proxyId: 0 },
        { id: 2, name: 'Load warehouse', subsystem: 'SSIS', command: '', flags: 0, cmdexecSuccessCode: 0, onSuccessAction: 4, onSuccessStepId: 3, onFailAction: 2, onFailStepId: 0, server: '', databaseName: '', databaseUserName: '', retryAttempts: 0, retryInterval: 0, osRunPriority: 0, outputFileName: '', proxyId: 0 },
        { id: 3, name: 'Cleanup archive', subsystem: 'PowerShell', command: 'Write-Output 1', flags: 32, cmdexecSuccessCode: 0, onSuccessAction: 1, onSuccessStepId: 0, onFailAction: 4, onFailStepId: 1, server: '', databaseName: '', databaseUserName: '', retryAttempts: 0, retryInterval: 0, osRunPriority: 0, outputFileName: '', proxyId: 0 }
      ],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL', 'SSIS', 'PowerShell', 'CmdExec', 'ANALYSISCOMMAND']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Mixed steps')
    await settled()
    const state = fixture.jobDocuments.get(id)!

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const wb = {
      ...fixture,
      theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} },
      monaco: fakeMonaco(),
      platform: 'win32'
    } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(JobSteps, { state, model: state.model!, draft: state.draft!, editable: true, service: fixture.jobDocuments })
      }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    const more = host.querySelector('select[aria-label="More Step Types"]')!
    expect(more.textContent).toContain('SQL Server Analysis Services Command')
    expect(styleOf(more.parentElement!, 'flex-wrap')).toBe('wrap')
    expect(styleOf(more, 'max-width')).toBe('100%')

    const cards = Array.from(host.querySelectorAll<HTMLElement>('.agent-step-item'))
    expect(cards).toHaveLength(3)
    const summary = cards.map(card => {
      const flow = card.querySelector('.agent-step-flow')!
      const children = Array.from(flow.children)
      return {
        classes: children.map(el => el.className),
        badge: children[0]?.textContent,
        badgeTitle: children[0]?.getAttribute('title'),
        okIcon: children[1]?.querySelector('[data-icon]')?.getAttribute('data-icon'),
        badIcon: children[2]?.querySelector('[data-icon]')?.getAttribute('data-icon')
      }
    })
    expect(summary).toEqual([
      { classes: ['agent-step-type', 'agent-step-ok', 'agent-step-bad'], badge: 'TSQL', badgeTitle: 'Transact-SQL script (T-SQL)', okIcon: 'check', badIcon: 'close' },
      { classes: ['agent-step-type', 'agent-step-ok', 'agent-step-bad'], badge: 'SSIS', badgeTitle: 'SQL Server Integration Services Package', okIcon: 'check', badIcon: 'close' },
      { classes: ['agent-step-type', 'agent-step-ok', 'agent-step-bad'], badge: 'PS', badgeTitle: 'PowerShell', okIcon: 'check', badIcon: 'close' }
    ])
  })

  it('puts the focus on the package once Show as Fields takes the place of an SSIS step\'s text', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const model = {
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'], owners: ['sa'], operators: [], proxies: [], databases: ['master'], jobs: [], steps: [], schedules: [],
      mail: { checked: false, sysadmin: true }, subsystems: ['TSQL', 'SSIS']
    } as unknown as AgentJobDocumentModel
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: model, elapsedMs: 1 } as ActionDescribeResult }))
    const service = fixture.jobDocuments, id = service.newJob('c1')
    await settled()
    service.startBlank(id)
    service.setFrame(id, { ...service.get(id)!.frame, section: 'steps' })
    service.addStepOf(id, 'SSIS')
    const key = service.get(id)!.draft!.steps.steps[0]!.key
    service.updateStep(id, key, { command: '/FILE "C:\\Packages\\Load.dtsx"' })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const wb = { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    await act(async () => { service.updateStep(id, key, { command: '' }); await settled() })
    const fields = [...host.querySelectorAll('button')].find(button => button.textContent === 'Show as Fields')!
    await act(async () => { fields.focus(); fields.click(); await settled() })
    expect(document.activeElement).toBe(host.querySelector('.agent-step-ssis [role="combobox"]'))
  })

  it("reaches the package straight after a step with other text becomes an SSIS package, and Undo gives the text back", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const model = {
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'], owners: ['sa'], operators: [], proxies: [], databases: ['master'], jobs: [], steps: [], schedules: [],
      mail: { checked: false, sysadmin: true }, subsystems: ['TSQL', 'SSIS']
    } as unknown as AgentJobDocumentModel
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: model, elapsedMs: 1 } as ActionDescribeResult }))
    const service = fixture.jobDocuments, id = service.newJob('c1')
    await settled()
    service.startBlank(id)
    service.setFrame(id, { ...service.get(id)!.frame, section: 'steps' })
    service.addStepOf(id, 'TSQL')
    const step = () => service.get(id)!.draft!.steps.steps[0]!
    service.updateStep(id, step().key, { name: 'Update statistics', command: 'SELECT 3;' })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const wb = { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)
    const offer = () => fixture.notifications.getSnapshot().visible.find(item => item.message.includes("Cleared the command of step 1 'Update statistics'"))
    const picker = () => host.querySelector('.agent-step-ssis [role="combobox"]')
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-label="SSIS package"]')!.click(); await settled() })
    expect([step().command, picker(), button('Show as Fields')]).toEqual(['SELECT 3;', null, undefined])
    await act(async () => { button('Choose a Package…')!.focus(); button('Choose a Package…')!.click(); await settled() })
    expect(step().command).toBe('')
    expect(picker()).not.toBeNull()
    expect(document.activeElement).toBe(picker())
    await act(async () => { fixture.notifications.run(offer()!.id, offer()!.actions![0]!); await settled() })
    expect([step().command, picker(), offer()]).toEqual(['SELECT 3;', null, undefined])
    // The text is text again: emptying it to write another does not swap the editor for the fields.
    await act(async () => { service.updateStep(id, step().key, { command: '' }); await settled() })
    expect(picker()).toBeNull()
    expect(button('Show as Fields')).toBeDefined()
    // Undo is for the command it left empty: once the step has another, giving the old one back would lose it, whatever its type.
    for (const next of [{ command: '/ISSERVER "\\"\\SSISDB\\Sales\\Load.dtsx\\""' }, { subsystem: 'TSQL', command: 'SELECT 4;' }] as const) {
      await act(async () => { service.updateStep(id, step().key, { subsystem: 'SSIS', command: 'SELECT 3;' }); await settled() })
      await act(async () => { button('Choose a Package…')!.click(); await settled() })
      expect(offer()).toBeDefined()
      if ('subsystem' in next) {
        // A change of type alone leaves it empty, so the text is still there to have back.
        await act(async () => { service.updateStep(id, step().key, { subsystem: next.subsystem }); await settled() })
        expect([step().command, offer() !== undefined]).toEqual(['', true])
      }
      await act(async () => { service.updateStep(id, step().key, { command: next.command }); await settled() })
      expect([step().command, offer(), service.get(id)!.clearedText]).toEqual([next.command, undefined, undefined])
    }
    await act(async () => { service.updateStep(id, step().key, { subsystem: 'SSIS' }); await settled() })
    // A deleted step takes its offer along.
    await act(async () => { service.updateStep(id, step().key, { command: 'SELECT 3;' }); await settled() })
    await act(async () => { button('Choose a Package…')!.click(); await settled() })
    expect(offer()).toBeDefined()
    await act(async () => { service.deleteStepOf(id, step().key); await settled() })
    expect(offer()).toBeUndefined()
  })
})

/** The value styles.css gives a property of an element outside any at-rule: the matching rule that outranks the others, the later of equals. */
function styleOf(element: Element, property: string): string | undefined {
  return stylesheetRules().filter(rule => !rule.at.length).flatMap(rule => {
    const value = rule.declarations.find(declaration => declaration.property === property)?.value
    return value ? selectorAlternatives(rule.selector).filter(selector => { try { return element.matches(selector) } catch { return false } }).map(selector => ({ value, rank: specificity(selector) })) : []
  }).reduce<{ readonly value: string; readonly rank: readonly number[] } | undefined>((best, item) => !best || compare(item.rank, best.rank) >= 0 ? item : best, undefined)?.value
}

it('keeps the retry sentence on one line with short number boxes, and gives More options text boxes one width', () => {
  const host = document.createElement('div')
  host.innerHTML = `<div class="agent-job-steps-fill"><div class="varia-split-main"><div class="agent-step-edit"><div class="agent-step-grid">
    <div class="agent-step-row"><label>Retry Attempts</label><span class="agent-step-inline"><input type="number" class="property-input agent-step-short"><label>every</label><input type="number" class="property-input agent-step-short"><span>minutes</span></span></div>
    <div class="agent-step-row"><label>Output File</label><div><span class="agent-step-inline"><input type="text" class="property-input agent-step-path"><label><input type="checkbox">Append</label></span></div></div>
    <div class="agent-step-row"><label>Run as User</label><div><input type="text" class="property-input" id="user"></div></div>
  </div></div></div></div>`
  expect(Array.from(host.querySelectorAll('.agent-step-short'), element => styleOf(element, 'width'))).toEqual(['10ch', '10ch'])
  expect(styleOf(host.querySelector('.agent-step-path')!, 'width')).toBe('100%')
  expect(styleOf(host.querySelector('#user')!, 'width')).toBe('100%')
})

describe('JobDocument, JobStepsFlow, and CreateSeveral AP-2 regressions', () => {
  it('keeps Duration KPI on the unfiltered latest run when Failed filter is active, renders Disabled as neutral, and jumps to tabs from Vitals Problems', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const jobId = '11111111-1111-1111-1111-111111111111'
    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId, name: 'Nightly', enabled: false, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 2, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1, lastOutcome: 0, lastRun: '2026-11-22T02:00:00'
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      operators: [{ name: 'DBA', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      steps: [{ id: 1, name: '', subsystem: 'TSQL', command: 'SELECT 1;', onSuccessAction: 1, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly')
    await settled()

    fixture.jobDocuments.openHistory(id)
    fixture.jobDocuments.history.attach(id, jobId)
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.spec.source === 'agent.history')!
    const tableOf = (index: number, rows: Record<string, string>[]): LiveTable => {
      const columns = liveProbes['agent.history.list'].tables![index].columns.map(column => column.id)
      const cells = rows.map(row => columns.map(column => row[column] ?? ''))
      return {
        handle: { getWindow: async (first: number, count: number) => { const slice = cells.slice(first, first + count); return { first, count: slice.length, colStart: 0, colEnd: columns.length, text: slice.flat(), flags: new Uint8Array(slice.length * columns.length) } } },
        descriptor: { rowsAvailable: rows.length, columns: columns.map(() => ({})) }
      } as unknown as LiveTable
    }
    const deliverRuns = async (rows: Record<string, string>[]) => {
      handle.tables.set('agent.history.list:0', tableOf(0, rows))
      handle.tables.set('agent.history.list:1', tableOf(1, []))
      handle.tables.set('agent.history.list:3', tableOf(3, [{ usualStep: '0', usualSeconds: '60', usualRuns: '1' }]))
      handle.deliver({ type: 'live.tick', seq: 1, sampledAt: 1, samples: [{ probe: 'agent.history.list', costMs: 1, effectiveIntervalMs: 15_000, tables: [] as never }] })
      await settled()
    }
    await deliverRuns([
      { runDate: '2026-11-22 02:00:00', runJob: 'Nightly', runOutcome: 'Succeeded', runDuration: '00:01:00', runSteps: '1', runMessage: 'ok', runKey: `${jobId}:20`, runJobId: jobId, runTone: '' },
      { runDate: '2026-11-21 02:00:00', runJob: 'Nightly', runOutcome: 'Failed', runDuration: '00:05:00', runSteps: '1', runMessage: 'bad', runKey: `${jobId}:19`, runJobId: jobId, runTone: 'error' }
    ])
    fixture.jobDocuments.history.setFailedOnly(id, true)
    await deliverRuns([
      { runDate: '2026-11-21 02:00:00', runJob: 'Nightly', runOutcome: 'Failed', runDuration: '00:05:00', runSteps: '1', runMessage: 'bad', runKey: `${jobId}:19`, runJobId: jobId, runTone: 'error' }
    ])

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const wb = {
      ...fixture,
      theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} },
      monaco: fakeMonaco(),
      platform: 'win32'
    } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(JobDocument, { documentId: id }) }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    const durationKpi = Array.from(host.querySelectorAll('.inspector-kpi-item')).find(el => el.querySelector('.inspector-kpi-label')?.textContent === 'Duration')
    expect(durationKpi?.querySelector('.inspector-kpi-value')?.textContent).toContain('00:01:00')

    const disabledPill = Array.from(host.querySelectorAll<HTMLElement>('.status-pill')).find(el => el.textContent?.includes('Disabled'))
    expect(disabledPill?.dataset.tone).toBe('neutral')

    // Its dates have the names and the format Peek, Properties and Search Objects use.
    const identity = Array.from(host.querySelectorAll('.vitals-block')).find(block => block.querySelector('.vitals-block-title')?.textContent === 'Identity')
    expect(identity?.textContent).toMatch(/Created2026-01-02 03:04Last Modified2026-11-20 14:32$/)

    const problemButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.agent-job-vitals-problem'))
    expect(problemButtons.length).toBeGreaterThanOrEqual(2)
    const notifyBtn = problemButtons.find(btn => btn.textContent?.includes('Choose the operator to notify'))!
    await act(async () => { notifyBtn.click() })
    expect(fixture.jobDocuments.get(id)?.frame.section).toBe('notifications')
    const stepBtn = problemButtons.find(btn => btn.textContent?.includes('Step 1'))!
    await act(async () => { stepBtn.click() })
    expect(fixture.jobDocuments.get(id)?.frame.section).toBe('steps')
  })

  it("deletes a step with the keyboard once: the focus goes to the list, and the notification's Undo puts it back", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Check', subsystem: 'TSQL', command: 'SELECT 1', onSuccessAction: 3, onFailAction: 2 }, { id: 2, name: 'Load', subsystem: 'TSQL', command: 'SELECT 2', onSuccessAction: 3, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly'), jobDocuments = fixture.jobDocuments
    await settled()
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'steps' })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const names = () => jobDocuments.get(id)!.draft!.steps.steps.map(step => step.name)
    const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.agent-step-edit button')].find(item => item.textContent === name)!
    const remove = async () => { button('Delete').focus(); await act(async () => { button('Delete').click(); await settled() }) }

    // The last step goes on to a next step that is not there: one message, under both lists, named by the list it is about.
    await act(async () => { jobDocuments.selectStep(id, 's2'); await settled() })
    const success = [...host.querySelectorAll<HTMLSelectElement>('.agent-step-foot select')][0]!
    const note = host.querySelector<HTMLElement>('.agent-step-foot > .field-note')!
    expect(success.getAttribute('aria-describedby')).toBe(note.id)
    expect(host.querySelectorAll('.agent-step-foot-targets .field-note')).toHaveLength(0)

    await act(async () => { jobDocuments.selectStep(id, 's1'); await settled() })
    await remove()
    expect(names()).toEqual(['Load'])
    // Another Enter is the list's, not the next step's Delete.
    expect(document.activeElement).toBe(host.querySelector('.agent-step-list [role="listbox"]'))
    const toast = fixture.notifications.getSnapshot().visible.find(item => item.message.includes("Deleted step 1 'Check'."))!
    expect(toast.actions?.map(action => action.label)).toEqual(['Undo'])
    // The last one leaves no list: Add Step takes the focus.
    await remove()
    expect(names()).toEqual([])
    expect((document.activeElement as HTMLElement).textContent).toBe('Add Step')
    const last = fixture.notifications.getSnapshot().visible.filter(item => item.message.includes('Deleted step'))
    expect(last.map(item => item.message.includes("'Load'"))).toEqual([true])
    // Undo from another document comes back to the job it changes.
    await act(async () => { fixture.agentOverview.open('c1'); await settled() })
    expect(fixture.documents.active?.id).not.toBe(id)
    await act(async () => { fixture.notifications.run(last[0]!.id, last[0]!.actions![0]!); await settled() })
    expect(names()).toEqual(['Load'])
    expect(fixture.documents.active?.id).toBe(id)
    expect(fixture.notifications.getSnapshot().visible.filter(item => item.message.includes('Deleted step'))).toEqual([])
  })

  it.each(['list', 'flow', 'graph', 'elsewhere'] as const)("returns the focus to the steps after a delete's Undo while another notification shows, from %s", async from => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const jobModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Check', subsystem: 'TSQL', command: 'SELECT 1', onSuccessAction: 3, onFailAction: 2 }, { id: 2, name: 'Load', subsystem: 'TSQL', command: 'SELECT 2', onSuccessAction: 1, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    } as AgentJobDocumentModel
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly'), jobDocuments = fixture.jobDocuments
    await settled()
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'steps' })
    if (from === 'flow' || from === 'graph') jobDocuments.setStepsView(id, 'flow')
    if (from === 'flow') jobDocuments.openStepEditor(id, 's1')
    // The app's own focus, which waits for the document to be drawn.
    vi.spyOn(jobDocuments, 'focus').mockImplementation((shown, part) => { setImmediate(() => focusJobDocument(shown, part)) })
    const host = document.createElement('div'), stack = document.createElement('div'), other = document.createElement('button')
    document.body.append(host, stack, other)
    const root = createRoot(host), toasts = createRoot(stack)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    const { notifications } = fixture
    const draw = () => toasts.render(createElement(Toasts, { notifications, snapshot: notifications.getSnapshot() }))
    const stop = notifications.subscribe(draw)
    cleanups.unshift(() => { stop(); act(() => { root.unmount(); toasts.unmount() }); host.remove(); stack.remove(); other.remove() })
    const place = () => host.querySelector(from === 'flow' ? '.agent-step-edit' : from === 'graph' ? '.agent-flow-tree' : '.agent-step-list [role="listbox"]')
    await act(async () => {
      notifications.notify({ severity: 'success', message: 'Purge: The job was saved.', autoHide: false })
      jobDocuments.deleteStepOf(id, 's1')
      if (from === 'elsewhere') fixture.agentOverview.open('c1')
      await settled()
    })
    // Whatever had the focus before is not what Undo is about.
    other.focus()
    // List's editor and Flow's color On success and On failure as the step list and the graph do.
    if (from !== 'graph') expect(['ok', 'bad'].map(which => styleOf(host.querySelector(`.agent-step-foot-${which}`)!, 'color'))).toEqual(['var(--varia-successForeground)', 'var(--varia-errorForeground)'])
    const undo = [...stack.querySelectorAll('button')].find(button => button.textContent === 'Undo')!
    await act(async () => { undo.focus(); undo.click(); await settled() })
    expect(document.activeElement === place(), document.activeElement?.className).toBe(true)
    expect(place()).not.toBeNull()
    expect(stack.textContent).toContain('Purge: The job was saved.')
    expect(jobDocuments.get(id)!.draft!.steps.steps.map(step => step.name)).toEqual(['Check', 'Load'])
    // From another section the focus stays where the person is in the document.
    if (from !== 'list') return
    await act(async () => { jobDocuments.deleteStepOf(id, 's1'); jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'general' }); await settled() })
    const field = host.querySelector<HTMLInputElement>('.property-field input:not([type="checkbox"])')!
    field.focus()
    const again = [...stack.querySelectorAll('button')].find(button => button.textContent === 'Undo')!
    await act(async () => { again.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: field })); again.focus(); again.click(); await settled() })
    expect(document.activeElement).toBe(field)
  })

  it("deletes a step in Flow's docked editor once: the focus goes to the editor, now of the next step, whose text lets the wheel scroll the page", async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Check', subsystem: 'TSQL', command: 'SELECT 1', onSuccessAction: 3, onFailAction: 2 }, { id: 2, name: 'Load', subsystem: 'TSQL', command: 'SELECT 2', onSuccessAction: 3, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly'), jobDocuments = fixture.jobDocuments
    await settled()
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'steps' })
    jobDocuments.setStepsView(id, 'flow')
    jobDocuments.openStepEditor(id, 's1')
    const monaco = fakeMonaco()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco, platform: 'win32' } as unknown as Workbench, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const remove = [...host.querySelectorAll<HTMLButtonElement>('.agent-step-edit button')].find(item => item.textContent === 'Delete')!
    remove.focus()
    await act(async () => { remove.click(); await settled() })
    expect(jobDocuments.get(id)!.draft!.steps.steps.map(step => step.name)).toEqual(['Load'])
    // Another Enter is the editor's, not the next step's Delete.
    const editor = host.querySelector<HTMLElement>('.agent-step-edit')!
    expect(editor.getAttribute('aria-label')).toBe('Step 1: Load')
    expect(document.activeElement).toBe(editor)
    // Monaco takes this only before its first model draws a view.
    const command = monaco.editor.create.mock.results[0]!.value as { updateOptions: ReturnType<typeof vi.fn> }
    expect(command.updateOptions.mock.calls).toContainEqual([{ scrollbar: { alwaysConsumeMouseWheel: false } }])
  })

  it("brings the stacked Flow editor into view with the focus in it, opened from History's Edit Step as well as in Flow", async () => {
    // Flow's own layout: the pane's top at 100, and the panel under the graph at 700 until the pane scrolls.
    let width = 900
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const pane = this.closest<HTMLElement>('.agent-flow')
      return new DOMRect(0, this === pane ? 100 : this.matches('.agent-flow-side') ? 700 - pane!.scrollTop : 0, pane ? width : 0, 0)
    })
    cleanups.push(() => rect.mockRestore())
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Check', subsystem: 'TSQL', command: 'SELECT 1', onSuccessAction: 3, onFailAction: 2 }, { id: 2, name: 'Load', subsystem: 'TSQL', command: 'SELECT 2', onSuccessAction: 1, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly'), jobDocuments = fixture.jobDocuments
    await settled()
    jobDocuments.setStepsView(id, 'flow')
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const show = (section: 'history' | 'steps') => act(async () => { jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section }); await settled() })
    const top = () => host.querySelector('.agent-flow')!.scrollTop
    // Wider than both need, the panel stays beside the graph and nothing scrolls.
    for (const [from, pane, scrolled] of [['steps', 900, 600], ['history', 900, 600], ['history', 700, 600], ['history', 1200, 0]] as const) {
      width = pane
      await act(async () => { jobDocuments.closeStepEditor(id); await settled() })
      await show(from)
      ;(document.activeElement as HTMLElement | null)?.blur()
      await act(async () => { jobDocuments.editStep(id, 's2'); await settled() })
      expect(top(), `${from} at ${pane}`).toBe(scrolled)
      expect((document.activeElement as HTMLInputElement).value, `${from} at ${pane}`).toBe('Load')
    }
    // Closing it brings the graph back.
    await act(async () => { jobDocuments.closeStepEditor(id); await settled() })
    expect(top()).toBe(0)
    // Enter or a double-click in the graph: its keys (Delete) must not act out of view, so the focus goes along unless the editor opens beside it.
    for (const [pane, beside] of [[900, false], [1200, true]] as const) {
      width = pane
      const tree = host.querySelector<HTMLElement>('.agent-flow-tree')!
      tree.focus()
      await act(async () => { jobDocuments.openStepEditor(id, 's2'); await settled() })
      expect(document.activeElement, `from the graph at ${pane}`).toBe(beside ? tree : host.querySelector('.agent-step-edit input'))
      await act(async () => { jobDocuments.closeStepEditor(id); await settled() })
    }
  })

  it.each(['list', 'flow'] as const)("keeps the focus and the caret in a step's command through a save, in %s", async view => {
    // As Monaco: a new model draws the text's input anew and hands the focus on, but an editor whose model is disposed under it is left without either.
    const base = fakeMonaco(), editors: { model: unknown; setModel(model: unknown): void }[] = [], restored: unknown[] = []
    const createModel = base.editor.createModel
    const monaco = { ...base, editor: { ...base.editor,
      createModel: vi.fn((text: string, language: string) => {
        const model = createModel(text, language), dispose = model.dispose
        return Object.assign(model, { dispose: vi.fn(() => { for (const item of editors) if (item.model === model) item.setModel(null); dispose() }) })
      }),
      create: vi.fn((host: HTMLElement) => {
        let input: HTMLElement | undefined
        const own = {
          model: null as unknown,
          setModel(next: unknown) {
            const focused = !!input && document.activeElement === input
            input?.blur(); input?.remove(); input = undefined
            own.model = next
            if (!next) return
            input = document.createElement('div'); input.tabIndex = 0; input.className = 'step-input'; host.append(input)
            if (focused) input.focus()
          }
        }
        editors.push(own)
        return { ...base.editor.create(), setModel: own.setModel, getModel: () => own.model, saveViewState: () => ({ line: 2 }), restoreViewState: (state: unknown) => { restored.push(state) } }
      })
    } }
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const jobModel = (version: number, command: string): AgentJobDocumentModel => ({
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Nightly', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Check', subsystem: 'TSQL', command, onSuccessAction: 1, onFailAction: 2 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    })
    let current = jobModel(1, 'SELECT 1')
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: current, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Nightly'), jobDocuments = fixture.jobDocuments
    await settled()
    jobDocuments.setFrame(id, { ...jobDocuments.get(id)!.frame, section: 'steps' })
    if (view === 'flow') { jobDocuments.setStepsView(id, 'flow'); jobDocuments.openStepEditor(id, 's1') }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco, platform: 'win32' } as unknown as Workbench, children: createElement(JobDocument, { documentId: id }) })); await settled() })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const before = host.querySelector<HTMLElement>('.step-input')!
    before.focus()
    await act(async () => { jobDocuments.updateStep(id, 's1', { command: 'SELECT 2' }); await settled() })
    current = jobModel(2, 'SELECT 2')
    await act(async () => { expect(await jobDocuments.save(id)).toBe(true); await settled() })
    const after = host.querySelector<HTMLElement>('.step-input')!
    expect(after).not.toBe(before)
    expect(document.activeElement).toBe(after)
    expect(restored).toEqual([{ line: 2 }])
    // The model of the read before is gone with its undo.
    expect(monaco.editor.createModel.mock.results.map(result => (result.value as { isDisposed(): boolean }).isDisposed())).toEqual([true, false])
  })

  it('preserves saved flowCamera on JobStepsFlow remount without calling revealSelected', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const jobModel: AgentJobDocumentModel = {
      job: {
        jobId: '11111111-1111-1111-1111-111111111111', name: 'Flow cam', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
        emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
        created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
      },
      login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
      steps: [{ id: 1, name: 'Step 1', subsystem: 'TSQL', onSuccessAction: 3 }, { id: 2, name: 'Step 2', subsystem: 'TSQL', onSuccessAction: 1 }],
      alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
    }
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: jobModel, elapsedMs: 1 } as ActionDescribeResult }))
    const id = fixture.jobDocuments.openJob('c1', 'Flow cam')
    await settled()
    fixture.jobDocuments.setStepsView(id, 'flow')

    const savedCam = { x: 50, y: -500, scale: 1.5 }
    setFlowCamera(id, savedCam)

    const capturedOptions: { camera?: unknown; revealSelected?: boolean }[] = []
    const reveals: number[] = []
    vi.doMock('../src/renderer/src/agent/FlowCanvas', () => ({
      FlowCanvas: class {
        constructor(options: { camera?: unknown; revealSelected?: boolean }) { capturedOptions.push(options) }
        update() {}
        colors() {}
        reveal(index: number) { reveals.push(index) }
        dispose() {}
      }
    }))
    let observerCb: IntersectionObserverCallback | undefined
    let observedTarget: Element | undefined
    const origIntersectionObserver = globalThis.IntersectionObserver
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) { observerCb = cb }
      observe(target: Element) { observedTarget = target; observerCb?.([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
      disconnect() {}
      unobserve() {}
      takeRecords() { return [] }
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = []
    } as unknown as typeof IntersectionObserver
    cleanups.push(() => { globalThis.IntersectionObserver = origIntersectionObserver; vi.doUnmock('../src/renderer/src/agent/FlowCanvas') })

    const { default: JobStepsFlow } = await import('../src/renderer/src/agent/JobStepsFlow')
    const state = fixture.jobDocuments.get(id)!
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const wb = {
      ...fixture,
      theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} },
      monaco: fakeMonaco(),
      platform: 'win32'
    } as unknown as Workbench
    const render = async () => {
      const current = fixture.jobDocuments.get(id)!
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: wb,
          children: createElement(JobStepsFlow, { state: current, model: current.model!, draft: current.draft!, editable: true, service: fixture.jobDocuments, switcher: null, editor: () => null })
        }))
      })
      await settled()
    }
    await render()
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    // Live run has its icon with no run too: one that came with a run would widen the switch.
    expect(host.querySelector('[data-show="live"] .codicon')).not.toBeNull()
    expect(capturedOptions).toHaveLength(1)
    expect(capturedOptions[0]?.camera).toEqual(savedCam)
    expect(capturedOptions[0]?.revealSelected).toBe(false)
    expect(flowCamera(id)).toEqual(savedCam)

    // Toggle onScreen true -> false -> true BEFORE cameraChanged ever fires: savedCam must still be preserved
    await act(async () => {
      observerCb?.([{ isIntersecting: false, target: observedTarget! } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await settled()
    await act(async () => {
      observerCb?.([{ isIntersecting: true, target: observedTarget! } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await settled()

    expect(capturedOptions).toHaveLength(2)
    expect(capturedOptions[1]?.camera).toEqual(savedCam)
    expect(capturedOptions[1]?.revealSelected).toBe(false)
    expect(flowCamera(id)).toEqual(savedCam)

    // Post-mount selection change calls canvas.current.reveal(selected)
    fixture.jobDocuments.selectStep(id, state.draft!.steps.steps[1]!.key)
    await render()
    expect(reveals).toEqual([1])

    // Off-screen selection change preserves savedCam and sets revealSelected: true on next mount
    await act(async () => {
      observerCb?.([{ isIntersecting: false, target: observedTarget! } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await settled()
    fixture.jobDocuments.selectStep(id, state.draft!.steps.steps[0]!.key)
    await render()
    await act(async () => {
      observerCb?.([{ isIntersecting: true, target: observedTarget! } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await settled()

    expect(capturedOptions).toHaveLength(3)
    expect(capturedOptions[2]?.camera).toEqual(savedCam)
    expect(capturedOptions[2]?.revealSelected).toBe(true)
  })

  it('renders collision-free select options in CreateSeveral for empty (none), real "(none)"/"__inherit__" names, and inherit revert', async () => {
    const op = (name: string) => ({ name, enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } })
    const setupSelect = async (baseOperator: string) => {
      const fixture = workbenchFixture()
      cleanups.push(() => fixture.dispose())
      fixture.api.push(readyBackend())
      fixture.connect(connectionInfo('c1'))

      const sourceModel: AgentJobDocumentModel = {
        job: {
          jobId: '11111111-1111-1111-1111-111111111111', name: 'Source job', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
          emailLevel: 2, emailOperator: baseOperator, pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
          created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
        },
        login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
        operators: [op('DBA'), op('Ops'), op('__inherit__'), op('(none)')],
        steps: [{ id: 1, name: 'Step 1', subsystem: 'TSQL', command: 'SELECT 1;', databaseName: 'master', onSuccessAction: 1, onFailAction: 2 }],
        alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
      }
      fixture.api.describeObject.mockImplementation(async params => ({
        ok: true,
        value: { agentJobDocument: params.target.kind === 'agent' ? { ...sourceModel, job: undefined, steps: [], alerts: undefined, schedules: [], jobs: ['Source job'] } : sourceModel, elapsedMs: 1 } as ActionDescribeResult
      }))
      const id = fixture.jobDocuments.createLike('c1', 'Source job')
      await settled()
      fixture.jobDocuments.createSeveral(id)
      fixture.jobDocuments.setSeveralColumn(id, 'emailOperator', true)

      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      const wb = {
        ...fixture,
        theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} },
        monaco: fakeMonaco(),
        platform: 'win32'
      } as unknown as Workbench
      const render = async () => {
        await act(async () => {
          root.render(createElement(WorkbenchProvider, {
            workbench: wb,
            children: createElement(CreateSeveral, { state: fixture.jobDocuments.get(id)!, service: fixture.jobDocuments })
          }))
        })
      }
      await render()
      cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 1"]')!
      const choose = async (option: HTMLOptionElement) => {
        await act(async () => {
          select.value = option.value
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await render()
      }
      return { fixture, id, select, choose, render }
    }

    // 1. base === 'DBA' with operators ['DBA', 'Ops', '__inherit__', '(none)']
    {
      const { fixture, id, select, choose, render } = await setupSelect('DBA')
      const options = Array.from(select.options)
      const values = options.map(opt => opt.value)
      expect(options.map(opt => opt.textContent)).toEqual(['DBA', '(none)', 'Ops', '__inherit__', '(none)'])
      expect(new Set(values).size).toBe(5)
      expect(select.value).toBe('inherit')

      const context = fixture.jobDocuments.severalContextOf(id)!
      const column = context.columns.find(c => c.id === 'emailOperator')!
      const row = () => fixture.jobDocuments.get(id)!.several!.table.rows[0]!

      // Probe: select empty (none) -> cell.value === '' (NOT '(none)' operator) and blocking check fires
      const emptyNoneOption = options[1]!
      await choose(emptyNoneOption)
      expect(row().cells.emailOperator).toBe('')
      expect(select.value).toBe(emptyNoneOption.value)
      expect(severalCell(context, row(), column)).toEqual({ value: '', inherited: false, changed: true })
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('')
      expect(fixture.jobDocuments.severalChecks(id).get(row().key)?.blocking).toContain('Choose the operator to notify.')

      // Probe: select real operator named '(none)' -> draft.emailOperator === '(none)' and no missing-operator error
      const realNoneOption = options[4]!
      await choose(realNoneOption)
      expect(row().cells.emailOperator).toBe('(none)')
      expect(select.value).toBe(realNoneOption.value)
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('(none)')
      expect(fixture.jobDocuments.severalChecks(id).get(row().key)?.blocking).not.toContain('Choose the operator to notify.')

      // Probe: select real operator named '__inherit__' -> draft.emailOperator === '__inherit__', NOT reset to 'DBA'
      const realInheritOption = options[3]!
      await choose(realInheritOption)
      expect(row().cells.emailOperator).toBe('__inherit__')
      expect(select.value).toBe(realInheritOption.value)
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('__inherit__')

      // Revert to template inherit ('DBA') -> clears row.cells.emailOperator and marks changed: false
      await choose(options[0]!)
      expect(row().cells.emailOperator).toBeUndefined()
      expect(select.value).toBe('inherit')
      expect(severalCell(context, row(), column)).toEqual({ value: 'DBA', inherited: true, changed: false })
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('DBA')

      // Full-editor edit followed by inherit revert resets edited value back to template 'DBA'
      const editorId = fixture.jobDocuments.openSeveralRow(id, 'r1')!
      fixture.jobDocuments.updateDraft(editorId, { emailOperator: 'Ops' })
      fixture.jobDocuments.backToTable(editorId)
      await settled()
      await render()
      expect(select.value).toBe(options[2]!.value)
      await choose(options[0]!)
      expect(row().cells.emailOperator).toBeUndefined()
      expect(select.value).toBe('inherit')
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('DBA')
      expect(severalCell(context, row(), column)).toEqual({ value: 'DBA', inherited: true, changed: false })
    }

    // 2. base === '' with operators ['DBA', 'Ops', '__inherit__', '(none)']
    {
      const { fixture, id, select, choose } = await setupSelect('')
      const options = Array.from(select.options)
      const values = options.map(opt => opt.value)
      expect(options.map(opt => opt.textContent)).toEqual(['(none)', 'DBA', 'Ops', '__inherit__', '(none)'])
      expect(new Set(values).size).toBe(5)
      expect(select.value).toBe('inherit')

      const context = fixture.jobDocuments.severalContextOf(id)!
      const row = () => fixture.jobDocuments.get(id)!.several!.table.rows[0]!

      await choose(options[4]!)
      expect(row().cells.emailOperator).toBe('(none)')
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('(none)')

      await choose(options[3]!)
      expect(row().cells.emailOperator).toBe('__inherit__')
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('__inherit__')

      await choose(options[0]!)
      expect(row().cells.emailOperator).toBeUndefined()
      expect(severalRowDraft(context, row()).draft.emailOperator).toBe('')
    }
  })

  it('normalizes pasted select values matching template base to inherit without data-changed while flagging bogus pastes as custom', async () => {
    const op = (name: string) => ({ name, enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } })
    const setupPaste = async (baseOperator: string, operatorNames: string[]) => {
      const fixture = workbenchFixture()
      cleanups.push(() => fixture.dispose())
      fixture.api.push(readyBackend())
      fixture.connect(connectionInfo('c1'))

      const sourceModel: AgentJobDocumentModel = {
        job: {
          jobId: '11111111-1111-1111-1111-111111111111', name: 'Source job', enabled: true, description: '', category: '[Uncategorized (Local)]', owner: 'sa',
          emailLevel: 2, emailOperator: baseOperator, pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
          created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
        },
        login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
        operators: operatorNames.map(op),
        steps: [{ id: 1, name: 'Step 1', subsystem: 'TSQL', command: 'SELECT 1;', databaseName: 'master', onSuccessAction: 1, onFailAction: 2 }],
        schedules: [{
          id: 9, name: 'Nightly 02:30', enabled: true, freqType: 4, freqInterval: 1, freqSubdayType: 1, freqSubdayInterval: 0,
          freqRelativeInterval: 0, freqRecurrenceFactor: 0, activeStartDate: 20261101, activeEndDate: 99991231,
          activeStartTime: 23000, activeEndTime: 235959, jobCount: 1, owner: 'sa', version: 2, modified: '2026-11-01T02:30:00.000'
        }],
        alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL']
      }
      fixture.api.describeObject.mockImplementation(async params => ({
        ok: true,
        value: { agentJobDocument: params.target.kind === 'agent' ? { ...sourceModel, job: undefined, steps: [], alerts: undefined, schedules: [], jobs: ['Source job'] } : sourceModel, elapsedMs: 1 } as ActionDescribeResult
      }))
      const id = fixture.jobDocuments.createLike('c1', 'Source job')
      await settled()
      fixture.jobDocuments.createSeveral(id)
      fixture.jobDocuments.setSeveralColumn(id, 'emailOperator', true)

      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      const wb = {
        ...fixture,
        theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} },
        monaco: fakeMonaco(),
        platform: 'win32'
      } as unknown as Workbench
      const render = async () => {
        await act(async () => {
          root.render(createElement(WorkbenchProvider, {
            workbench: wb,
            children: createElement(CreateSeveral, { state: fixture.jobDocuments.get(id)!, service: fixture.jobDocuments })
          }))
        })
      }
      cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
      return { fixture, id, host, render }
    }

    // 1. base === 'DBA' with shared schedule ('share'), pasting 'dba' + 'Share', and pasting 'bogus', plus literal names
    {
      const { fixture, id, host, render } = await setupPaste('DBA', ['DBA', 'Ops', '__inherit__', 'inherit', 'opt:0', 'custom'])
      const cols = fixture.jobDocuments.get(id)!.several!.table.columns
      const line = (name: string, email: string, sched: string) =>
        cols.map(c => c === 'name' ? name : c === 'emailOperator' ? email : c === 'schedule:9' ? sched : '').join('\t')
      fixture.jobDocuments.pasteSeveral(id, [
        line('Job Inherit', 'dba', 'Share'),
        line('Job Bogus', 'bogus', 'Share'),
        line('Job RealCustom', 'custom', 'Share')
      ].join('\n'))
      await render()

      const emailRow2 = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 2"]')!
      const schedRow2 = host.querySelector<HTMLSelectElement>('select[aria-label="Schedule · Nightly 02:30, row 2"]')!
      expect(emailRow2.value).toBe('inherit')
      expect(emailRow2.closest('td')?.getAttribute('data-changed')).toBeNull()
      expect(emailRow2.querySelector('option[value="custom"]')).toBeNull()
      expect(schedRow2.value).toBe('inherit')
      expect(schedRow2.closest('td')?.getAttribute('data-changed')).toBeNull()

      const emailRow3 = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 3"]')!
      expect(emailRow3.value).toBe('custom')
      expect(emailRow3.getAttribute('aria-invalid')).toBe('true')
      expect(emailRow3.closest('td')?.getAttribute('data-changed')).toBe('true')
      expect(emailRow3.querySelector('option[value="custom"]')?.textContent).toBe('bogus')

      const emailRow4 = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 4"]')!
      expect(emailRow4.value).not.toBe('custom')
      expect(emailRow4.value).not.toBe('inherit')
      expect(emailRow4.getAttribute('aria-invalid')).toBeNull()
      expect(severalRowDraft(fixture.jobDocuments.severalContextOf(id)!, fixture.jobDocuments.get(id)!.several!.table.rows[3]!).draft.emailOperator).toBe('custom')
    }

    // 2. base === '' without literal '(none)' operator -> pasted '(none)' resolves to 'inherit' with no data-changed
    {
      const { fixture, id, host, render } = await setupPaste('', ['DBA', 'Ops'])
      const cols = fixture.jobDocuments.get(id)!.several!.table.columns
      fixture.jobDocuments.pasteSeveral(id, cols.map(c => c === 'name' ? 'Job Empty' : c === 'emailOperator' ? '(none)' : '').join('\t'))
      await render()

      const emailRow2 = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 2"]')!
      expect(emailRow2.value).toBe('inherit')
      expect(emailRow2.closest('td')?.getAttribute('data-changed')).toBeNull()
      expect(emailRow2.querySelector('option[value="custom"]')).toBeNull()
    }

    // 3. base === '' WITH literal '(none)' operator -> pasted '(none)' selects the literal operator option
    {
      const { fixture, id, host, render } = await setupPaste('', ['DBA', '(none)'])
      const cols = fixture.jobDocuments.get(id)!.several!.table.columns
      fixture.jobDocuments.pasteSeveral(id, cols.map(c => c === 'name' ? 'Job LiteralNone' : c === 'emailOperator' ? '(none)' : '').join('\t'))
      await render()

      const emailRow2 = host.querySelector<HTMLSelectElement>('select[aria-label="E-mail · Operator, row 2"]')!
      expect(emailRow2.value).toBe('opt:1')
      expect(emailRow2.closest('td')?.getAttribute('data-changed')).toBe('true')
      const row = fixture.jobDocuments.get(id)!.several!.table.rows[1]!
      expect(severalRowDraft(fixture.jobDocuments.severalContextOf(id)!, row).draft.emailOperator).toBe('(none)')
      expect(fixture.jobDocuments.severalChecks(id).get(row.key)?.blocking).not.toContain('Choose the operator to notify.')
    }
  })
})
