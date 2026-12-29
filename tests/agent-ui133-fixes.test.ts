// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import { agentHistoryProbe } from '../src/shared/agent/history'
import type { JobHistoryStep } from '../src/shared/agent/job-history'
import { stepText, type AgentStepDraft } from '../src/shared/agent/steps'
import { liveProbes } from '../src/shared/live/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { AgentServicePage } from '../src/renderer/src/dialogs/pages/AgentPages'
import { agentDialogText } from '../src/renderer/src/dialogs/agent-dialogs'
import type { OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
import { leaveRun, openRun as openAnotherRun, pickPass, settled as settledSelection, stepAfterRead, type StepSelection } from '../src/renderer/src/agent/step-selection'
import { compare, selectorParts, specificity } from './fixtures/css-cascade'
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
      let model: unknown = null
      const domNode = document.createElement('div')
      return {
        getId: () => 'fake-editor-1',
        getDomNode: () => domNode,
        getContainerDomNode: () => domNode,
        onDidChangeModel: () => ({ dispose: () => {} }),
        getModel: () => model,
        setModel: (next: unknown) => { model = next },
        saveViewState: () => null,
        restoreViewState: () => {},
        updateOptions: vi.fn(),
        dispose: vi.fn(),
        getContribution: () => undefined,
        onMouseUp: () => ({ dispose: () => {} }),
        onMouseMove: () => ({ dispose: () => {} }),
        onMouseLeave: () => ({ dispose: () => {} }),
        onDidFocusEditorWidget: () => ({ dispose: () => {} }),
        onDidBlurEditorWidget: () => ({ dispose: () => {} }),
        addCommand: () => {},
        createContextKey: () => ({ set: () => {}, reset: () => {} }),
        layout: () => {}
      }
    }),
    EndOfLineSequence: { LF: 0, CRLF: 1 }
  }
})

const jobId = '11111111-1111-1111-1111-111111111111'
function sampleJobModel(patch: Partial<AgentJobDocumentModel> = {}): AgentJobDocumentModel {
  return {
    job: {
      jobId, name: 'Nightly', enabled: true, description: 'Initial', category: '[Uncategorized (Local)]', owner: 'sa',
      emailLevel: 0, emailOperator: '', pageLevel: 0, pageOperator: '', netSendLevel: 0, netSendOperator: '', eventLogLevel: 0, deleteLevel: 0,
      created: '2026-01-02T03:04:05', modified: '2026-11-20T14:32:07.123', version: 1, startStepId: 1
    },
    login: 'sa', sysadmin: true, platform: 'windows', categories: ['[Uncategorized (Local)]'],
    steps: [
      { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 3, onFailAction: 2 },
      { id: 2, name: 'Transform', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 2;', onSuccessAction: 3, onFailAction: 2 },
      { id: 3, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 3;', onSuccessAction: 3, onFailAction: 2 }
    ],
    schedules: [
      {
        id: 10, name: 'Nightly 02:30', enabled: true, freqType: 4, freqInterval: 1, freqSubdayType: 1, freqSubdayInterval: 0,
        freqRelativeInterval: 0, freqRecurrenceFactor: 0, activeStartDate: 20260101, activeEndDate: 99991231,
        activeStartTime: 23000, activeEndTime: 235959, jobCount: 1, owner: 'sa', version: 1, modified: '2026-10-01T09:00:00'
      }
    ],
    alertsEditable: true, mail: { checked: false, sysadmin: true }, subsystems: ['TSQL', 'PowerShell', 'CmdExec', 'SSIS'],
    ...patch
  }
}

async function mountJob(model: AgentJobDocumentModel) {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: model, elapsedMs: 1 } as ActionDescribeResult }))
  const id = fixture.jobDocuments.openJob('c1', model.job?.name ?? 'Nightly')
  await settled()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const wb = { ...fixture, theme: { getSnapshot: () => fixture.theme.state, subscribe: () => () => {} }, monaco: fakeMonaco(), platform: 'win32' } as unknown as Workbench
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(JobDocument, { documentId: id }) })); await settled() })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return { fixture, id, host }
}

const runRow = (instance: number, outcome = 'Failed') =>
  ['2026-11-20 02:00:00', 'Nightly', outcome, '00:00:10', '3', 'Job ' + outcome.toLowerCase(), `${jobId}:${instance}`, jobId, outcome === 'Failed' ? 'error' : 'ok']
/** A run's rows: its steps in order, then the outcome row, whose instance names the run. */
const stepRowsOf = (instance: number, steps: readonly (readonly [number, string, string])[]) => {
  const first = instance - steps.length, own = [jobId, `${jobId}:${instance}`]
  const failed = steps.some(([, , outcome]) => outcome === 'Failed')
  return [
    ...steps.map(([step, name, outcome], at) => [String(step), name, outcome, '2026-11-20 02:00:00', '00:00:02', '', '', '', `Step ${step} message`, String(first + at), ...own, outcome === 'Failed' ? 'error' : 'ok']),
    ['0', '(Job outcome)', failed ? 'Failed' : 'Succeeded', '2026-11-20 02:00:00', '00:00:10', '', '', '', 'Job ended', String(instance), ...own, failed ? 'error' : 'ok']
  ]
}
/** Turns Flow's Run on and gives what answers its history view: run 14, whose step 3 failed. */
async function openRun(fixture: Awaited<ReturnType<typeof mountJob>>['fixture'], id: string) {
  await act(async () => { fixture.jobDocuments.setFlowOverlay(id, 'last'); await settled() })
  const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.owner.key === 'agent-job-history:' + id)!
  expect(handle).toBeDefined()
  const runRows = [runRow(14)], stepRows = stepRowsOf(14, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Succeeded'], [3, 'Load', 'Failed']])
  const sendTick = async (seq: number, tables: [number, string[][]][]) => {
    await act(async () => {
      const entries = tables.map(([table, rows]) => {
        const descriptor = {
          generation: seq, resultId: `${seq}-${table}`, rowsAvailable: rows.length, truncated: false,
          columns: liveProbes[agentHistoryProbe].tables![table].columns.map(column => ({ ...column, wire: 'text', nullable: true }))
        }
        handle.tables.set(`${agentHistoryProbe}:${table}`, {
          revision: seq, descriptor,
          handle: {
            getWindow: async (first: number, count: number, { colStart, colEnd }: { colStart: number; colEnd: number }) => {
              const slice = rows.slice(first, first + count)
              const text = slice.flatMap(row => row.slice(colStart, colEnd))
              return { first, count: slice.length, colStart, colEnd, text, flags: new Uint8Array(text.length) }
            }
          }
        } as never)
        return { table, descriptor, revision: seq }
      })
      handle.deliver({
        type: 'live.tick', seq, sampledAt: seq,
        samples: [{ probe: agentHistoryProbe, costMs: 1, effectiveIntervalMs: 5000, tables: entries }]
      } as never)
      handle.set({ status: 'live' })
      await settled()
    })
  }
  return { runRows, stepRows, sendTick }
}

describe('SQL Server Agent UI fixes (Batch 9)', () => {
  it('UI-150: keeps Job Diff chosen step selection color under the pointer', () => {
    const rules = stylesheetRules()
    const hoverSelected = '.agent-job-diff-step-btn[aria-pressed="true"]:hover:not(:disabled)'
    const matching = rules.filter(rule => !rule.at.length && selectorParts(rule.selector).includes(hoverSelected))
    expect(matching.length).toBeGreaterThan(0)
    const decls = Object.fromEntries(matching.flatMap(rule => rule.declarations).map(d => [d.property, d.value]))
    expect(decls.background).toBe('var(--varia-list-activeSelectionBackground)')
    expect(decls.color).toBe('var(--varia-list-activeSelectionForeground)')
    expect(decls.transition).toBe('none')
    expect(compare(specificity(hoverSelected), specificity('button:hover:not(:disabled)'))).toBeGreaterThan(0)
  })

  it('UI-168: shows the finished outcome and updated state after Stop, Start or Restart SQL Server Agent succeeds', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, agentService: { machine: 'DB01', service: 'SQLSERVERAGENT', state: 'running' } } })
    fixture.api.executeObjectAction.mockResolvedValueOnce({
      ok: true,
      value: {
        steps: [{ status: 'done', title: 'Stop SQL Server Agent' }, { status: 'done', title: 'Wait for it to stop' }],
        messages: [], elapsedMs: 1, agentService: 'stopped'
      }
    })
    fixture.dialogs.open('stopAgent', { id: 1, kind: 'agent', connectionId: 'c1', ref: { type: 'object', object: { kind: 'agent' } }, label: 'SQL Server Agent', lost: false })
    await settled()
    expect(fixture.dialogs.getSnapshot().open?.phase).toBe('ready')
    await fixture.dialogs.ok()
    const open = fixture.dialogs.getSnapshot().open!
    expect(open.phase).toBe('succeeded')
    expect((open.model as { state: string }).state).toBe('stopped')

    const markup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(AgentServicePage, { open, editable: false })
    }))
    expect(markup).toContain('The SQLSERVERAGENT service on DB01 is stopped.')
    expect(markup).not.toContain('Are you sure you want to stop')
    expect(markup).toContain('Stopped')
    expect(markup).not.toContain('Running')
    expect(markup).not.toContain(agentDialogText.stopNote)

    // StartAgent succeeded also shows the running outcome.
    const startedOpen = { ...open, dialog: 'startAgent', model: { machine: 'DB01', service: 'SQLSERVERAGENT', state: 'running' } } as unknown as OpenObjectDialog
    const startedMarkup = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(AgentServicePage, { open: startedOpen, editable: false })
    }))
    expect(startedMarkup).toContain('The SQLSERVERAGENT service on DB01 is running.')
    expect(startedMarkup).not.toContain('Are you sure you want to start')
  })

  it('UI-169: enables Script delivery buttons on a valid edit while the Script drawer is closed and delivers on click', async () => {
    const { fixture, id, host } = await mountJob(sampleJobModel())
    const actions = () => [...host.querySelectorAll<HTMLButtonElement>('.document-script-actions button')]
    expect(actions()).toHaveLength(3)
    // Before any edit, buttons are disabled and explain why in their tooltip.
    expect(actions().every(btn => btn.disabled)).toBe(true)
    expect(actions()[0]!.title).toContain('There is no action to be scripted.')

    // Edit description with Script drawer still closed: buttons enable immediately and clicking scripts & delivers.
    fixture.api.scriptObjectAction.mockResolvedValueOnce({ ok: true, value: { text: 'EXEC msdb.dbo.sp_update_job @description = N\'Updated\'', database: 'msdb', warnings: [] } })
    await act(async () => { fixture.jobDocuments.updateDraft(id, { description: 'Updated' }); await settled() })
    expect(fixture.jobDocuments.get(id)!.frame.scriptOpen).toBe(false)
    expect(actions().every(btn => !btn.disabled)).toBe(true)
    expect(actions()[0]!.title).toBe('Open in Query Window')
    await act(async () => { actions()[0]!.click(); await settled() })
    expect(fixture.api.scriptObjectAction).toHaveBeenCalledOnce()
    expect(fixture.jobDocuments.get(id)!.script.state).toBe('ready')
  })

  it('UI-203: gives Timeline job names priority over schedule text and uses the accent color for bars', () => {
    const rules = stylesheetRules()
    const decl = (selector: string, prop: string) => rules.filter(r => !r.at.length && r.selector === selector).flatMap(r => r.declarations).find(d => d.property === prop)?.value
    expect(decl('.agent-timeline-title', 'flex')).toBe('0 1 auto')
    expect(decl('.agent-timeline-label', 'flex')).toBe('0 1e6 auto')
    expect(decl('.agent-timeline-title', 'min-width')).toBe('0')
    expect(decl('.agent-timeline-label', 'min-width')).toBe('0')
    expect(decl('.agent-timeline-bar', 'background')).toBe('var(--varia-charts-succeeded)')
  })

  it('UI-204 & UI-232: provides tooltips on step verb buttons, collapses them to icons at narrow width, and keeps one-line Parse status in the command header', async () => {
    const { fixture, id, host } = await mountJob(sampleJobModel())
    await act(async () => { fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' }); await settled() })
    const toolButtons = [...host.querySelectorAll<HTMLButtonElement>('.agent-step-tools > button')]
    expect(toolButtons).toHaveLength(4)
    expect(toolButtons.every(btn => !!btn.title)).toBe(true)
    expect(toolButtons.every(btn => btn.querySelector('.agent-step-tool-label') !== null)).toBe(true)

    const rules = stylesheetRules()
    const narrowTools = rules.filter(r => r.at.join() === '@container step-edit (max-width: 440px)' && r.selector.includes('.agent-step-tool-label'))
    expect(narrowTools.length).toBeGreaterThan(0)
    const narrowBtnDecls = rules.filter(r => r.at.join() === '@container step-edit (max-width: 440px)' && r.selector === '.agent-job-steps-fill .varia-split-main .agent-step-tools > button').flatMap(r => r.declarations)
    expect(narrowBtnDecls).toContainEqual({ property: 'width', value: 'var(--varia-control)' })
    expect(narrowBtnDecls).toContainEqual({ property: 'height', value: 'var(--varia-control)' })
    const parseInlineDecls = rules.filter(r => !r.at.length && r.selector === '.agent-step-parse-inline').flatMap(r => r.declarations)
    expect(parseInlineDecls).toContainEqual({ property: 'overflow', value: 'hidden' })

    // T-SQL Parse success appears inside .agent-step-command-head without mounting .agent-step-parse below the editor.
    const languageParse = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { errors: [], truncated: false } })
      .mockResolvedValueOnce({ ok: true, value: { errors: [{ line: 1, column: 1, number: 102, message: 'Incorrect syntax' }], truncated: false } })
    Object.assign(fixture.api, { languageParse })
    const parseBtn = [...host.querySelectorAll<HTMLButtonElement>('.agent-step-command-head button')].find(btn => btn.textContent?.includes('Parse'))!
    await act(async () => { parseBtn.click(); await settled() })
    const inline = host.querySelector('.agent-step-command-head > .agent-step-parse-inline')
    expect(inline).not.toBeNull()
    expect(inline?.getAttribute('role')).toBe('status')
    expect(inline?.textContent).toContain(stepText.parseOk)
    expect(host.querySelector('.agent-step-parse')).toBeNull()

    // Parse errors still appear in .agent-step-parse below the editor.
    await act(async () => { parseBtn.click(); await settled() })
    expect(host.querySelector('.agent-step-parse-inline')).toBeNull()
    expect(host.querySelector('.agent-step-parse')?.textContent).toContain('Incorrect syntax')

    // Parsing again keeps them in place until the answer, so the fields below move once at most.
    let answer!: (value: unknown) => void
    languageParse.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    await act(async () => { parseBtn.click(); await settled() })
    expect(host.querySelector('.agent-step-parse-inline')?.textContent).toBe('Parsing…')
    expect(host.querySelector('.agent-step-parse')?.textContent).toContain('Incorrect syntax')
    expect(host.querySelector('.agent-step-parse')?.getAttribute('aria-busy')).toBe('true')
    await act(async () => { answer({ ok: true, value: { errors: [], truncated: false } }); await settled() })
    expect(host.querySelector('.agent-step-parse')).toBeNull()
    expect(host.querySelector('.agent-step-parse-inline')?.textContent).toBe(stepText.parseOk)
  })

  it('UI-272: removes editing instructions on read-only Agent pages and dims disabled Alert chip remove buttons', async () => {
    const readOnlyModel = sampleJobModel({ sysadmin: false, login: 'reader', readOnly: 'Owned by sa: only its owner and sysadmin can change it.' })
    const { fixture, id, host } = await mountJob(readOnlyModel)
    // Steps List footer omits Drag to reorder.
    await act(async () => { fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' }); await settled() })
    const stepFoot = host.querySelector('.agent-step-list-foot .field-note')!.textContent!
    expect(stepFoot).toBe(stepText.readOnlyHint)
    expect(stepFoot).not.toContain('Drag to reorder')

    // An empty job says it has no steps, and asks only someone who can add one to do so.
    for (const readOnly of [true, false]) {
      const { steps: _steps, ...rest } = sampleJobModel()
      const empty = await mountJob({ ...rest, steps: [], ...readOnly ? { sysadmin: false, readOnly: readOnlyModel.readOnly } : {} } as AgentJobDocumentModel)
      await act(async () => { empty.fixture.jobDocuments.setFrame(empty.id, { ...empty.fixture.jobDocuments.get(empty.id)!.frame, section: 'steps' }); await settled() })
      expect(empty.host.querySelector('[role="listbox"][aria-label="Steps"]')!.textContent).toBe(readOnly ? stepText.noneView : stepText.none)
    }

    // Steps Flow shows View step and read-only hint.
    await act(async () => { fixture.jobDocuments.setStepsView(id, 'flow'); await settled() })
    const flowSide = host.querySelector('.agent-flow-side')!.textContent!
    expect(flowSide).toContain('View step')
    expect(flowSide).not.toContain('Edit step')
    expect(flowSide).toContain('Double-click a step, or press Enter, to view it here.')
    expect(flowSide).not.toContain('Drag a step')

    // Job Schedules omits 'edit it here' and 'Copy it for this job to change'.
    await act(async () => {
      fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'schedules' })
      fixture.jobDocuments.selectSchedule(id, undefined)
      await settled()
    })
    expect(host.querySelector('.agent-schedule-detail')!.textContent).toContain('Choose a schedule to view it here.')
    expect(host.querySelector('.agent-schedule-detail')!.textContent).not.toContain('edit it here')
    await act(async () => { fixture.jobDocuments.selectSchedule(id, '10'); await settled() })
    expect(host.querySelector('.agent-schedule-detail')!.textContent).not.toContain('Copy it for this job to change')

    // Read-only Operators and notifications omits 'Click a cell'.
    const operatorsModel: AgentOperatorsModel = {
      login: 'reader', sysadmin: false, platform: 'windows', readOnly: 'Only sysadmin can change alerts.',
      mail: { checked: false, sysadmin: false },
      operators: [{ id: 1, name: 'DBA', enabled: true, email: 'dba@example.com', pager: '', netSend: '', pagerDays: 0, weekday: { start: 80000, end: 180000 }, saturday: { start: 0, end: 0 }, sunday: { start: 0, end: 0 } }],
      alerts: [{ id: 1, name: 'Sev 17', enabled: true, kind: 'event', severity: 17, messageId: 0 }],
      notifications: [{ alertId: 1, operatorId: 1, methods: 1 }]
    }
    fixture.api.describeObject.mockImplementationOnce(async () => ({ ok: true, value: { agentOperators: operatorsModel, elapsedMs: 1 } as ActionDescribeResult }))
    const opId = fixture.operatorsDocuments.open('c1', { kind: 'agent' })
    await settled()
    const opHost = document.createElement('div')
    document.body.append(opHost)
    const opRoot = createRoot(opHost)
    await act(async () => { opRoot.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(OperatorsDocument, { documentId: opId }) })); await settled() })
    cleanups.unshift(() => { act(() => opRoot.unmount()); opHost.remove() })
    const opFoot = opHost.querySelector('.agent-operators-foot')!.textContent!
    expect(opFoot).toContain('Cells show e-mail (E)')
    expect(opFoot).not.toContain('Click a cell')

    // Alert chip X disabled rule sets disabledForeground.
    const rules = stylesheetRules()
    expect(rules.filter(r => !r.at.length && selectorParts(r.selector).includes('.agent-alert-chip > button[aria-label^="Remove"]:disabled')).flatMap(r => r.declarations))
      .toContainEqual({ property: 'color', value: 'var(--varia-disabledForeground)' })
  })

  it('UI-304 & UI-333: syncs Flow Run view graph and table selection in both directions and places Flow check fix button after detail', async () => {
    const { fixture, id, host } = await mountJob(sampleJobModel())
    await act(async () => {
      fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' })
      fixture.jobDocuments.setStepsView(id, 'flow')
      await settled()
    })
    // UI-333: in Flow checks (step 3 is last step going to next step -> fix button 'Quit reporting success' or similar),
    // verify the button follows .agent-flow-check-detail in DOM order.
    const checkWithFix = [...host.querySelectorAll('.agent-flow-check')].find(item => item.querySelector('button'))
    expect(checkWithFix).toBeDefined()
    const detail = checkWithFix!.querySelector('.agent-flow-check-detail')!
    const btn = checkWithFix!.querySelector('button')!
    expect(detail.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const { runRows, stepRows, sendTick } = await openRun(fixture, id)
    await sendTick(1, [[0, runRows]])
    await sendTick(2, [[0, runRows], [1, stepRows]])
    // Opening Run view aligns the graph selection to the chosen row (step 3 -> 's3').
    expect(fixture.jobDocuments.flowStep(id)?.name).toBe('Load')
    expect(host.querySelector('.agent-job-history-message-text')?.textContent).toBe('Step 3 message')

    // Selecting step 2 in the graph updates the table selection and message to step 2.
    await act(async () => { fixture.jobDocuments.selectStep(id, 's2'); await settled() })
    expect(fixture.jobDocuments.get(id)?.runPass).toBe(12)
    expect(host.querySelector('.agent-job-history-message-text')?.textContent).toBe('Step 2 message')
    expect(host.querySelector('.agent-flow-passes tr[aria-selected="true"]')?.textContent).toContain('Transform')
  })

  async function openFlowRun() {
    const mounted = await mountJob(sampleJobModel()), { fixture, id, host } = mounted
    await act(async () => {
      fixture.jobDocuments.setFrame(id, { ...fixture.jobDocuments.get(id)!.frame, section: 'steps' })
      fixture.jobDocuments.setStepsView(id, 'flow')
      await settled()
    })
    const run = await openRun(fixture, id)
    await run.sendTick(1, [[0, run.runRows], [1, run.stepRows]])
    await run.sendTick(2, [[0, run.runRows], [1, run.stepRows]])
    return {
      ...mounted, ...run, jobs: fixture.jobDocuments,
      graph: () => host.querySelector('.agent-flow-tree [aria-selected="true"]')?.getAttribute('data-step-key') ?? undefined,
      list: () => host.querySelector('.agent-flow-passes tr[aria-selected="true"] button')?.textContent ?? undefined,
      editing: () => host.querySelector('.agent-step-edit')?.getAttribute('aria-label') ?? undefined
    }
  }
  /** A newer run, which failed at a step no pick below stands on. */
  const newerRows = [runRow(24), runRow(14)], newerSteps = stepRowsOf(24, [[1, 'Extract', 'Failed'], [2, 'Transform', 'Succeeded'], [3, 'Load', 'Succeeded']])

  it('UI-304: never moves the docked editor to another step as Run follows a newer run', async () => {
    const { jobs, id, sendTick, graph, list, editing } = await openFlowRun()
    expect([graph(), list()]).toEqual(['s3', '3 · Load'])
    await act(async () => { jobs.openStepEditor(id, 's2'); await settled() })
    expect(editing()).toBe('Step 2: Transform')
    await sendTick(3, [[0, newerRows], [1, []]])
    await sendTick(4, [[0, newerRows], [1, newerSteps]])
    expect(jobs.history.get(id)?.selected).toMatchObject({ instance: 24 })
    expect([editing(), graph(), jobs.selectedStep(id)?.key]).toEqual(['Step 2: Transform', 's2', 's2'])
    // Closed, the graph stays on the edited step and the list goes to it.
    await act(async () => { jobs.closeStepEditor(id); await settled() })
    expect([graph(), list()]).toEqual(['s2', '2 · Transform'])
  })

  it('UI-304: opens the step an Edit step link from another tab names, whatever the run chose', async () => {
    const { jobs, id, graph, editing } = await openFlowRun()
    await act(async () => { jobs.setFrame(id, { ...jobs.get(id)!.frame, section: 'general' }); await settled() })
    await act(async () => { jobs.editStep(id, 's1'); await settled() })
    expect([editing(), graph()]).toEqual(['Step 1: Extract', 's1'])
  })

  // What happens, against how the step came to be selected: only what the person does moves the selection, a default's too, and Delete acts on it.
  type FlowRunMount = Awaited<ReturnType<typeof openFlowRun>>
  const picks: readonly (readonly [string, (flow: FlowRunMount) => void | Promise<void>, string | undefined])[] = [
    ['chosen by default', () => {}, 'Load'],
    ['picked in the graph', ({ jobs, id }) => jobs.selectStep(id, 's2'), undefined],
    ['picked in the run\'s list', ({ host }) => [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')].find(button => button.textContent === '2 · Transform')!.click(), undefined],
    ['picked in List', async ({ jobs, id }) => { jobs.setStepsView(id, 'list'); await settled(); jobs.selectStep(id, 's2'); jobs.setStepsView(id, 'flow') }, undefined],
    ['edited, the editor closed', async ({ jobs, id }) => { jobs.openStepEditor(id, 's2'); await settled(); jobs.closeStepEditor(id) }, undefined],
    ['edited, left by List', async ({ jobs, id }) => { jobs.openStepEditor(id, 's2'); await settled(); jobs.setStepsView(id, 'list'); await settled(); jobs.setStepsView(id, 'flow') }, undefined]
  ]
  const live = (instance: number) => { const row = runRow(instance, 'In progress'); row[8] = 'running'; return row }
  /** The rows of a run still going, whose key is its first row's. */
  const liveSteps = (instance: number, count: number) => stepRowsOf(instance + count, ([[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Succeeded']] as const).slice(0, count))
    .slice(0, count).map(row => { row[11] = `${jobId}:${instance}`; return row })
  /** A sample of the job's own live state, which turns Live run on (running at `step`) and off (0). */
  const watch = ({ fixture, id }: Pick<FlowRunMount, 'fixture' | 'id'>, seq: number, step: number) => act(async () => {
    const handle = (fixture.live.handles as FakeLiveHandle[]).find(item => item.owner.key === 'agent-job:' + id && !item.disposed)!
    handle.deliver({ type: 'live.tick', seq, sampledAt: seq, samples: [{ probe: 'agent.jobs.watched', costMs: 1, effectiveIntervalMs: 2000, metrics: [step ? 1 : 4, step, step ? 2 : 0, 0, 1, 0] }] } as never)
    await settled()
  })
  const show = ({ jobs, id }: FlowRunMount, section: string) => act(async () => { jobs.setFrame(id, { ...jobs.get(id)!.frame, section }); await settled() })
  // The last part is the step then selected, where that is the event's to say.
  const events: readonly (readonly [string, (flow: FlowRunMount) => Promise<void>, { readonly picked?: string; readonly byDefault?: string } | undefined])[] = [
    ['a newer run is followed', async ({ sendTick }) => { await sendTick(3, [[0, newerRows], [1, []]]); await sendTick(4, [[0, newerRows], [1, newerSteps]]) }, undefined],
    ['a run starts and ends', async ({ sendTick }) => {
      const going = [live(21), runRow(14)]
      await sendTick(3, [[0, going], [1, []]])
      await sendTick(4, [[0, going], [1, liveSteps(21, 1)]])
      await sendTick(5, [[0, going], [1, liveSteps(21, 2)]])
      await sendTick(6, [[0, newerRows], [1, []]])
      await sendTick(7, [[0, newerRows], [1, newerSteps]])
    }, undefined],
    ['a run turns Live run on and off', async flow => {
      const { jobs, id, sendTick } = flow, going = [live(21), runRow(14)], step = jobs.flowStep(id)?.key
      await watch(flow, 1, 1)
      expect([jobs.flowOverlayOf(id), flow.graph()]).toEqual(['live', step])
      await sendTick(3, [[0, going], [1, liveSteps(21, 1)]])
      await watch(flow, 2, 2)
      expect(flow.graph()).toBe(step)
      await watch(flow, 3, 0)
      expect(jobs.flowOverlayOf(id)).toBe('last')
      await sendTick(4, [[0, newerRows], [1, []]])
      await sendTick(5, [[0, newerRows], [1, newerSteps]])
    }, undefined],
    ['the run is read again', async ({ sendTick, runRows, stepRows }) => { await sendTick(3, [[0, runRows], [1, stepRows.map(row => [...row])]]) }, undefined],
    ['another run is picked', async ({ jobs, id, sendTick }) => {
      await act(async () => { jobs.history.selectRun(id, { job: jobId, instance: 24 }); await settled() })
      await sendTick(3, [[0, newerRows], [1, newerSteps]])
    }, { byDefault: 'Extract' }],
    ['another run is picked in History, opened from List', async flow => {
      const { jobs, id, sendTick } = flow, step = jobs.selectedStep(id)?.key
      await act(async () => { jobs.setStepsView(id, 'list'); await settled() })
      await show(flow, 'history')
      await act(async () => { jobs.history.selectRun(id, { job: jobId, instance: 24 }); await settled() })
      await sendTick(3, [[0, newerRows], [1, newerSteps]])
      await show(flow, 'steps')
      expect(jobs.selectedStep(id)?.key).toBe(step)
      await act(async () => { jobs.setStepsView(id, 'flow'); await settled() })
    }, { byDefault: 'Extract' }],
    ['another session renames it', async ({ jobs, id, fixture }) => {
      const model = sampleJobModel(), name = jobs.flowStep(id)!.name
      fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: { ...model, steps: model.steps.map(step => step.name === name ? { ...step, name: 'Renamed' } : step) }, elapsedMs: 1 } as ActionDescribeResult }))
      await act(async () => { jobs.reload(id); await settled() })
      // The matrix below tells steps by name.
      const key = jobs.flowStep(id)!.key
      expect(jobs.flowStep(id)!.name).toBe('Renamed')
      await act(async () => { jobs.updateStep(id, key, { name }); await settled() })
    }, undefined],
    ['List shows and Flow comes back', async ({ jobs, id }) => { for (const view of ['list', 'flow'] as const) await act(async () => { jobs.setStepsView(id, view); await settled() }) }, undefined],
    ['Steps shows and Run comes back', async ({ jobs, id }) => { for (const overlay of ['targets', 'last'] as const) await act(async () => { jobs.setFlowOverlay(id, overlay); await settled() }) }, undefined],
    ['a run is followed under History', async flow => {
      const { jobs, id, sendTick } = flow
      await show(flow, 'history')
      await sendTick(3, [[0, newerRows], [1, []]])
      await sendTick(4, [[0, newerRows], [1, newerSteps]])
      // History keeps choosing the failed step of a run it follows.
      expect(jobs.history.get(id)?.step).toBe(21)
      await show(flow, 'steps')
    }, undefined],
    ['the job is read again with its steps renumbered', async ({ jobs, id, fixture }) => {
      const model = sampleJobModel(), first = { ...model.steps[0]!, name: 'Check' }
      const steps = [first, ...model.steps].map((step, at) => ({ ...step, id: at + 1 }))
      fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: { ...model, steps }, elapsedMs: 1 } as ActionDescribeResult }))
      await act(async () => { jobs.reload(id); await settled() })
      expect(jobs.get(id)?.draft?.steps.steps).toHaveLength(4)
    }, undefined],
    ['its rename is discarded', async ({ jobs, id }) => {
      // The draft gives it the saved name of another step.
      const key = jobs.flowStep(id)!.key
      await act(async () => {
        jobs.updateStep(id, 's1', { name: 'Other' }); jobs.updateStep(id, key, { name: 'Extract' }); jobs.selectStep(id, key)
        jobs.confirmReload(id); await settled()
      })
    }, undefined],
    ['another step is deleted', async ({ jobs, id }) => { await act(async () => { jobs.deleteStepOf(id, 's1'); await settled() }) }, undefined],
    ['its editor opens and closes', async ({ jobs, id }) => {
      await act(async () => { jobs.openStepEditor(id, jobs.flowStep(id)!.key); await settled() })
      await act(async () => { jobs.closeStepEditor(id); await settled() })
    }, undefined],
    ['a run goes on under its editor', async ({ jobs, id, sendTick }) => {
      await act(async () => { jobs.openStepEditor(id, jobs.flowStep(id)!.key); await settled() })
      await sendTick(3, [[0, newerRows], [1, []]])
      await sendTick(4, [[0, newerRows], [1, newerSteps]])
      await act(async () => { jobs.closeStepEditor(id); await settled() })
    }, undefined],
    ['History shows a run\'s step in Flow', async flow => {
      const { jobs, id } = flow
      await show(flow, 'history')
      await act(async () => { jobs.history.selectStep(id, 11); jobs.showRunInFlow(id, { job: jobId, instance: 14 }); await settled() })
    }, { picked: 'Extract', byDefault: 'Extract' }],
    ['a link names a step', async ({ jobs }) => { await act(async () => { jobs.openJob('c1', 'Nightly', 'steps', 'Extract'); await settled() }) }, { picked: 'Extract', byDefault: 'Extract' }]
  ]
  describe.each(picks)('UI-304: a step %s', (_pick, pick, byDefault) => {
    it.each(events)('stays selected when %s, or gives way to the step that names, and Delete deletes it', async (_event, happens, names) => {
      const flow = await openFlowRun(), { jobs, id, fixture, host, list } = flow
      await act(async () => { await pick(flow); await settled() })
      const steps = () => jobs.get(id)!.draft!.steps.steps, stepNames = () => steps().map(step => step.name)
      const shown = () => steps().find(step => step.key === flow.graph())?.name
      const before = byDefault ?? 'Transform', after = (byDefault ? names?.byDefault : names?.picked) ?? before
      expect([shown(), jobs.flowStep(id)?.name, list()?.slice(4)]).toEqual([before, before, before])
      await happens(flow)
      expect([shown(), jobs.flowStep(id)?.name, jobs.selectedStep(id)?.name, list()?.slice(4)]).toEqual([after, after, after, after])
      expect(host.querySelector('.agent-job-history-message-text')?.textContent).toBe(`Step ${['Extract', 'Transform', 'Load'].indexOf(after) + 1} message`)
      const left = stepNames()
      await act(async () => { await fixture.commands.execute('agentJob.deleteStep', { tabId: id }, 'keybinding'); await settled() })
      expect(stepNames()).toEqual(left.filter(name => name !== after))
    })
  })

  it('UI-304: chooses the default from the first rows read once, and moves with the step', async () => {
    const { fixture, id, host } = await mountJob(sampleJobModel()), jobs = fixture.jobDocuments
    await act(async () => { jobs.setFrame(id, { ...jobs.get(id)!.frame, section: 'steps' }); jobs.setStepsView(id, 'flow'); await settled() })
    const { sendTick } = await openRun(fixture, id), graph = () => host.querySelector('.agent-flow-tree [aria-selected="true"]')?.getAttribute('data-step-key')
    // The run is still going and nothing in it failed yet: the default is step 1, and stays when a step fails.
    const going = [live(21)]
    await sendTick(1, [[0, going], [1, []]])
    await sendTick(2, [[0, going], [1, liveSteps(21, 1)]])
    expect(graph()).toBe('s1')
    await sendTick(3, [[0, [runRow(24)]], [1, []]])
    await sendTick(4, [[0, [runRow(24)]], [1, stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])]])
    expect(graph()).toBe('s1')
    await act(async () => { jobs.moveStepBy(id, 's1', 1); await settled() })
    expect(graph()).toBe('s1')
  })
  it('UI-304: forgets a default not chosen yet when the job starts', async () => {
    const { fixture, id } = await mountJob(sampleJobModel()), jobs = fixture.jobDocuments
    await act(async () => { jobs.setFrame(id, { ...jobs.get(id)!.frame, section: 'steps' }); jobs.setStepsView(id, 'flow'); await settled() })
    const { sendTick } = await openRun(fixture, id)
    await watch({ fixture, id }, 1, 1)
    await watch({ fixture, id }, 2, 0)
    const rows = [runRow(24)]
    await sendTick(1, [[0, rows], [1, []]])
    await sendTick(2, [[0, rows], [1, stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])]])
    expect([jobs.flowOverlayOf(id), jobs.flowStep(id)?.key]).toEqual(['last', 's1'])
  })
  it('UI-304: stands on no step while a run turns Live run on and off after a pass of a removed step was picked', async () => {
    const flow = await openFlowRun(), { jobs, id, host, graph, sendTick, fixture } = flow
    await act(async () => { jobs.deleteStepOf(id, 's2'); await settled() })
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][1]!.click(); await settled() })
    const none = async (overlay: string) => {
      expect([jobs.flowOverlayOf(id), graph(), jobs.flowStep(id)]).toEqual([overlay, undefined, undefined])
      await act(async () => { await fixture.commands.execute('agentJob.deleteStep', { tabId: id }, 'keybinding'); await settled() })
      expect(jobs.get(id)?.draft?.steps.steps).toHaveLength(2)
    }
    await none('last')
    await watch(flow, 1, 1)
    await none('live')
    await watch(flow, 2, 0)
    await sendTick(3, [[0, newerRows], [1, newerSteps]])
    await none('last')
  })
  it('UI-304: chooses the default of a run picked in History though the job ran before Flow showed', async () => {
    const flow = await openFlowRun(), { jobs, id, sendTick } = flow
    await act(async () => { jobs.setStepsView(id, 'list'); await settled() })
    await show(flow, 'history')
    await act(async () => { jobs.history.selectRun(id, { job: jobId, instance: 24 }); await settled() })
    await watch(flow, 1, 1)
    await watch(flow, 2, 0)
    await sendTick(3, [[0, newerRows], [1, newerSteps]])
    await show(flow, 'steps')
    await act(async () => { jobs.setStepsView(id, 'flow'); await settled() })
    expect(flow.graph()).toBe('s1')
  })
  it('UI-304: chooses the default of a run picked under Live run though the job ends before its rows are read', async () => {
    const flow = await openFlowRun(), { jobs, id, sendTick } = flow
    await watch(flow, 1, 1)
    await act(async () => { jobs.setFlowOverlay(id, 'last'); jobs.history.selectRun(id, { job: jobId, instance: 24 }); await settled() })
    await watch(flow, 2, 0)
    await sendTick(3, [[0, newerRows], [1, newerSteps]])
    expect(flow.graph()).toBe('s1')
  })
  it('UI-304: selects a removed step a reload brings back under Live run, or after a newer run was followed', async () => {
    for (const under of ['live', 'newer run'] as const) {
      const flow = await openFlowRun(), { jobs, id, host, sendTick, graph } = flow
      await act(async () => { jobs.deleteStepOf(id, 's2'); await settled() })
      await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][1]!.click(); await settled() })
      if (under === 'live') await watch(flow, 1, 1)
      else { await sendTick(3, [[0, newerRows], [1, []]]); await sendTick(4, [[0, newerRows], [1, newerSteps]]) }
      expect(graph()).toBeUndefined()
      await act(async () => { jobs.confirmReload(id); await settled() })
      expect([jobs.flowOverlayOf(id), graph()]).toEqual([under === 'live' ? 'live' : 'last', 's2'])
      if (under === 'live') await watch(flow, 2, 0)
      expect(graph()).toBe('s2')
    }
  })
  it('UI-304: never takes the step that got a removed step\'s number for it, after a save or a reload', async () => {
    for (const read of ['save', 'reload'] as const) {
      const flow = await openFlowRun(), { jobs, id, host, sendTick, fixture, graph } = flow
      // The run failed at step 2 and quit there, so it recorded nothing of step 3.
      const rows = [runRow(24), runRow(14)]
      await sendTick(3, [[0, rows], [1, []]])
      await sendTick(4, [[0, rows], [1, stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])]])
      await act(async () => { jobs.deleteStepOf(id, 's2'); await settled() })
      await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][1]!.click(); await settled() })
      expect(graph()).toBeUndefined()
      const model = sampleJobModel(), left = [model.steps[0]!, { ...model.steps[2]!, id: 2 }]
      fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: { ...model, steps: left }, elapsedMs: 1 } as ActionDescribeResult }))
      fixture.api.executeObjectAction.mockImplementation(async () => ({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } }) as never)
      await act(async () => { if (read === 'save') expect(await jobs.save(id)).toBe(true); else jobs.confirmReload(id); await settled() })
      expect(jobs.get(id)?.draft?.steps.steps.map(step => [step.from, step.name])).toEqual([[1, 'Extract'], [2, 'Load']])
      expect([graph(), jobs.flowStep(id)]).toEqual([undefined, undefined])
    }
  })
  it('UI-304: fills in the selection by its rules', () => {
    const step = (key: string, name: string) => ({ key, name, from: Number(key.slice(1)) }) as AgentStepDraft
    const row = (instance: number, stepId: number, name: string, tone: 'ok' | 'error' = 'ok') => ({ instance, stepId, name, tone, outcome: tone === 'error' ? 'Failed' : 'Succeeded' }) as JobHistoryStep
    const all = [step('s1', 'Extract'), step('s2', 'Transform'), step('s3', 'Load')], rest = [all[0]!, all[2]!]
    const rows = [row(11, 1, 'Extract'), row(12, 2, 'Transform', 'error'), row(13, 3, 'Load')]
    const filled = (selection: object, steps = all, shown?: Parameters<typeof settledSelection>[2]) => JSON.parse(JSON.stringify(settledSelection(selection as StepSelection, steps, shown))) as unknown
    const gone = { step: 's1', goneStep: 'Transform', runPass: 12 }
    // Leaving Run, or opening another run, ends the pick of a removed step.
    expect(filled({ ...gone, ...leaveRun })).toEqual({ step: 's1', runPass: 12 })
    expect(openAnotherRun({ ...gone, stepPicked: true })).toEqual({ stepPicked: undefined, runDefault: true })
    expect(openAnotherRun({ step: 's1', stepPicked: true })).toEqual({})
    // A default whose failed step is gone selects none.
    expect(filled({ step: 's1', runDefault: true }, rest, rows)).toEqual(gone)
    expect(filled({ step: 's1', runDefault: true }, all, rows)).toEqual({ step: 's2', runPass: 12 })
    // Nor does it take the step that has the failed one's id since a save, or a new name.
    expect(filled({ step: 's1', runDefault: true }, [all[0]!, step('s2', 'Shape'), all[2]!], rows)).toEqual(gone)
    expect(filled({ step: 's1', runDefault: true }, all, 'live')).toEqual({ step: 's1' })
    // A step that came back counts as picked, the first step in place of one that is gone does not.
    expect(filled(gone, all)).toEqual({ step: 's2', stepPicked: true, runPass: 12 })
    expect(filled({ step: 's2', stepPicked: true }, rest)).toEqual({ step: 's1' })
    // The chosen pass follows the step, also while its own row is still there.
    expect(filled({ step: 's3', stepPicked: true, runPass: 11 }, all, rows)).toEqual({ step: 's3', stepPicked: true, runPass: 13 })
    // A pass is of the step the graph draws it on, renamed since or not; a removed step's id finds nothing.
    expect(pickPass([all[0]!, step('s2', 'Shape'), all[2]!], rows, rows[1]!)).toMatchObject({ step: 's2', stepPicked: true, runPass: 12, goneStep: undefined })
    expect(filled(gone, [all[0]!, step('s2', 'Load')])).toEqual(gone)
  })
  // Sequences made up from a seed, against the rule in a few lines: what the person does last says which step is selected, a default is answered
  // once, by Run's rows, and nothing else moves the selection. The graph, the list and the commands' step are compared after every event.
  it('UI-304: keeps the rule through made-up sequences of picks, views, runs, reads, deletes and reloads', async () => {
    const seen = new Map<string, number>(), note = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1)
    const names = ['Extract', 'Transform', 'Load']
    for (const seed of [3, 5, 7, 9, 36, 42, 52, 58, 245, 256]) {
      let state = seed * 2654435761 >>> 0
      const random = (below: number) => { state = Math.imul(state ^ state >>> 15, 2246822519) + 1 >>> 0; return ((state ^ state >>> 13) >>> 0) % below }
      const flow = await openFlowRun(), { jobs, id, fixture, host, graph } = flow, trail: string[] = []
      const does = (action: () => unknown) => act(async () => { action(); await settled() })
      const steps = () => jobs.get(id)!.draft!.steps.steps, nameOf = (key: string | undefined) => steps().find(step => step.key === key)?.name
      // A run's Extract is Check once Extract is deleted and Check has its id: no one can tell that from a rename.
      const found = (name: string) => steps().find(step => step.name === name)?.name ?? (name === 'Extract' ? steps().find(step => step.name === 'Check' && step.from === 1)?.name : undefined)
      const runs = [14], rowsOf = (run: number) => stepRowsOf(run, names.map((name, at) => [at + 1, name, at === (run / 10 | 0) % 3 ? 'Failed' : 'Succeeded'] as const))
      const failedOf = (run: number) => run === 14 ? 'Load' : names[(run / 10 | 0) % 3]!
      let watched = 0, read = 2, running = false
      // The rule: the step selected (under a gone pick, the one List would show), the gone pick, whether it was picked, whether a default is awaited.
      let step = 'Load', gone: string | undefined, picked = false, awaited = false
      const pick = (name: string) => { step = name; gone = undefined; picked = true; awaited = false }
      const leave = () => { gone = undefined; awaited = false }
      const open = () => { if (!picked || gone) { picked = false; awaited = true } }
      const flowShows = () => jobs.get(id)!.stepsView === 'flow', overlay = () => flowShows() ? jobs.flowOverlayOf(id) : undefined
      const rowsRead = () => jobs.history.runRows(id)
      const events: Record<string, () => Promise<void>> = {
        pick: async () => { const name = steps()[random(steps().length)]!.name; pick(name); await does(() => jobs.selectStep(id, steps().find(item => item.name === name)!.key)) },
        pass: async () => {
          const all = [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')], removed = all.filter(button => !found(button.textContent!.slice(4)))
          if (!all.length) return
          const buttons = removed.length ? removed : all
          const button = buttons[random(buttons.length)]!, name = button.textContent!.slice(4), own = found(name)
          if (own) pick(own)
          else { gone = name; awaited = false; note('gone') }
          await does(() => button.click())
        },
        list: async () => { if (flowShows()) leave(); await does(() => jobs.setStepsView(id, 'list')) },
        flow: async () => { await does(() => jobs.setStepsView(id, 'flow')) },
        targets: async () => { leave(); await does(() => jobs.setFlowOverlay(id, 'targets')) },
        run: async () => { if (jobs.flowOverlayOf(id) !== 'last') open(); await does(() => jobs.setFlowOverlay(id, 'last')) },
        live: async () => { if (running) leave(); await does(() => jobs.setFlowOverlay(id, 'live')) },
        another: async () => {
          const run = runs[random(runs.length)]!
          if (jobs.history.get(id)?.selected?.instance !== run && jobs.flowOverlayOf(id) === 'last') { open(); note('another') }
          await does(() => jobs.history.selectRun(id, { job: jobId, instance: run }))
        },
        starts: async () => { if (!running) { running = true; await watch(flow, ++watched, 1) } },
        moves: async () => { if (running) await watch(flow, ++watched, 1 + random(3)) },
        ends: async () => { if (running) { running = false; runs.unshift(runs[0]! + 10); await watch(flow, ++watched, 0) } },
        reads: async () => {
          const top = () => runs.map(run => runRow(run)), shown = jobs.history.get(id)?.selected?.instance ?? runs[0]!
          await flow.sendTick(++read, [[0, top()], [1, readable(shown)]])
        },
        delete: async () => {
          if (steps().length < 2) return
          const at = random(steps().length), name = steps()[at]!.name, next = steps().filter(item => item.name !== name)
          if (name === step && !(gone && flowShows())) pick((next[at] ?? next.at(-1)!).name)
          else if (name === step) { step = next[0]!.name; picked = false }
          await does(() => jobs.deleteStepOf(id, steps()[at]!.key))
        },
        reload: async () => {
          const model = sampleJobModel(), order = random(2) ? model.steps : [{ ...model.steps[0]!, name: 'Check' }, ...model.steps]
          fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: { ...model, steps: order.map((item, at) => ({ ...item, id: at + 1 })) }, elapsedMs: 1 } as ActionDescribeResult }))
          if (gone) { step = gone; gone = undefined; picked = !awaited; note('back') }
          else if (!order.some(item => item.name === step)) { step = order[0]!.name; picked = false }
          await does(() => jobs.confirmReload(id))
        }
      }
      const readable = (run: number) => run === 14 ? flow.stepRows : rowsOf(run)
      // Weighed so that Run mostly shows, read, and steps go missing.
      const weights: Record<string, number> = { pass: 2, reads: 6, delete: 3, run: 3, flow: 3, another: 4, reload: 2, starts: 3 }
      const bag = Object.keys(events).flatMap(event => Array.from({ length: weights[event] ?? 1 }, () => event))
      for (let turn = 0; turn < 24; turn++) {
        const event = bag[random(bag.length)]!
        trail.push(event)
        await events[event]!()
        if (awaited && overlay() === 'live') awaited = false
        if (awaited && overlay() === 'last' && rowsRead()) {
          const failed = failedOf(jobs.history.get(id)!.selected!.instance), own = steps().find(step => step.name === failed)?.name
          awaited = false
          note('default')
          if (own) { step = own; gone = undefined } else gone = failed
        }
        const shown = gone && flowShows() ? undefined : step, where = `seed ${seed}: ${trail.join(', ')}`
        expect([jobs.flowStep(id)?.name, jobs.selectedStep(id)?.name], where).toEqual([shown, step])
        const selection = jobs.get(id)!
        expect(!!selection.stepPicked && !!selection.runDefault, where).toBe(false)
        expect([selection.goneStep !== undefined, !!selection.runDefault], where).toEqual([!!gone, awaited])
        if (!flowShows()) continue
        expect(nameOf(graph()), where).toBe(shown)
        if (overlay() === 'last' && rowsRead()) {
          const listed = flow.list()?.slice(4), ran = rowsRead()!.some(row => found(row.name) === step)
          if (gone) expect(listed, where).toBe(rowsRead()!.find(row => row.instance === selection.runPass)?.name)
          else expect(listed && found(listed), where).toBe(ran ? step : undefined)
        }
      }
      cleanups.splice(0).forEach(clean => clean())
    }
    // The seeds reach the rare states (six of them found faults); the tests around hold the rarest by name.
    for (const what of ['gone', 'back', 'another', 'default']) expect(seen.get(what) ?? 0, what).toBeGreaterThan(0)
  }, 60000)
  it('UI-304: marks the pass a retry belongs to when Show in Flow names the retry', async () => {
    const flow = await openFlowRun(), { jobs, id, sendTick, graph, list } = flow
    const rows = [runRow(24), runRow(14)], retried = stepRowsOf(24, [[1, 'Extract', 'Retry'], [1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])
    await sendTick(3, [[0, rows], [1, []]])
    await sendTick(4, [[0, rows], [1, retried]])
    await act(async () => { jobs.history.selectStep(id, 21); jobs.showRunInFlow(id, { job: jobId, instance: 24 }); await settled() })
    expect([jobs.get(id)?.runPass, graph(), list()]).toEqual([21, 's1', '1 · Extract'])
  })
  it('UI-304: finds the selected step after a read by its name and key, then by its id', () => {
    const step = (key: string, name: string, from?: number) => ({ key, name, ...from !== undefined ? { from } : {} }) as AgentStepDraft
    const saved = [{ id: 1, name: 'Extract' }, { id: 2, name: 'Transform' }, { id: 3, name: 'Load' }]
    const cases: readonly (readonly [string, AgentStepDraft, readonly AgentStepDraft[], boolean, string | undefined])[] = [
      ['one of two new steps with one name', step('n2', 'Same'), [step('n1', 'Same'), step('n2', 'Same')], false, 'n2'],
      ['one of two unnamed steps', step('n2', ''), [step('n1', ''), step('n2', '')], false, 'n2'],
      ['renumbered', step('s2', 'Transform', 2), [step('s1', 'Check', 1), step('s2', 'Extract', 2), step('s3', 'Transform', 3)], false, 's3'],
      ['renamed and saved', step('s3', 'Load2', 3), [step('s1', 'Extract', 1), step('s2', 'Load2', 2)], false, 's2'],
      ['names swapped, moved and saved', step('s2', 'Extract', 2), [step('s1', 'Extract', 1), step('s2', 'Transform', 2)], false, 's1'],
      ['renamed, the server\'s steps taken', step('s3', 'Load2', 3), [step('s1', 'Extract', 1), step('s3', 'Load', 3)], false, 's3'],
      ['names swapped, discarded', step('s2', 'Extract', 2), [step('s2', 'Extract', 2), step('s3', 'Transform', 3)], true, 's3'],
      ['renamed by another session', step('s3', 'Load', 3), [step('s1', 'Extract', 1), step('s3', 'Upload', 3)], false, 's3'],
      ['of two names in different case, renumbered', step('s3', 'Transform', 3), [step('s3', 'transform', 3), step('s4', 'Transform', 4)], false, 's4'],
      ['of two names in different case, swapped', step('s3', 'Transform', 3), [step('s2', 'Transform', 2), step('s3', 'transform', 3)], false, 's2'],
      ['written in another case', step('s2', 'Transform', 2), [step('s1', 'Extract', 1), step('s4', 'TRANSFORM', 4)], false, 's4'],
      ['deleted, another step at its number', step('s2', 'Transform', 2), [step('s1', 'Extract', 1), step('s2', 'Load', 2)], false, undefined]
    ]
    expect(cases.map(([name, selected, steps, discarded]) => [name, stepAfterRead(selected, saved, steps, discarded)])).toEqual(cases.map(item => [item[0], item[4]]))
  })
  it('UI-304: gives a job without a run no default that its first run would bring', async () => {
    const { fixture, id } = await mountJob(sampleJobModel()), jobs = fixture.jobDocuments
    await act(async () => { jobs.setFrame(id, { ...jobs.get(id)!.frame, section: 'steps' }); jobs.setStepsView(id, 'flow'); await settled() })
    const { sendTick, runRows, stepRows } = await openRun(fixture, id)
    await sendTick(1, [[0, []], [1, []]])
    await sendTick(2, [[0, runRows], [1, []]])
    await sendTick(3, [[0, runRows], [1, stepRows]])
    expect(jobs.flowStep(id)?.key).toBe('s1')
  })
  it('UI-304: leaves the row chosen in History to History, unless Open in History names one', async () => {
    const flow = await openFlowRun(), { jobs, id, host } = flow
    await show(flow, 'history')
    await act(async () => { jobs.history.selectStep(id, 11); await settled() })
    await show(flow, 'steps')
    await act(async () => { jobs.selectStep(id, 's2'); await settled() })
    await show(flow, 'history')
    expect(jobs.history.get(id)?.step).toBe(11)
    await show(flow, 'steps')
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Open in History')!.click(); await settled() })
    expect(jobs.history.get(id)?.step).toBe(12)
  })
  it('UI-304: selects a removed step again once a reload or a link brings it back', async () => {
    for (const back of ['reload', 'link'] as const) {
      const { jobs, id, host, graph } = await openFlowRun()
      await act(async () => { jobs.deleteStepOf(id, 's2'); await settled() })
      await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][1]!.click(); await settled() })
      expect([graph(), jobs.flowStep(id)]).toEqual([undefined, undefined])
      await act(async () => { if (back === 'reload') jobs.confirmReload(id); else jobs.openJob('c1', 'Nightly', 'steps', 'Load'); await settled() })
      expect(jobs.flowStep(id)?.name).toBe(back === 'reload' ? 'Transform' : 'Load')
      expect(graph()).toBe(jobs.flowStep(id)?.key)
    }
  })

  it('UI-304: stands on no step after a pass of a step the job no longer has was picked, until another is', async () => {
    const { jobs, id, host, sendTick, graph, list, fixture } = await openFlowRun()
    await act(async () => { jobs.selectStep(id, 's2'); await settled() })
    const rows = [runRow(24), runRow(14)], old = stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [7, 'Gone', 'Failed']])
    await sendTick(3, [[0, rows], [1, []]])
    await sendTick(4, [[0, rows], [1, old]])
    // The failed step's pass is not Transform's, so none is chosen by itself.
    expect([graph(), list()]).toEqual(['s2', undefined])
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')].at(-1)!.click(); await settled() })
    expect([graph(), list()]).toEqual([undefined, expect.stringContaining('Gone')])
    await sendTick(5, [[0, [runRow(34), ...rows]], [1, []]])
    await sendTick(6, [[0, [runRow(34), ...rows]], [1, stepRowsOf(34, [[1, 'Extract', 'Failed']])]])
    expect(graph()).toBeUndefined()
    await act(async () => { await fixture.commands.execute('agentJob.deleteStep', { tabId: id }, 'keybinding'); await settled() })
    expect(jobs.get(id)?.draft?.steps.steps).toHaveLength(3)
    await act(async () => { jobs.selectStep(id, 's2'); await settled() })
    expect(graph()).toBe('s2')
  })

  it('UI-304: keeps a picked step whose rename was discarded by a reload', async () => {
    const { jobs, id, graph } = await openFlowRun()
    await act(async () => { jobs.selectStep(id, 's2'); jobs.updateStep(id, 's2', { name: 'Shape' }); await settled() })
    await act(async () => { jobs.confirmReload(id); await settled() })
    expect([graph(), jobs.selectedStep(id)?.name]).toEqual(['s2', 'Transform'])
  })

  it('UI-304: says that a step did not run rather than showing another step\'s message, also after the next sample', async () => {
    const { host, sendTick, graph, list } = await openFlowRun()
    const rows = [runRow(24), runRow(14)], short = stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])
    await sendTick(3, [[0, rows], [1, []]])
    await sendTick(4, [[0, rows], [1, short]])
    for (const tick of [5, 6]) {
      expect([graph(), list()]).toEqual(['s3', undefined])
      expect(host.querySelector('[aria-label="Step 3 message"]')?.textContent).toContain('This step did not run in this run')
      expect(host.querySelector('.agent-job-history-message-text')).toBeNull()
      await sendTick(tick, [[0, rows], [1, short]])
    }
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][0]!.click(); await settled() })
    expect([graph(), list()]).toEqual(['s1', '1 · Extract'])
  })

  it('UI-304: starts a run without a failed step on the graph\'s step in both', async () => {
    const { jobs, id, sendTick, graph, list } = await openFlowRun()
    const rows = [runRow(24, 'Succeeded'), runRow(14)], good = stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Succeeded'], [3, 'Load', 'Succeeded']])
    await act(async () => { jobs.selectStep(id, 's2'); await settled() })
    await sendTick(3, [[0, rows], [1, []]])
    await sendTick(4, [[0, rows], [1, good]])
    expect([graph(), list()]).toEqual(['s2', '2 · Transform'])
  })

  it('UI-331: caps the label column width on Job Properties, FactGrid, document sections and Schedules', () => {
    const rules = stylesheetRules()
    const col = (selector: string) => rules.filter(r => !r.at.length && r.selector === selector).flatMap(r => r.declarations).find(d => d.property === 'grid-template-columns')?.value
    expect(col('.inspector-pane-flow .property-field')).toBe('minmax(156px, min(28%, 220px)) minmax(0, 1fr)')
    expect(col('.fact-grid')).toBe('minmax(156px, min(28%, 220px)) minmax(0, 1fr)')
    expect(col(':where(.document-sections) .property-field')).toBe('minmax(156px, min(28%, 220px)) minmax(0, 360px)')
    expect(col('.agent-job-schedules-main .property-field')).toBe('minmax(156px, min(28%, 220px)) minmax(0, 1fr)')
  })
})
