// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { emptyDraft } from '../src/renderer/src/results/pivot'
import PivotPanel from '../src/renderer/src/results/PivotPanel'
import type { TabResults } from '../src/renderer/src/results/ResultsService'
import { computed } from './fixtures/css-cascade'
import { ScriptButton } from '../src/renderer/src/dialogs/ObjectDialog'
import { ColumnFilterPopover, resultsFilterSource } from '../src/renderer/src/results/ColumnFilterPopover'
import { gesturesFor } from '../src/renderer/src/core/gestures'
import { mount, styleOf, themedWorkbench } from './fixtures/mounted-workbench'

it('gives the pivot, column filter and object dialog controls the shared height', async () => {
  const pivotState = { tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: emptyDraft, running: false } }, info: new Map() }
  const pivot = { subscribe: () => () => {}, getSnapshot: () => pivotState, canPivot: () => true, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
  const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => undefined }
  const complete = { state: 'complete' }, handle = { getSnapshot: () => complete }
  const descriptor = { kind: 'rows', rowsStored: 3, columns: [{ name: 'Region', dataType: 'nvarchar(10)', wire: 'text', nullable: true }] }
  const tab = { sets: [{ key: 'e1', number: 1, descriptor, handle, label: 'Result 1' }] } as unknown as TabResults
  const { workbench } = themedWorkbench()
  const column = { name: 'Region', rows: 3 }
  const list = { generation: 1, resultId: 1, snapshotId: 1, column: 0, summary: { snapshotId: 1, rows: 0, complete: true, nulls: 0, distinct: 0, approximate: false, checked: 0, nullsChecked: true },
    read: async () => ({ total: 0, offset: 0, values: [], checked: 0, nullsChecked: true }), tick: async () => undefined, close: async () => undefined }
  const values = { columnValues: async () => list, applyColumnFilter: () => true, sortOf: () => undefined }
  const surfaces = [
    mount(PivotPanel, { tabId: 't', tab }, { ...workbench, pivot, results } as unknown as Workbench),
    mount(ScriptButton, { disabled: false, onScript: () => {} }, workbench),
    mount(ColumnFilterPopover, { source: resultsFilterSource(values as never, 't', 'e1'), columnName: column.name, target: { column: 0, anchor: new DOMRect(0, 0, 300, 20) }, filtered: false, grid: document.body, onClose: () => {} } as never,
      { ...workbench, results: values, gestures: gesturesFor('win32') } as unknown as Workbench)
  ]
  for (const surface of surfaces) await surface.render()
  const scopes: Element[] = [...surfaces.slice(0, 2).map(surface => surface.host), document.querySelector('form[role="dialog"]')!]
  for (const scope of scopes) {
    const controls = [...scope.querySelectorAll('select, button.ui-button, button[type="submit"]')]
    expect(controls.length).toBeGreaterThan(1)
    for (const control of controls) {
      const style = styleOf(control), name = control.getAttribute('aria-label') ?? control.textContent
      expect(style.get(control.matches('select') ? 'height' : 'min-height'), name!).toBe('var(--ui-control-height)')
      expect(style.get('--ui-control-height'), name!).toBe('var(--varia-control)')
      // Taller words or padding would push a control past the shared height.
      expect(style.get('line-height'), name!).toBe('var(--varia-line-sm)')
    }
  }
})

it('lines up the Log File Viewer\'s filter strip and toolbar', () => {
  const strip = computed(['div', '.lfv-rail-top']), tools = computed(['div', '.lfv-tools'])
  expect(strip.get('padding')).toBe(tools.get('padding'))
})
