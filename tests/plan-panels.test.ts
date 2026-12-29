// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { operatorDiagnosticsSchema, planDocumentSchema, planNodeSchema } from '../src/shared/plans'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import PlanComparison from '../src/renderer/src/plans/PlanComparison'
import { PlanProperties } from '../src/renderer/src/plans/PlanProperties'
import RetainedPlans from '../src/renderer/src/plans/RetainedPlans'
import type { PlanExecutionContext, PlanOutcome, SnapshotSource } from '../src/renderer/src/plans/RetainedPlansService'
import { computed } from './fixtures/css-cascade'
import { mount, themedWorkbench } from './fixtures/mounted-workbench'

const sampleContext: PlanExecutionContext = {
  executionId: 'exec-1', tabId: 'tab-1', name: 'Query.sql', connectionId: 'c1', server: 'sql01', database: 'master',
  sql: 'SELECT 1', startLine: 1, sqlScope: 'document', startedAt: 1000, includeActualPlan: true, includeLivePlan: false
}
const sampleOutcome: PlanOutcome = { status: 'completed', endedAt: 1100, spid: 52, login: 'sa' }
const planSource = (key: string): SnapshotSource => ({
  key, label: key, captureType: 'actual', batchNumber: 1, iteration: 1, read: async () => ({ text: '<ShowPlanXML/>' })
})

it('asks at the button before clearing pinned plan snapshots, and keeps the focus in the toolbar', async () => {
  const { fixture, workbench } = themedWorkbench()
  await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('s1'), planSource('s2')])
  const entries = fixture.retainedPlans.getSnapshot().entries
  fixture.retainedPlans.pin(entries[0]!.id, true)
  const view = mount(RetainedPlans, { active: false }, workbench)
  await view.render()

  // A button that reads Unpin while the snapshot is pinned is not a pressed toggle as well.
  const pin = () => view.host.querySelector('[aria-label="Pin snapshot"], [aria-label="Unpin snapshot"]')!, before = pin().getAttribute('aria-label')
  for (const name of [before === 'Pin snapshot' ? 'Unpin snapshot' : 'Pin snapshot', before]) {
    await act(async () => { (pin() as HTMLButtonElement).click() })
    expect([pin().getAttribute('aria-label'), pin().hasAttribute('aria-pressed')]).toEqual([name, false])
  }

  const clearAllBtn = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Clear all snapshots')!
  expect(clearAllBtn.getAttribute('aria-haspopup')).toBe('dialog')
  await act(async () => { clearAllBtn.click() })

  // Snapshot list stays intact until confirmed; alertdialog focuses Cancel as safe answer.
  expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(2)
  const dialog = document.querySelector('[role="alertdialog"][aria-label="Clear all snapshots"]')!
  expect(dialog).not.toBeNull()
  expect(dialog.textContent).toContain('1 pinned plan')
  const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Cancel')!
  expect(cancelBtn.hasAttribute('data-autofocus')).toBe(true)

  // Cancelling leaves entries intact.
  await act(async () => { cancelBtn.click() })
  expect(document.querySelector('[role="alertdialog"][aria-label="Clear all snapshots"]')).toBeNull()
  expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(2)

  // Confirming clears all snapshots and focuses Compare plans instead of dropping focus to body.
  await act(async () => { clearAllBtn.click() })
  const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === 'Clear all snapshots')!
  await act(async () => { confirmBtn.click() })
  expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(0)
  const compareBtn = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Compare plans')!
  expect(document.activeElement).toBe(compareBtn)

  // Without pinned snapshots, Clear all snapshots clears immediately without a dialog and moves focus to Compare plans.
  await act(async () => { await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('s3')]) })
  await view.render()
  const clearAllUnpinned = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Clear all snapshots')!
  expect(clearAllUnpinned.getAttribute('aria-haspopup')).toBeNull()
  await act(async () => { clearAllUnpinned.click() })
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(0)
  expect(document.activeElement).toBe(compareBtn)
})

it('draws the plan comparison toggles pressed and Compare selected plans as the primary action, in forced colors too', async () => {
  const { fixture, workbench } = themedWorkbench()
  await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('a'), planSource('b')])
  fixture.planHistory.beginComparison()
  const view = mount(PlanComparison, { active: false, close: () => {} }, workbench)
  await view.render()

  const buttons = [...view.host.querySelectorAll<HTMLButtonElement>('.comparison-controls button')]
  const compare = buttons.find(b => b.textContent === 'Compare selected plans')!
  const differences = buttons.find(b => b.textContent === 'Differences')!
  const pairing = buttons.find(b => b.textContent === 'Pairing list')!

  expect(compare.classList.contains('ui-button')).toBe(true)
  expect(compare.classList.contains('primary')).toBe(true)
  expect(differences.classList.contains('ui-button')).toBe(true)
  expect(pairing.classList.contains('ui-button')).toBe(true)

  const offStyle = computed(['button', '.ui-button'])
  const onStyle = computed(['button', '.ui-button', '[aria-pressed="true"]'])
  const onHoverStyle = computed(['button', '.ui-button', '[aria-pressed="true"]', ':hover', ':not(:disabled)', ':not([aria-disabled="true"])'])
  expect(onStyle.get('background-color')).toBe('var(--varia-list-activeSelectionBackground)')
  expect(onHoverStyle.get('background-color')).toBe('var(--varia-list-activeSelectionBackground)')
  expect(onStyle.get('background-color')).not.toBe(offStyle.get('background-color'))

  // Forced-colors: enabled pressed uses Highlight/HighlightText, focused adds a HighlightText ring, disabled uses GrayText.
  const hcEnabled = computed(['button', '.ui-button', '[aria-pressed="true"]', ':not(:disabled)', ':not([aria-disabled="true"])'], true)
  expect(hcEnabled.get('forced-color-adjust')).toBe('none')
  expect(hcEnabled.get('background-color')).toBe('Highlight')
  expect(hcEnabled.get('color')).toBe('HighlightText')
  expect(hcEnabled.get('border-color')).toBe('Highlight')

  const hcFocused = computed(['button', '.ui-button', '[aria-pressed="true"]', ':not(:disabled)', ':not([aria-disabled="true"])', ':focus-visible'], true)
  expect(hcFocused.get('outline-color')).toBe('2px solid HighlightText')
  expect(hcFocused.get('outline-offset')).toBe('-3px')

  for (const disabledToken of [':disabled', '[aria-disabled="true"]']) {
    const hcDisabled = computed(['button', '.ui-button', '[aria-pressed="true"]', disabledToken], true)
    expect(hcDisabled.get('opacity'), disabledToken).toBe('1 !important')
    expect(hcDisabled.get('color'), disabledToken).toBe('GrayText !important')
    expect(hcDisabled.get('background-color'), disabledToken).toBe('Canvas !important')
    expect(hcDisabled.get('border-color'), disabledToken).toBe('GrayText !important')
  }
})

it('lists each thread value once and says None for what the plan lists none of', () => {
  const diag = operatorDiagnosticsSchema.parse({
    estimatedExecutions: 1, parallel: false, estimatedExecutionMode: 'Row',
    predicates: [], outputColumns: [], warnings: [], spills: [],
    threads: [{
      thread: 0, rows: 1000, rowsRead: 1000, executions: 1, cpuMs: 5, elapsedMs: 12, executionMode: 'Row',
      properties: [
        { name: 'Thread', value: '0' },
        { name: 'ActualRows', value: '1000' },
        { name: 'ActualRowsRead', value: '1000' },
        { name: 'ActualExecutions', value: '1' },
        { name: 'ActualCPUms', value: '5' },
        { name: 'ActualElapsedms', value: '12' },
        { name: 'ActualExecutionMode', value: 'Row' },
        { name: 'ActualLogicalReads', value: '42' }
      ]
    }],
    runtimeDetailsAvailable: true
  })
  const sortNode = planNodeSchema.parse({
    id: 'n1', nodeId: '1', physicalOp: 'Sort', logicalOp: 'Sort', object: '',
    estimatedRows: 1000, actualRows: 1000, cpuMs: 5, elapsedMs: 12, executions: 1,
    warnings: [], properties: [{ name: 'ActualRows', value: '1000' }], diagnostics: diag
  })
  const stmt = planDocumentSchema.parse({
    version: '1.6', build: '', notices: [],
    statements: [{ id: 's1', text: 'SELECT 1', type: 'SELECT', warnings: [], nodes: [sortNode], diagnostics: { degreeOfParallelism: 1, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [] } }]
  }).statements[0]
  const html = renderToStaticMarkup(createElement(WorkbenchProvider, {
    workbench: { menuTargets: { register() {} } } as unknown as Workbench,
    children: createElement(PlanProperties, { statement: { ...stmt, sourceKey: 's1' }, node: sortNode })
  }))

  expect(html).toContain('Thread runtime (1 entry)')
  expect(html).not.toContain('1 retained entries')
  expect(html).not.toContain('<dt>Object</dt>')
  expect(html).toContain('Predicates (0)</span></summary><p>None.</p>')
  expect(html).toContain('Output columns (0)</span></summary><p>None.</p>')
  expect(html).toContain('Parameters (0)</span></summary><p>None.</p>')

  // Thread section omits duplicate raw attributes but preserves non-friendly XML attributes (ActualLogicalReads).
  const threadSlice = html.slice(html.indexOf('Thread 0 · entry 1'), html.indexOf('Operator properties'))
  expect(threadSlice).toContain('<dt>Rows</dt><dd>1,000</dd>')
  expect(threadSlice).not.toContain('<dt>ActualRows</dt>')
  expect(threadSlice).not.toContain('<dt>ActualElapsedms</dt>')
  expect(threadSlice).toContain('<dt>ActualLogicalReads</dt><dd>42</dd>')
  // Operator properties still keeps the raw list.
  expect(html.slice(html.indexOf('Operator properties'))).toContain('<dt>ActualRows</dt><dd>1000</dd>')
})

/** The properties of one Sort in a plan: what an empty list under a heading says. */
function emptySection(title: string, node: object = {}, statement: object = {}): string | undefined {
  const diagnostics = operatorDiagnosticsSchema.parse({ estimatedExecutions: 1, parallel: false, estimatedExecutionMode: 'Row', predicates: [], outputColumns: [], warnings: [], spills: [], threads: [], runtimeDetailsAvailable: true })
  const sort = planNodeSchema.parse({ id: 'n1', nodeId: '1', physicalOp: 'Sort', logicalOp: 'Sort', object: '', warnings: [], properties: [], diagnostics, ...node })
  const owner = planDocumentSchema.parse({ version: '1.6', build: '', notices: [], statements: [{ id: 's1', text: 'SELECT 1', type: 'SELECT', warnings: [], nodes: [sort],
    diagnostics: { degreeOfParallelism: 1, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [] }, ...'detailsShortened' in statement ? { detailsShortened: true } : {} }] }).statements[0]
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: { menuTargets: { register() {} } } as unknown as Workbench,
    children: createElement(PlanProperties, { statement: { ...owner, sourceKey: 's1', ...statement }, node: sort }) }))
  return [...host.querySelectorAll('details')].find(section => section.querySelector('summary')!.textContent!.startsWith(title))!.querySelector('p')!.textContent!
}

it('says that a shortened plan kept none, not that it has none', () => {
  for (const title of ['Predicates', 'Output columns', 'Operator warning details']) {
    expect(emptySection(title), title).toBe('None.')
    expect(emptySection(title, { detailsShortened: true }), title).toMatch(/^None kept\..*XML source/)
  }
  expect(emptySection('Spill details', { actualRows: 5, detailsShortened: true })).toMatch(/^None kept\./)
  for (const title of ['Statement warning details', 'Parameters', 'Missing indexes']) {
    expect(emptySection(title, { detailsShortened: true }), title).toBe('None.')
    expect(emptySection(title, {}, { detailsShortened: true }), title).toMatch(/^None kept\..*XML source/)
  }
})

it('says None for spills only where the plan recorded a run', () => {
  expect(emptySection('Spill details', { actualRows: 5 })).toBe('None.')
  expect(emptySection('Spill details')).toMatch(/^Unavailable/)
  // A live operator has counters, but its spills are not read.
  expect(emptySection('Spill details', { actualRows: 5 }, { partial: true })).toMatch(/^Unavailable/)
})

it('wraps long names in the plan properties and the deadlock lock matrix', () => {
  for (const part of ['strong', 'li', 'dd']) expect(computed([part], false, [['.plan-inspector']]).get('overflow-wrap'), part).toBe('anywhere')
  const resource = computed(['.deadlock-matrix-link'], false, [['.deadlock-matrix'], ['td', ':last-child']])
  expect([resource.get('white-space'), resource.get('overflow-wrap')]).toEqual(['normal', 'anywhere'])
})
