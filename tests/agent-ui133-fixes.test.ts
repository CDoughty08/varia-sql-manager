// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import { agentHistoryProbe } from '../src/shared/agent/history'
import { stepText } from '../src/shared/agent/steps'
import { liveProbes } from '../src/shared/live/catalog'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { AgentServicePage } from '../src/renderer/src/dialogs/pages/AgentPages'
import { agentDialogText } from '../src/renderer/src/dialogs/agent-dialogs'
import type { OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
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
    expect(fixture.jobDocuments.history.get(id)?.step).toBe(12)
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
  const newerRows = [runRow(24), runRow(14)], newerSteps = stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Succeeded'], [3, 'Load', 'Failed']])

  it('UI-304: never moves the docked editor to another step as Run follows a newer run', async () => {
    const { jobs, id, sendTick, graph, list, editing } = await openFlowRun()
    expect([graph(), list()]).toEqual(['s3', '3 · Load'])
    // The run moved the graph, not the step an editor would open on.
    expect(jobs.selectedStep(id)?.key).toBe('s1')
    await act(async () => { jobs.openStepEditor(id, 's2'); await settled() })
    expect(editing()).toBe('Step 2: Transform')
    await sendTick(3, [[0, newerRows], [1, []]])
    await sendTick(4, [[0, newerRows], [1, newerSteps]])
    expect(jobs.history.get(id)).toMatchObject({ selected: { instance: 24 }, step: 23 })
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

  it('UI-304: runs the step commands on the step Run shows, and holds it while a newer run is read', async () => {
    const { jobs, id, sendTick, graph, list } = await openFlowRun()
    expect(jobs.flowStep(id)?.key).toBe('s3')
    await act(async () => { jobs.selectStep(id, 's2'); await settled() })
    expect([graph(), list()]).toEqual(['s2', '2 · Transform'])
    await sendTick(3, [[0, newerRows], [1, []]])
    expect(graph()).toBe('s2')
    await sendTick(4, [[0, newerRows], [1, newerSteps]])
    expect([graph(), list(), jobs.selectedStep(id)?.key]).toEqual(['s3', '3 · Load', 's2'])
    // Back to Steps, the graph is where the person left it.
    await act(async () => { jobs.setFlowOverlay(id, 'targets'); await settled() })
    expect([graph(), jobs.flowStep(id)?.key]).toEqual(['s2', 's2'])
  })

  it('UI-304: says that a step did not run rather than showing another step\'s message, also after the next sample', async () => {
    const { jobs, id, host, sendTick, graph, list } = await openFlowRun()
    const rows = [runRow(24), runRow(14)], short = stepRowsOf(24, [[1, 'Extract', 'Succeeded'], [2, 'Transform', 'Failed']])
    await sendTick(3, [[0, rows], [1, []]])
    await sendTick(4, [[0, rows], [1, short]])
    expect([graph(), list()]).toEqual(['s2', '2 · Transform'])
    await act(async () => { jobs.selectStep(id, 's3'); await settled() })
    for (const tick of [5, 6]) {
      expect([graph(), list()]).toEqual(['s3', undefined])
      expect(host.querySelector('[aria-label="Step 3 message"]')?.textContent).toContain('This step did not run in this run')
      expect(host.querySelector('.agent-job-history-message-text')).toBeNull()
      await sendTick(tick, [[0, rows], [1, short]])
    }
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.agent-flow-passes button')][0]!.click(); await settled() })
    expect([graph(), list(), jobs.history.get(id)?.wanted]).toEqual(['s1', '1 · Extract', undefined])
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
