import { describe, expect, it } from 'vitest'
import { stylesheetRules } from './fixtures/css-rules'
import { motion, reducedMotion, reducedMotionRoot } from '../src/shared/theme/metrics'
import { buildMenuModel, contextMenuIds } from '../src/shared/commands/menus'
import { fitFold, foldWords, headersFit, headersLeast, moreIsTabStop, summaryKeeps, toolbarFolds } from '../src/renderer/src/results/ResultsToolbar'
import { jobText, progressPosition } from '../src/renderer/src/results/OutputPane'
import { evaluateWhen } from '../src/shared/commands/when'
import { menuMargin } from '../src/renderer/src/menus/geometry'
import { argsFor, menuForTarget } from '../src/renderer/src/menus/targets'

describe('results toolbar in a narrow pane', () => {
  it('folds as little as fits, in a fixed order, and all of it when nothing fits', () => {
    // A toolbar that overflows until three folds are applied settles on three; one that never overflows on none.
    expect(fitFold(fold => fold < 3)).toBe(3)
    expect(fitFold(() => false)).toBe(0)
    expect(fitFold(() => true)).toBe(toolbarFolds.length)
    // Export gives way first, then Tabs, both being in the ⋯ menu; the Show group last.
    expect(toolbarFolds).toEqual(['export', 'layout', 'tight', 'view', 'sort', 'space', 'show'])
    expect(foldWords(0)).toBe('')
    expect(foldWords(3)).toBe('export layout tight')
    // White space holds the toolbar's Tab stop; once it folds away, ⋯ takes the stop, so the toolbar stays reachable.
    expect(toolbarFolds.map((_, fold) => moreIsTabStop(fold + 1))).toEqual([false, false, false, false, false, true, true])
    expect(moreIsTabStop(0)).toBe(false)
  })
  it('gives Headers the room there is without tightening the tools before it or folding Transposed away', () => {
    const tight = toolbarFolds.indexOf('tight') + 1
    // Whole where it fits, Export and Tabs making way for it.
    expect(headersFit(0, [140, 170, 200], 139)).toEqual({ fold: 0, width: 139 })
    expect(headersFit(0, [100, 130, 160], 139)).toEqual({ fold: 2, width: 139 })
    // Then cut short, then left to ⋯, in which case nothing folds for it.
    expect(headersFit(1, [-20, 74, 104], 139)).toEqual({ fold: 2, width: 104 })
    expect(headersFit(1, [-70, 24, headersLeast - 1], 139)).toEqual({ fold: 1, width: 0 })
    // A toolbar already tight, or tighter, stays as it is.
    expect(headersFit(tight, [300], 135)).toEqual({ fold: tight, width: 135 })
    expect(headersFit(tight, [100], 135)).toEqual({ fold: tight, width: 100 })
    expect(headersFit(tight + 1, [-5], 135)).toEqual({ fold: tight + 1, width: 0 })
  })
  it('keeps every tool in reach from the ⋯ menu, Results as Tabs first, acting on the toolbar\'s query', () => {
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
  it('fits the grid menu below the title bar of the smallest window', () => {
    const value = (selector: string, property: string) => stylesheetRules().filter(rule => rule.at.length === 0 && rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)!.value
    const px = (text: string) => text.split(' ').map(part => parseFloat(part))
    const row = px(value('.menu-item', 'height'))[0], [above, , below] = px(value('.menu-separator', 'margin')), rule = px(value('.menu-separator', 'height'))[0], [padding] = px(value('.menu', 'padding'))
    // Every item a table's grid can show at once; those of live grids and Messages never join them.
    const state = { outputView: 'grid', outputGridTransposable: true, outputGridBare: false, resultsGridTransposed: false }
    for (const platform of ['win32', 'linux'] as const) for (const resultsGridTransposed of [false, true]) {
      const items = buildMenuModel('output.context', platform).filter(item => item.kind === 'separator' || !('when' in item) || !item.when || evaluateWhen(item.when, { ...state, resultsGridTransposed }))
      const model = items.filter((item, index) => item.kind !== 'separator' || index > 0 && items[index - 1].kind !== 'separator' && index < items.length - 1)
      const separators = model.filter(item => item.kind === 'separator').length
      const height = (model.length - separators) * row + separators * (above + rule + below) + 2 * padding
      expect(model.length - separators).toBeGreaterThan(20)
      // 700 px high, a 35 px title bar whose buttons the menu stays clear of, and its margin above and below.
      expect(height).toBeLessThanOrEqual(700 - 35 - 3 * menuMargin)
    }
  })
  it('keeps the outcome and its rows while a group is left to fold, and drops whole facts from the end', () => {
    const rules = stylesheetRules().filter(rule => rule.at.length === 0)
    const value = (selector: string, property: string) => rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value
    const beside = '.output-toolbar:has(.results-toolbar) > .output-status', notice = '.output-toolbar:has(.results-toolbar) > .job-notice'
    // The text it needs, drawn unseen, sizes it in any font; what is shown lies over that without a width of its own.
    const [grow, shrink, basis] = value(beside, 'flex')!.split(' ')
    expect([grow, basis]).toEqual(['1', 'max-content'])
    expect([value('.run-status::before', 'content'), value('.run-status::after', 'content'), value('.run-status::before, .run-status::after', 'visibility')]).toEqual(['attr(data-room)', 'attr(data-room-rows)', 'hidden'])
    expect([value('.run-summary', 'position'), value('.run-summary', 'container')]).toEqual(['absolute', 'output-summary / inline-size'])
    // The tools fold to leave it that room (availableWidth); only what comes and goes beside it, or the last fold, takes it, down to its icon.
    expect(toolbarFolds.at(-1)).toBe('show')
    expect(value(beside, 'min-width')).toBe('var(--varia-glyph-sm)')
    // It gives way before a notice, and that before the search box, which then shrinks too: neither pushes the output's buttons out of the pane.
    expect(Number(shrink)).toBeGreaterThanOrEqual(1e6)
    expect(Number(value(notice, 'flex-shrink'))).toBeGreaterThanOrEqual(1e3)
    expect(Number(value(notice, 'flex-shrink'))).toBeLessThan(Number(shrink))
    expect([value('.results-toolbar', 'min-width'), value('.results-toolbar[data-fold~="show"]', 'min-width'), value('.results-toolbar[data-fold~="show"] .results-search', 'min-width')]).toEqual(['0', undefined, '0'])
    // A tool's label may take the facts' room, but never leaves the outcome as its icon alone.
    const icon = stylesheetRules().filter(rule => rule.at.some(at => at.includes('output-summary'))).flatMap(rule => rule.at)
    expect(new Set(icon)).toEqual(new Set([`@container output-summary (width < ${summaryKeeps}px)`]))
    // A fact that does not fit wraps below the one line drawn.
    expect([value('.run-summary', 'flex-wrap'), value('.run-summary', 'height'), value('.output-status', 'overflow')]).toEqual(['wrap', 'var(--varia-line-xs)', 'hidden'])
    expect(value('.run-outcome > strong', 'text-overflow')).toBe('ellipsis')
  })
  it('leaves the output tabs as wide beside folded results tools as without them, so choosing another view moves none', () => {
    const tabs = stylesheetRules().filter(rule => rule.selector.includes('.output-views'))
    expect(tabs.filter(rule => rule.selector.includes('data-fold')).map(rule => rule.selector)).toEqual([])
    expect(tabs.find(rule => rule.selector === '.output-views button')?.declarations.find(item => item.property === 'padding')?.value).toBe('0 6px')
  })
  it('reserves the second toolbar row below 730 px and keeps the outcome beside the views', () => {
    const sheet = stylesheetRules()
    const rules = sheet.filter(rule => rule.at.includes('@container results-panel (width < 730px)'))
    const value = (selector: string, property: string) => rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value
    // A right-hand pane can be narrower than its document. Only a split below the editor divides the height.
    const split = sheet.find(rule => rule.at.includes('@container query-document (width < 730px)') && rule.selector === '.query-split')
    const height = value('.output-panel > .output-toolbar', 'height')
    expect(height).toBe('calc(2 * var(--varia-bar))')
    expect(split?.declarations).toContainEqual({ property: '--output-min', value: height })
    expect(value('.output-toolbar > .results-toolbar', 'grid-area')).toBe('2 / 1 / auto / -1')
    const status = '.output-panel > .output-toolbar:has(> .results-toolbar) > .output-status'
    expect([value('.output-toolbar > .output-views', 'grid-area'), value(status, 'grid-area'), value('.output-toolbar > .output-tools', 'grid-area')]).toEqual(['1 / 1', '1 / 2', '1 / 3'])
    // The views take what their names need; the outcome never gets less than its icon.
    expect(value('.output-panel > .output-toolbar', 'grid-template-columns')).toBe('minmax(0, max-content) minmax(var(--varia-glyph-sm), 1fr) auto')
    // Without the tools it has the whole second row, not a cut place above an empty row.
    expect(value('.output-panel > .output-toolbar > .output-status', 'grid-area')).toBe('2 / 1 / auto / -1')
    // The views have one place whichever is chosen, and none is sized by being chosen or by the results tools, so choosing one moves no tab.
    const views = rules.filter(rule => rule.selector.includes('.output-views'))
    expect(views.filter(rule => /results-toolbar|aria-selected|\.active/.test(rule.selector)).map(rule => rule.selector)).toEqual([])
    expect(views.filter(rule => rule.declarations.some(item => item.property === 'grid-area')).map(rule => rule.selector)).toEqual(['.output-toolbar > .output-views'])
    expect(value('.output-toolbar > .output-views [data-output-tab="results"]', 'flex-shrink')).toBe('0')
    // Nor do the tight tools add a gap between the rows, which would lift the tabs.
    expect(stylesheetRules().filter(rule => rule.selector.startsWith('.output-toolbar:has(> .results-toolbar')).flatMap(rule => rule.declarations).filter(item => item.property === 'gap' || item.property === 'row-gap')).toEqual([])
    expect(rules.filter(rule => rule.selector.includes('.output-status') && rule.declarations.some(item => item.property === 'display' && item.value === 'none'))).toEqual([])
  })
  it('gives a pinned, sorted, sorting or filtered header its name first, clear of its buttons, and the selected result its facts before the tabs', () => {
    const rules = stylesheetRules().filter(rule => rule.at.length === 0)
    const value = (selector: string, property: string) => rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value
    // Text and numeric headers and a transposed grid's names alike, pinned or not.
    const marked = ':has(> :is(.rg-cs.on, .rg-cs.busy, .rg-cf.on))', shown = `.rg-ch${marked}, .rg-rn${marked}`, header = `:is(.rg-ch.is-pinned, :is(.rg-ch, .rg-rn)${marked})`
    expect(value(`.rg-ch.is-pinned, ${shown}`, 'display')).toBe('flex')
    // The type stays on the name's baseline, as in every other header, with the pin, arrow and funnel centered beside them.
    expect(value(`.rg-ch.is-pinned, ${shown}`, 'align-items')).toBe('baseline')
    expect([value('.rg-cp', 'align-self'), value('.rg-cp', 'flex')]).toEqual(['center', 'none'])
    // A pin that would leave a sorted column's name no letter gives it its room, all at once.
    expect(value('.rg-ch:has(> :is(.rg-cs.on, .rg-cs.busy)) > .rg-cp', 'width')).toMatch(/^clamp\(0px, \(100% - \d+px\) \* 999, 16px\)$/)
    // In flow, the arrow and funnel take room from the text instead of lying over it, where no ellipsis could show.
    const buttons = ['.rg-cs.on', '.rg-cs.busy', ':is(.rg-cs.on, .rg-cs.busy) + .rg-cf', '.rg-cf.on'].map(button => `:is(.rg-ch, .rg-rn) > ${button}`).join(', ')
    expect([value(buttons, 'position'), value(buttons, 'flex'), value(buttons, 'align-self')]).toEqual(['static', 'none', 'flex-start'])
    expect(value(`${header} > .rg-cn, ${header} > .rg-ct`, 'text-overflow')).toBe('ellipsis')
    // Any weight that is not far greater takes a fraction of a pixel from the other, which already ends it in an ellipsis.
    expect(Number(value(`${header} > .rg-ct`, 'flex-shrink'))).toBeGreaterThanOrEqual(1e6)
    expect(Number(value('.rt-strip', 'flex')?.split(' ')[1])).toBeGreaterThanOrEqual(1e6)
    expect(value('.rt-inline-right', 'flex')).toBe('0 1 auto')
    expect(value('.rt-results', 'gap')).toBe('2px')
    expect(value('.rt-results:has(> .rt-overflow + .rt-inline-right)', '--rt-inline-gap')).toBe('var(--varia-space-2)')
    expect(value('.rt-overflow + .rt-inline-right', 'margin-left')).toBe('var(--rt-inline-gap)')
    // The tab owns the hover, leaving the selected tab's top line and the Close button clear.
    expect(value('.rt-tab:not([data-selected]):hover', 'background')).toBe('var(--varia-button-secondaryHoverBackground)')
    expect(value('.rt-tab > [role="tab"]:hover:not(:disabled)', 'background')).toBe('transparent')
    expect(value('.rt-tab > .rt-close:hover:not(:disabled)', 'background')).toBe('var(--varia-toolbar-hoverBackground)')
    // A selected comparison's tab stays whole (ResultsTabs sets its room) while the overflow button and its filters have
    // theirs. There the facts give way before the filters' words, all at once.
    expect(value('.rt-strip', 'min-width')).toBe('max(min(40%, var(--varia-resultTab)), min(var(--rt-selected-room, 0px), 100% - var(--rt-beside)))')
    // Room is kept only for what is there: a row without filters leaves theirs to the tab, before any fact.
    expect(['.rt-results', '.rt-results:has(> .rt-overflow)', '.rt-results:has(.rs-filters)'].map(selector => value(selector, '--rt-beside'))).toEqual(['4px', 'calc(60px + var(--rt-inline-gap, 0px))', 'calc(140px + var(--rt-inline-gap, 0px))'])
    // In a strip narrower than that its name is cut, clear of the fade on each side with more tabs, and not its Close button.
    const chosen = '.rt-tab[data-comparison][data-selected]'
    expect([chosen, `${chosen}:not(:only-child)`, `${chosen}:not(:first-child, :last-child)`].map(selector => value(selector, 'max-width'))).toEqual(['100%', 'calc(100% - var(--varia-space-4))', 'calc(100% - 2 * var(--varia-space-4))'])
    expect([value('.rt-tab > [role="tab"]', 'min-width'), value('.rt-tab .rt-name', 'text-overflow'), value('.rt-tab > [role="tab"] > .codicon, .rt-tab > .rt-close', 'flex')]).toEqual(['0', 'ellipsis', 'none'])
    expect(value('.rt-inline-right .rs-filters', 'flex')).toBe('0 1 auto')
    expect(Number(value('.rt-inline-right > .result-about > .rt-facts', 'flex-shrink'))).toBeGreaterThanOrEqual(1e6)
    // A name and a filter's words can end in an ellipsis, so they give way before the facts, which are whole or not there.
    for (const selector of ['.rs-caption-toggle[data-named]', '.rs-filters']) expect(Number(value(selector, 'flex')?.split(' ')[1]), selector).toBeGreaterThanOrEqual(1e6)
    expect(['.rs-caption-facts', '.rt-facts'].map(selector => value(selector, 'flex'))).toEqual(['1 1 auto', '1 1 auto'])
    // The filters start from their least width and grow into free room, so their words give way before a result's name, which only a full row cuts.
    expect(['width', 'flex', 'max-width', '--rs-filters-least'].map(property => value('.rs-filters', property))).toEqual([
      'calc-size(max-content, min(size, var(--rs-filters-least)))', '1e6 1e6 auto', 'max-content', 'calc(var(--rs-filter-places) * 12ch)'])
    // Each keeps its Remove button and a letter or two. All of them together leave the facts room for the row count this result has, or none if it would not fit.
    expect([value('.rs-filters', 'min-width'), value('.rs-filter', 'min-width')]).toEqual([
      'calc-size(max-content, min(size, 100%, max(min(var(--rs-filters-least), 100% - var(--rs-rows-room)), (var(--rs-rows-room) - max(100% - min(size, var(--rs-filters-least)), min(50%, 100% - 11ch))) * 999)))', 'calc-size(max-content, min(size, 11ch))'])
    expect(value('.rs-filters', '--rs-rows-room')).toBe('calc(var(--rs-rows-length) * 0.9ch + var(--varia-space-2))')
    // A folded row reserves space for the counts and keeps the same filter sizing as a full row.
    const folded = '.rt-root[data-fold="one"]'
    expect(value(folded + ' > .rt-views > .result-about', 'contain-intrinsic-inline-size')).toBe('32ch')
    expect(value(folded + ' .rt-facts', 'display')).not.toBe('none')
    expect(value(folded + ' .rs-filters', '--rs-rows-room')).toBeUndefined()
    expect(value(folded + ' .rs-filters', 'width')).toBeUndefined()
    // They and the facts are cut off together, so their least width never pushes the buttons after them out of the row.
    expect(['flex', 'min-width', 'overflow'].map(property => value('.result-about', property))).toEqual(['1 1 auto', '0', 'hidden'])
    // The batch is the last fact, so it goes after the filters' words and before the others.
    expect(value('.rs-caption-batch', 'flex')).toBe('0 1e6 auto')
    // Beside the tabs the count stays against Save when the column count is left out.
    expect(value('.rt-inline-right .rt-facts', 'justify-content')).toBe('flex-end')
  })
  it('never cuts a result\'s row count: a fact without room wraps below the one line drawn, the first one too', () => {
    const rules = stylesheetRules()
    const value = (selector: string, property: string) => rules.filter(rule => rule.at.length === 0 && rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value
    expect(['display', 'flex-wrap', 'height', 'overflow', 'white-space'].map(property => value('.result-facts', property))).toEqual(['flex', 'wrap', 'var(--varia-line-xs)', 'hidden', 'pre'])
    // An item on the first line that takes no width, so that even the first fact has something to wrap after.
    expect([value('.result-facts::before', 'content'), value('.result-facts::before', 'height')]).toEqual(["''", 'var(--varia-line-xs)'])
    // A named result's number comes before its rows but goes first, all at once, where the two do not fit.
    expect(['flex', 'max-width', 'overflow'].map(property => value('.result-number', property))).toEqual(['none', 'calc((100% - var(--rs-lead-length) * 0.9ch - var(--varia-space-2)) * 999)', 'hidden'])
    // The gap after the facts goes with the last of them, so none is left where no fact is drawn.
    expect([value('.result-about', 'gap'), value('.result-about > .result-facts:not(:last-child) > span', 'margin-right')]).toEqual([undefined, 'var(--varia-space-2)'])
    expect(rules.filter(rule => /\.(result|rt|rs-caption)-facts/.test(rule.selector) && rule.declarations.some(item => item.property === 'text-overflow'))).toEqual([])
  })
  it('colors a refused click for a moment under reduced motion too, which zeroes the durations it is otherwise timed by', () => {
    const rules = stylesheetRules()
    const reduced = rules.find(rule => rule.selector === `${reducedMotionRoot} .output-tools > button[data-pulse]`)?.declarations
    const duration = reduced?.find(item => item.property === 'animation-duration')?.value ?? ''
    const tokens = [...duration.matchAll(/--varia-motion-(\w+)/g)].map(match => match[1])
    expect(tokens).toHaveLength(1)
    expect(Object.keys(motion)).toContain(tokens[0])
    expect(reducedMotion).not.toContain(tokens[0])
    expect(reduced?.find(item => item.property === 'animation-timing-function')?.value).toBe('step-end')
  })
  it('shows that click in the high contrast colors too, and gives an idle funnel no room in a narrow header', () => {
    const rules = stylesheetRules()
    const pulse = rules.find(rule => rule.selector === '.output-tools > button[data-pulse]' && rule.at.some(at => at.includes('forced-colors: active')))?.declarations
    expect(pulse).toEqual(expect.arrayContaining([
      { property: '--op-refused', value: 'Highlight' }, { property: '--op-refused-text', value: 'HighlightText' }, { property: 'forced-color-adjust', value: 'none' }
    ]))
    expect(rules.find(rule => rule.at.length === 0 && rule.selector === '.rg-ch.narrow .rg-cf:not(.on)')?.declarations).toEqual([{ property: 'display', value: 'none' }])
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
  it('holds the room of the search text, its count and the clear button, and of two-digit counts, whatever they show', () => {
    const value = (selector: string, property: string) => stylesheetRules().filter(rule => rule.at.length === 0 && rule.selector === selector).flatMap(rule => rule.declarations).findLast(item => item.property === property)?.value
    // Only the unseen placeholder sizes the box: what is shown lies over it.
    expect(value('.results-search-entry', 'position')).toBe('absolute')
    expect(value('.results-search-field::after', 'min-width')).toMatch(/px$/)
    // The text keeps eight characters before the count, which gives way after it.
    expect(value('.results-search input', 'min-width')).toBe('calc-size(min-content, clamp(24px, size, 8ch))')
    expect(value('.results-search input', 'field-sizing')).toBe('content')
    expect(value('.output-views .badge', 'min-width')).toContain('2ch')
    for (const selector of ['.output-views .badge[data-empty], .output-views .output-tab-room']) expect(value(selector, 'visibility')).toBe('hidden')
    // The column filter's list has one height, and its messages take none.
    expect(value('.column-filter-body', 'flex')).toMatch(/^0 1 \d+px$/)
    expect(value('.column-filter-empty', 'position')).toBe('absolute')
  })
  it('keeps a dimmed header opaque and marks clipped grid text, numbers and names only once', () => {
    const rules = stylesheetRules()
    const fades = rules.filter(rule => /\.(rg-ch|rg-rn)\.dim/.test(rule.selector) && rule.declarations.some(item => item.property === 'opacity')).flatMap(rule => rule.selector.split(/,\s*(?![^(]*\))/)).filter(selector => selector.includes('.dim') && !selector.includes('is-dim'))
    expect(fades.length).toBeGreaterThan(1)
    for (const selector of fades) expect(selector).toMatch(/\.dim > /)
    for (const part of ['.rg-c', '.rg-old', '.rg-new', '.rg-ch', ".rg[data-orientation='transposed'] .rg-rn"]) {
      expect(rules.some(rule => rule.selector.split(/,\s*/).includes(part) && rule.declarations.some(item => item.property === 'text-overflow' && item.value === 'ellipsis')), part).toBe(true)
    }
    const value = (selector: string, property: string) => rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).includes(selector)).flatMap(rule => rule.declarations).find(item => item.property === property)?.value
    expect(value('.rg-c.is-num', 'text-align')).toBe('right')
    expect(value('.rg-c.is-trunc', 'text-overflow')).toBe('clip')
    expect(value('.rg-c.is-trunc > .rg-new', 'text-overflow')).toBe('clip')
    expect(value('.rg-row.tone-changed .rg-c.is-chg:has(.rg-old)', 'container')).toBe('grid-change / inline-size')
    const narrow = rules.find(rule => rule.at.includes('@container grid-change (width < 3em)') && rule.selector === '.rg-old, .rg-arrow')
    expect(narrow?.declarations).toContainEqual({ property: 'display', value: 'none' })
    expect(value('.rg-c.is-trunc::after', 'content')).toContain('…')
  })
  it("keeps a job's progress apart from its name, so a long name never hides it", () => {
    const job = { jobId: 'j', kind: 'copy', entry: 'e', label: 'x'.repeat(128), rowsDone: 37, rowsTotal: 100, startedAt: 0, visible: true } as const
    expect(jobText(job)).toEqual({ what: `Copying ${'x'.repeat(128)}…`, done: '37% (37 of 100 rows)' })
    expect(jobText({ ...job, kind: 'save', fileName: 'w1.csv' }).what).toBe('Saving w1.csv…')
  })
})
