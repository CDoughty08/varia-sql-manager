import { describe, expect, it } from 'vitest'
import { stylesheetRules } from './fixtures/css-rules'
import { buildMenuModel, contextMenuIds } from '../src/shared/commands/menus'
import { fitFold, foldWords, moreIsTabStop, toolbarFolds } from '../src/renderer/src/results/ResultsToolbar'
import { jobText, progressPosition } from '../src/renderer/src/results/OutputPane'
import { argsFor, menuForTarget } from '../src/renderer/src/menus/targets'

describe('results toolbar in a narrow pane', () => {
  it('folds as little as fits, in a fixed order, and all of it when nothing fits', () => {
    // A toolbar that overflows until three folds are applied settles on three; one that never overflows on none.
    expect(fitFold(fold => fold < 3)).toBe(3)
    expect(fitFold(() => false)).toBe(0)
    expect(fitFold(() => true)).toBe(toolbarFolds.length)
    // Tabs gives way first, being also in the ⋯ and Window menus; the Show group last.
    expect(toolbarFolds).toEqual(['layout', 'tight', 'view', 'sort', 'space', 'show'])
    expect(foldWords(0)).toBe('')
    expect(foldWords(3)).toBe('layout tight view')
    // White space holds the toolbar's Tab stop; once it folds away, ⋯ takes the stop, so the toolbar stays reachable.
    expect(toolbarFolds.map((_, fold) => moreIsTabStop(fold + 1))).toEqual([false, false, false, false, true, true])
    expect(moreIsTabStop(0)).toBe(false)
  })
  it('keeps every tool in reach from the ⋯ menu, Show Results as Tabs first, acting on the toolbar\'s query', () => {
    expect(contextMenuIds).toContain('output.tools')
    expect(menuForTarget.resultsTools).toBe('output.tools')
    expect(argsFor({ kind: 'resultsTools', tabId: 't1' })).toEqual({ tabId: 't1' })
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const items = buildMenuModel('output.tools', platform).map(entry => entry.kind === 'command' ? entry.id : entry.kind === 'separator' ? '-' : entry.kind)
      expect(items).toEqual([
        'output.toggleResultsTabs', 'output.goToResult', '-', 'output.pivot', 'output.compare', 'output.pinBaseline', 'output.transpose', 'output.transposeChooseHeaders', 'output.loadIntoMemory', 'output.loadSample', 'output.columnPicker', '-',
        'output.toggleCellPreview', 'output.toggleCellPreviewLeft', 'output.toggleColumnProfile', 'output.toggleProfileSelectedColumns', 'output.toggleProfileLeft', 'output.toggleRowSize', '-', 'output.showSpaces', 'output.showAllWhitespace', 'output.sortTextByChars', 'output.sortTextByBytes', '-',
        // A comparison's toolbar controls, shown while the focused grid is a comparison.
        'output.compareMatch', 'output.compareChangesOnly', 'output.compareOneRow', 'output.compareExactText', 'output.compareSwapSides', 'output.compareGoToOld', 'output.compareGoToNew', 'output.saveResultsAs', 'output.compareNextDifference', 'output.comparePreviousDifference', '-', 'output.exportAllExcel', 'bigquery.saveResultsToTable', '-', 'output.closeResults'
      ])
    }
  })
  it('keeps the progress popover by the trigger and inside its own window in a narrow split', () => {
    const progress = stylesheetRules().find(rule => rule.selector === '.output-progress')
    expect(progress?.declarations).toEqual(expect.arrayContaining([
      { property: 'width', value: 'max-content' }, { property: 'max-width', value: 'min(480px, calc(100vw - 16px))' }
    ]))
    const view = { innerWidth: 1024, innerHeight: 800 }, popup = { width: 480, height: 61 }
    expect(progressPosition({ right: 595, bottom: 572 }, popup, view)).toEqual({ left: 115, top: 574 })
    // A long file name makes the popover wider than the left group. Its left edge must stay inset.
    expect(progressPosition({ right: 184, bottom: 572 }, popup, view)).toEqual({ left: 4, top: 574 })
    expect(progressPosition({ right: 1023, bottom: 780 }, popup, view)).toEqual({ left: 540, top: 735 })
  })
  it("keeps a job's progress apart from its name, so a long name never hides it", () => {
    const job = { jobId: 'j', kind: 'copy', entry: 'e', label: 'x'.repeat(128), rowsDone: 37, rowsTotal: 100, startedAt: 0, visible: true } as const
    expect(jobText(job)).toEqual({ what: `Copying ${'x'.repeat(128)}…`, done: '37% (37 of 100 rows)' })
    expect(jobText({ ...job, kind: 'save', fileName: 'w1.csv' }).what).toBe('Saving w1.csv…')
  })
})
