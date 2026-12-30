import { globSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { outcomeChartColor, outcomePattern } from '../src/renderer/src/agent/JobHistory'
import { deadlockSystemColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import { contrast, deltaEOK, hexColor } from '../src/shared/theme/color'
import { spaceScale } from '../src/shared/theme/metrics'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { compare, computed, selectorAlternatives, selectorParts, selectorPath, specificity, withNegations } from './fixtures/css-cascade'
import { cssRules, stylesheetRules } from './fixtures/css-rules'

const rules = [...stylesheetRules(), ...cssRules(readFileSync('src/renderer/src/ssis-studio/properties/ssis-properties.css', 'utf8'))]
const base = rules.filter(({ at }) => !at.length)
const allRules = globSync('src/renderer/src/**/*.css').flatMap(file => cssRules(readFileSync(file, 'utf8')))
/** The value a selector's own rules give a property outside at-rules, the last one winning. */
const value = (selector: string, property: string) => base.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
/** The class names the source gives a <button>. */
const buttons = new Set([...globSync('src/renderer/src/**/*.tsx').map(file => readFileSync(file, 'utf8')).join('\n').matchAll(/<button\b(?:[^>]|=>)*?className=(?:"([^"]+)"|\{((?:[^{}]|\{[^{}]*\})+)\})/g)].flatMap(match => (match[1] ?? match[2]!).match(/[a-zA-Z][\w-]+/g) ?? []))

describe('shared control styles', () => {
  it('keeps the open or focused menu highlighted under the pointer and dims unavailable shortcuts in forced colours', () => {
    for (const state of [['.active', '[aria-expanded="true"]'], ['[data-menubar-focused]'], [':focus-visible']]) {
      const title = computed(['button', ...state, ':hover', ':not(:disabled)'], true, [['.title-bar-menus']])
      expect([title.get('background-color'), title.get('color')], state.join('')).toEqual(['Highlight', 'HighlightText'])
    }
    expect(computed(['.menu-keybinding'], true, [['.menu-item', '[aria-disabled="true"]']]).get('color')).toBe('GrayText')
  })
  it('uses borders for thin separators at fractional scale and keeps the memory gap when editor facts are absent', () => {
    for (const part of ['toolbar-divider', 'query-bar-sep', 'query-connection-divider', 'results-divider', 'results-search-sep',
      'memory-status::before', 'title-bar-switcher-sep', 'ssis-bar-sep', 'ssis-hud-sep', 'ssis-toolbar-sep']) {
      expect(value('.' + part, 'width'), part).toBe('0')
      expect(value('.' + part, 'border-left'), part).toMatch(/^1px solid /)
    }
    expect(value('.editor-status:empty + .memory-status::before', 'visibility')).toBe('hidden')
    expect(value('.title-bar-menus + .workspace-switcher', 'margin-left')).toBe('var(--varia-space-2)')
  })
  it('aligns the result panel headers with the tabs and pane footers with Object Explorer', () => {
    expect(value('.profile-head', 'height')).toBe(value('.rt-results', 'height'))
    expect(value('.explorer-footer', 'height')).toBe('calc(20px + 2 * var(--varia-space-1) + 1px)')
    expect(value('.ssis-props-footer', 'height')).toBe('29px')
    expect(value('.messages-strip-toggle', 'height')).toBe('28px')
    expect(value('.messages-strip', 'border-top')).toMatch(/^1px solid /)
  })
  it('keeps the label of an accent-filled button readable under the pointer', () => {
    // The shared button hover sets its own fill and text, so a rule that changes only the fill, or that loses to it, mixes the two.
    const generic = 'button:hover:not(:disabled)', filled = allRules.filter(({ selector, declarations }) => selector !== generic && declarations.some(({ property, value }) => /^background(?:-color)?$/.test(property) && value === 'var(--varia-button-hoverBackground)'))
    expect(filled.length).toBeGreaterThan(4)
    expect(filled.filter(({ declarations }) => declarations.filter(({ property }) => property === 'color').at(-1)?.value !== 'var(--varia-button-foreground)').map(({ selector }) => selector)).toEqual([])
    expect(filled.flatMap(({ selector }) => selectorAlternatives(selector)).filter(selector => compare(specificity(selector), specificity(generic)) < 0)).toEqual([])
  })
  it('keeps the panels beside the grids still: their bars take the same room whatever they say, and a title gives way before its facts', () => {
    expect([value('.cell-preview-facts', 'height'), value('.cell-preview-facts', 'flex'), value('.cell-preview-facts', 'container')]).toEqual(['20px', '1 1 260px', 'cell-preview-facts / inline-size'])
    expect(value('.cell-preview-lang', 'width')).toBe('112px')
    expect([value('.profile-line', 'height'), value('.profile-line', 'flex-shrink'), value('.profile-line', 'white-space')]).toEqual(['24px', '0', 'nowrap'])
    expect([value('.profile-head > .profile-title', 'flex'), value('.profile-facts', 'flex')]).toEqual(['0 1e5 auto', '1 1 auto'])
    // Never to nothing, which would leave its gap before a long result name.
    expect([value('.profile-head > .profile-title', 'min-width'), value('.profile-head > .profile-title', 'text-overflow')]).toEqual(['calc-size(max-content, min(size, 9ch))', 'ellipsis'])
    expect(value('.results-panel-overlay .profile-head > .profile-title', 'margin-right')).toBe('6px')
    // Below these widths the title goes, so the facts beside it have the room.
    expect(rules.filter(({ at }) => at.some(rule => rule.startsWith('@container profile-head'))).map(({ at, selector, declarations }) => [at.join(), selector, ...declarations.map(item => `${item.property}: ${item.value}`)])).toEqual([
      ['@container profile-head (max-width: 230px)', '.column-profile .profile-title', 'display: none'],
      ['@container profile-head (max-width: 300px)', '.cell-preview-panel .profile-title', 'display: none']
    ])
    expect([value('.multi-target-head', 'grid-template-columns'), value('.multi-target-tags', 'grid-column')]).toEqual(['auto minmax(0, 1fr) auto', '1 / -1'])
  })
  it('keeps an extended property\'s bin level with its name and value, whose cell has room for a line under it', () => {
    const cells = base.filter(({ selector }) => selector.startsWith('.properties-extended') && / td(?![\w-])/.test(selector)).flatMap(({ selector, declarations }) => declarations.filter(item => item.property === 'vertical-align').map(item => [selector, item.value]))
    expect(cells).toEqual([['.properties-extended .object-dialog-grid td', 'top']])
    // As tall as the fields beside it, the bin and Restore alike.
    const button = base.find(rule => rule.selector === '.properties-extended .object-dialog-grid td > button')?.declarations
    expect(button?.find(item => item.property === 'height')?.value).toBe('var(--varia-control)')
  })
  it('sets the servers of the Disconnect question apart, and keeps what belongs to one together', () => {
    const value = (selector: string, property: string) => base.find(rule => rule.selector === selector)?.declarations.find(item => item.property === property)?.value
    expect([value('.disconnect-servers > li + li', 'margin-top'), value('.disconnect-servers p', 'margin')]).toEqual(['var(--varia-space-3)', 'var(--varia-space-1) 0 0'])
  })
  it('keeps the red border of a field with an error under the pointer', () => {
    // Any field's hover outranks one class and [aria-invalid], so it leaves fields with an error alone.
    const hovers = base.filter(({ selector, declarations }) => /^(?:select|input|textarea\.property-input|\.new-database-cell):hover/.test(selector) && declarations.some(item => item.property === 'border-color'))
      .flatMap(({ selector }) => selectorAlternatives(selector)).filter(selector => selector.includes(':hover'))
    expect(hovers).toHaveLength(4)
    for (const selector of hovers) expect(selector).toContain('[aria-invalid="true"]')
  })
  it('shows Find\'s match count at Cell Preview\'s default width, by the class names Monaco has', () => {
    expect(value('.cell-preview-editor .monaco-editor .find-widget.reduced-find-widget:not(.narrow-find-widget) .matchesCount', 'display')).toBe('flex')
    const widget = readFileSync('node_modules/monaco-editor/esm/vs/editor/contrib/find/browser/findWidget.js', 'utf8')
    for (const name of ['reduced-find-widget', 'narrow-find-widget', 'matchesCount']) expect(widget, name).toContain(`'${name}'`)
    // The room create-editor.ts makes for the box.
    expect(widget).toContain('const FIND_INPUT_AREA_HEIGHT = 33;')
  })
  it('swaps Build Pivot and Cancel without a fade, colors only the strip\'s error count, and keeps monospace to the job\'s ID', () => {
    // One element turns from one into the other under the pointer, so the shared hover fade would carry the first one's fill.
    expect(value('.pivot-foot > button:hover:not(:disabled)', 'transition')).toBe('none')
    expect([value('.messages-strip-errors', 'color'), value('.messages-strip-facts', 'color')]).toEqual(['var(--varia-errorForeground)', undefined])
    expect([value('.bq-job-id', 'font-family'), value('.bq-job-id-value', 'font-family')]).toEqual([undefined, 'var(--varia-font-mono)'])
  })
  it('marks a server with a small square, apart from the next, and shows every mark or none', () => {
    const marks = '.tab-swatch, .multi-swatch, .multi-target-swatch, .cross-engine-chip-dot, .multi-exec-target-dot'
    expect([value(marks, 'width'), value(marks, 'height'), value(marks, 'border-radius')]).toEqual(['8px', '8px', '2px'])
    expect(value('.tab-swatch-stack, .multi-swatch-stack', 'gap')).toBe('var(--varia-space-0)')
    // Another rule could round a mark, or hide one of a row in a narrow tab, which would then count its servers wrongly.
    const single = /\.(?:tab-swatch|multi-swatch|multi-target-swatch|cross-engine-chip-dot|multi-exec-target-dot)(?![\w-])/
    expect(allRules.filter(({ selector, declarations }) => single.test(selector) && selector !== marks && declarations.some(({ property }) => /^(?:display|visibility|opacity|border-radius|width|height)$/.test(property))).map(({ selector }) => selector)).toEqual([])
  })
  it('folds Cell Preview\'s chips to their icons in a narrow panel', () => {
    const narrow = rules.filter(({ at }) => at.join() === '@container cell-preview-facts (max-width: 320px)')
    expect(narrow.find(({ selector }) => selector === '.cell-preview-chip-label')?.declarations).toEqual([{ property: 'display', value: 'none' }])
    expect(narrow.map(({ selector }) => selector)).toContain('.state-chip-trigger.cell-preview-chip')
  })
  it('cuts a long name in Query History, so one connection cannot push the filters or Error details out of the row', () => {
    const target = '.qh-detail-target > :where(strong), .qh-detail-target > :where(span)', names = `.qh-filter-select, ${target}`
    expect([value(names, 'max-width'), value('.qh-filter-select', 'text-overflow'), value(target, 'text-overflow'), value(target, 'overflow')]).toEqual(['160px', 'ellipsis', 'ellipsis', 'hidden'])
  })
  it('gives the list and button of Client Statistics the shared control height', () => {
    const pane = readFileSync('src/renderer/src/statistics/ClientStatisticsPane.tsx', 'utf8')
    expect(pane).toContain('<select className="ui-field" aria-label="Statistics execution"')
    expect(pane).toMatch(/<button type="button" className="ui-button"[^\n]*Reset Statistics/)
    expect(base.filter(({ selector }) => /\.client-statistics-tools.*(?:select|button)/.test(selector))).toEqual([])
  })
  it('sets the base text size on the document and gives text areas the font and box of the other inputs', () => {
    expect(value('body', 'font-size')).toBe('var(--varia-size-sm)')
    // Prose for reading is a step larger than the controls.
    expect(value('.help-home, .help-intro, .help-prose', 'font-size')).toBe('var(--varia-size-md)')
    // Activity Monitor's filter keeps its width, whatever the text size.
    expect(['flex', 'min-width', 'max-width'].map(property => value('.activity-filter-box', property))).toEqual(['1 1 160px', '160px', '320px'])
    expect(value('button, input, select, textarea', 'font')).toBe('inherit')
    expect(value('select, input, textarea.property-input', 'background')).toBe('var(--varia-input-background)')
    // A second rule would bring back a text area that differs from the fields beside it.
    const own = base.filter(({ selector }) => /textarea\.property-input|\.agent-(?:job|proxy)-description/.test(selector) && !selector.startsWith('select'))
    expect(own.flatMap(({ selector, declarations }) => declarations.filter(({ property }) => /^(?:font|background|border|color)/.test(property)).map(({ property }) => `${selector} ${property}`))).toEqual([])
    // A text area's rows set its height, which the height of the other inputs would cut to a single line.
    expect([value('textarea.property-input', 'height'), value('textarea.property-input', 'resize')]).toEqual(['auto', 'vertical'])
    expect(own.filter(({ selector, declarations }) => selector !== 'textarea.property-input' && declarations.some(({ property }) => property === 'height')).map(({ selector }) => selector)).toEqual([])
  })

  it('keeps the fill of the open workspace\'s tab under the pointer, and fills the bell\'s count only while the notifications are hidden', () => {
    // The hover fill of every button outranks a single class, so the open tab's rule names its hover too, in forced colors as well.
    const open = rules.filter(({ selector }) => selector === '.workspace-switch-btn.active, button.workspace-switch-btn.active:hover:not(:disabled)')
    expect(open.map(({ at, declarations }) => [at.length, declarations.find(({ property }) => property === 'background')?.value])).toEqual([[0, 'var(--varia-list-activeSelectionBackground)'], [1, 'Highlight']])
    expect(specificity('button.workspace-switch-btn.active:hover:not(:disabled)')).toEqual([0, 4, 1])
    expect(base.some(({ selector }) => selector === '.workspace-switch-btn:hover:not(:disabled, .active)')).toBe(true)
    const badge = '.notification-bell[aria-pressed="false"] .notification-bell-count'
    expect([value('.notification-bell-count', 'background'), value(badge, 'background')]).toEqual([undefined, 'var(--varia-badge-background)'])
    // Only colors change, so the bell keeps its size.
    expect(rules.filter(({ selector }) => selector === badge).flatMap(({ at, declarations }) => declarations.map(({ property }) => [at.length, property]))).toEqual([[0, 'background'], [0, 'color'], [1, 'background'], [1, 'color'], [1, 'forced-color-adjust']])
  })

  it('folds the title bar\'s toolbar with and without the workspace switcher, and the status bar before anything pushes the memory figure and the bell out', () => {
    const folds = rules.flatMap(({ selector, at, declarations }) => {
      const width = at.map(rule => /^@container title-bar \(max-width: (\d+)px\)$/.exec(rule)?.[1]).find(Boolean), part = / \.title-bar-actions (\[data-fold="[12]"\]|> \.header-toolbar)$/.exec(selector)?.[1]
      return width && part && !selector.includes('.title-bar[data-platform="darwin"]') && declarations.some(({ property, value }) => property === 'display' && value === 'none') ? [[selector.includes('[data-has-switcher]') ? 'with' : 'without', part, Number(width)] as const] : []
    })
    const widths = (kind: string) => ['[data-fold="1"]', '[data-fold="2"]', '> .header-toolbar'].map(part => folds.find(fold => fold[0] === kind && fold[1] === part)?.[2] ?? 0)
    // What the menus, the search box and the buttons still shown need beside each other, without and with the switcher.
    for (const [kind, needs] of [['without', [479, 414, 358]], ['with', [707, 642, 442]]] as const) widths(kind).forEach((width, index) => expect(width, `${kind} ${index}`).toBeGreaterThanOrEqual(needs[index]!))
    // macOS has no menus there: its document's name goes first, then the same buttons, then the ends of the workspaces' names.
    const mac = rules.flatMap(({ selector, at, declarations }) => {
      const width = at.map(rule => /^@container title-bar \(max-width: (\d+)px\)$/.exec(rule)?.[1]).find(Boolean), part = /^\.title-bar\[data-platform="darwin"\].* (\.title-bar-caption|\[data-fold="[12]"\]|\.workspace-switch-name > \.tab-label)$/.exec(selector)?.[1]
      return width && part && declarations.some(({ property, value }) => property === 'display' && value === 'none' || property === 'position' && value === 'absolute') ? [[part, Number(width)] as const] : []
    })
    expect(mac.map(([part]) => part)).toEqual(['.title-bar-caption', '[data-fold="1"]', '[data-fold="2"]', '.workspace-switch-name > .tab-label'])
    for (const [index, need] of [483, 459, 394, 338].entries()) expect(mac[index]![1], mac[index]![0]).toBeGreaterThanOrEqual(need)
    // The marks of the workspaces' tabs, which say that something runs, stay in the narrowest bar.
    const hidden = rules.filter(({ selector, at, declarations }) => /workspace-switch|title-bar-left/.test(selector) && at.some(rule => rule.startsWith('@container title-bar')) && declarations.some(({ property, value }) => property === 'display' && value === 'none')).map(({ selector }) => selector).join('\n')
    expect(hidden).toContain('.workspace-switch-count')
    expect(hidden).not.toMatch(/data-icon|\.icon|\.codicon|status-dot/)
    // The connection's facts give way first, then the editor's, whose end is cut; what comes after them never shrinks.
    const shrink = ['.query-status', '.editor-status'].map(part => Number(value(`.status-bar > ${part}`, 'flex-shrink')))
    expect(shrink[0]).toBeGreaterThan(1000 * shrink[1]!)
    expect([shrink[1], value('.status-bar > .editor-status', 'min-width'), value('.status-bar > .editor-status', 'overflow'), value('.status-bar > :not(.status-scripting)', 'flex-shrink')]).toEqual([1, '0', 'hidden', '0'])
    // In SSIS Studio the solution's name goes first, then its trust state and the host, all cut inside their own segment.
    const segment = '.status-bar > .ssis-status-segment'
    expect(['flex-shrink', 'min-width', 'overflow'].map(property => value(segment, property))).toEqual(['1', '0', 'hidden'])
    expect([value('.status-bar > .ssis-status-solution', 'flex-shrink'), value('.ssis-status-solution-name', 'flex-shrink'), value('.ssis-status-text, .ssis-status-solution-name', 'text-overflow')]).toEqual(['100000', '100000', 'ellipsis'])
  })

  it('cuts the title of a squeezed SSIS Studio panel before the buttons beside it', () => {
    for (const title of ['.pane-title', '.ssis-variables-dock .ssis-dock-title-group > .ssis-dock-title:last-child']) expect([value(title, 'overflow'), value(title, 'text-overflow')], title).toEqual(['hidden', 'ellipsis'])
    // A flex item keeps its text's width unless told otherwise.
    expect([value('.pane-title', 'min-width'), value('.ssis-props-header-lines', 'min-width'), value('.ssis-variables-dock .ssis-dock-title-group > .ssis-dock-title:last-child', 'min-width')]).toEqual(['0', '0', '0'])
    // Under a tab that names the panel its header's title goes, and keeps its room so that no button moves.
    const tabbed = ':is(.popout-window, .dock-pane[data-pane-tabbed])'
    expect(value(`${tabbed} .pane-header > .pane-title`, 'visibility')).toBe('hidden')
    expect(value(`${tabbed} .ssis-props-header-lines > .pane-title`, 'display')).toBe('none')
  })

  it('gives the buttons of a squeezed Solution Explorer a row of their own, so its search box keeps room for text', () => {
    expect([value('.ssis-explorer-filter-row', 'flex-wrap'), value('.ssis-explorer-filter-row', 'height'), value('.ssis-explorer-filter-row', 'min-height')]).toEqual(['wrap', undefined, '36px'])
    expect(parseInt(value('.ssis-explorer-search', 'min-width')!)).toBeGreaterThanOrEqual(72)
    // In the narrowest one the four buttons shrink rather than reach past the edge.
    expect([value('.ssis-explorer-filter-row > .explorer-toolbar', 'flex-shrink'), value('.ssis-explorer-filter-row > .explorer-toolbar .icon-button', 'flex')]).toEqual(['1', '0 1 auto'])
  })

  it('keeps the room of the bell\'s count and of the switcher\'s before there is anything to count', () => {
    const room = 'calc(2ch + 2 * var(--varia-space-1))'
    expect([value('.notification-bell-count', 'min-width'), value('.workspace-switch-count', 'min-width')]).toEqual([room, room])
    expect([value('.notification-bell-count', 'box-sizing'), value('.workspace-switch-count', 'display')]).toEqual(['border-box', 'inline-flex'])
    const empty = '.notification-bell[aria-disabled="true"]'
    expect(value(empty + ':hover', 'background')).toBe('transparent')
    expect(value(empty + ':hover .codicon', 'background')).toBe('var(--varia-button-secondaryHoverBackground)')
    expect([value(empty + ' .codicon', 'padding'), value(empty + ' .codicon', 'margin')]).toEqual(['var(--varia-space-1)', 'calc(-1 * var(--varia-space-1))'])
    // Hidden, not gone: `display: none` would give the room back.
    expect(rules.filter(({ selector }) => /\.workspace-switch-count\[data-empty\]|\.notification-bell-count:empty/.test(selector)).flatMap(({ declarations }) => declarations)).toEqual([{ property: 'visibility', value: 'hidden' }])
  })

  it('frames queued notifications like the stack header', () => {
    expect(value('.toast-more', 'border')).toBe('1px solid var(--varia-notifications-border)')
    expect(value('.toast-more', 'border')).toBe(value('.toast-stack-header', 'border'))
  })
  it('keeps an invalid field red at rest, under the pointer and inside its focus ring', () => {
    const red = 'var(--varia-errorForeground)', search = '.search-field:has(input.ui-field[aria-invalid="true"])', hover = '.search-field:hover:not(:focus-within, [data-disabled])'
    expect([value('.ui-field[aria-invalid="true"]', '--ui-field-border'), value(search, 'border-color')]).toEqual([red, red])
    expect(compare(specificity(search), specificity(hover))).toBeGreaterThan(0)
    expect(value('.ui-field[aria-invalid="true"]:focus-visible, .search-field:has(input[aria-invalid="true"]:focus-visible)', 'box-shadow')).toContain(red)
  })
  it('lets the actions of a BigQuery job card take another row before they leave the card', () => {
    for (const row of ['.bq-job-card-actions', '.bq-job-dest-actions']) expect([value(row, 'flex-wrap'), value(row, 'flex-shrink'), value(row, 'flex'), value(row, 'min-width')], row).toEqual(['wrap', undefined, undefined, '0'])
  })
  it('keeps the header of BigQuery Properties at one height, and its path and name in place, when a failed refresh adds its chip', () => {
    const own = (selector: string, property: string, narrow = false) => allRules.filter(rule => rule.selector === selector && rule.at.length > 0 === narrow).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
    const chip = '.bq-props-failed > .state-chip-trigger.document-kept-chip'
    // The kind, the pills and the chip share one line that is as tall without the chip.
    expect([own('.bq-props-state', 'display'), own('.bq-props-state', 'flex-wrap'), own('.bq-props-state', 'min-height')]).toEqual(['flex', undefined, own(chip, 'height')])
    expect(compare(specificity(chip), specificity('.state-chip-trigger.document-kept-chip'))).toBeGreaterThan(0)
    expect(['grid-auto-flow', 'grid-template-columns', 'grid-auto-columns'].map(name => own('.bq-props-pills', name))).toEqual(['column', 'minmax(30px, max-content)', 'minmax(48px, max-content)'])
    // The chip adds nothing to the width the heading shares out, not even its gap, or the path would make room for it. The kind gives way
    // before the pills and those before the chip, and the least they all need is asked of the name, not of the chip's own box.
    expect([own('.bq-props-failed', 'contain'), own('.bq-props-failed', 'min-width'), own('.bq-props-failed', 'margin-inline-start')]).toEqual(['inline-size', '0', `calc(-1 * ${own('.bq-props-state', 'gap')})`])
    expect([own(chip, 'margin-inline-start'), own(chip, 'min-width')]).toEqual([own('.bq-props-state', 'gap'), '0'])
    const shrink = (selector: string) => Number(own(selector, 'flex')!.split(' ')[1])
    const order = ['.document-subtitle', '.bq-props-pills', '.bq-props-failed'].map(shrink)
    expect(order).toEqual([...order].sort((a, b) => b - a))
    expect(new Set(order).size).toBe(3)
    expect(own('.bq-props-failed', 'flex')).toBe('0 1 var(--bq-props-failed-room)')
    expect(own('.bq-props-state:has(> .bq-props-failed)', 'min-width')).toBe('calc(var(--bq-props-pills-least) + var(--bq-props-failed-room))')
    // Where the heading wraps, that line is always its own, and the verbs go under the title or not whatever is in it.
    expect([own('.bq-props-state', 'flex', true), own('.document-heading:has(> .bq-props-state)', 'flex', true)]).toEqual(['1 0 100%', '1 1 0'])
  })
  it('writes a run\'s steps in the size of the text around them, in every surface that lists them', () => {
    expect(value('.step-list', 'font-size')).toBe('var(--varia-size-sm)')
    expect(value('.step-list', 'line-height')).toBe('var(--varia-line-sm)')
  })
  it('writes the plan lists of Plan History and a comparison like the buttons beside them, clear of their labels', () => {
    const inFile = (selector: string, property: string) => allRules.filter(rule => rule.selector === selector && !rule.at.length).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
    for (const [row, size] of [['.retained-plan-controls', '.retained-plan-controls'], ['.comparison-controls', '.plan-comparison']]) {
      expect(inFile(size, 'font-size'), row).toBe('var(--varia-size-xs)')
      for (const part of ['select', 'button']) expect(inFile(`${row} ${part}`, 'font-size'), `${row} ${part}`).toBe('inherit')
      expect(inFile(`${row} label`, 'font-size'), row).toBeUndefined()
      expect(inFile(`${row} label`, 'gap'), row).toBe('var(--varia-space-2)')
    }
    // The shared field is as tall as a button, and its ring stays inside it.
    for (const file of ['RetainedPlans', 'PlanComparison']) for (const [tag] of readFileSync(`src/renderer/src/plans/${file}.tsx`, 'utf8').matchAll(/<select\b[^>]*/g)) expect(tag, file).toContain('className="ui-field"')
    // The state of a running query and the counts keep the row's gap, so a chip joining the end of the toolbar moves neither.
    expect(inFile('.plan-tools-fact', 'margin-left')).toBeUndefined()
    expect(inFile('.plan-tools-count', 'justify-content')).toBeUndefined()
  })
  it('keeps the plan toolbar one bar high, with its controls in place while a plan loads', () => {
    // Both rules are for the same element, so the later one wins.
    const heights = base.filter(rule => ['.scroll-strip', '.plan-tools', '.deadlock-toolbar'].includes(rule.selector) && rule.declarations.some(item => item.property === 'height')).map(rule => rule.selector)
    expect(heights).toEqual(['.scroll-strip', '.plan-tools', '.deadlock-toolbar'])
    // The lists have one width whatever they hold, the counts take none, and scroll arrows come after the controls.
    expect(value('.plan-tools select', 'width')).toMatch(/^\d+px$/)
    expect(value('.plan-tools select', 'min-width')).toBeUndefined()
    expect(value('.plan-tools-count', 'width')).toBe('0')
    // In a narrow toolbar the chips keep their icon and number, without the words. A notice that something is missing keeps its word, to differ from the missing index chip.
    const narrow = rules.filter(rule => rule.at.join() === '@container plan-tools (max-width: 819px)' && rule.declarations.some(item => item.property === 'display' && item.value === 'none'))
    expect(narrow.flatMap(rule => selectorAlternatives(rule.selector))).toEqual(['.plan-missing-index-word', '.plan-filter-pill-word', '.plan-tools .notices-chip:not([data-tone="warning"]) .notices-chip-word'])
    expect(readFileSync('src/renderer/src/plans/PlanViewer.tsx', 'utf8')).toMatch(/<ScrollStrip className="plan-tools"[^>]* arrows="after"/)
    // An operator's second line starts under its name, past the icon.
    expect(value('.plan-operator-item small', 'padding-left')).toBe('calc(var(--varia-glyph-md) + var(--varia-space-1))')
  })
  it('draws no ring around a whole query output, which takes the focus when it is clicked', () => {
    expect(value('.output-panel', 'outline')).toBe('none')
  })
  it('leaves the minimap visible under the pointer', () => {
    const own = base.find(rule => rule.selector.startsWith('.plan-minimap-control:hover'))!
    expect(own.declarations).toContainEqual(expect.objectContaining({ property: 'background', value: 'transparent' }))
    expect(compare(specificity(own.selector), specificity('button:hover:not(:disabled)'))).toBeGreaterThan(0)
  })
  it('shows what the person stopped in the warning color, and information in the color of information', () => {
    for (const selector of ['.step-list li[data-status="cancelled"] > .codicon', '.inline-error[data-tone="warning"] > .codicon', '.restore-run-stopped, .restore-run-unknown'])
      expect(value(selector, 'color'), selector).toBe('var(--varia-warningForeground)')
    expect(value('.object-dialog-message.stopped', 'background')).toBe('var(--varia-banner-warningBackground)')
    expect(value('.object-dialog-message.info', 'background')).toBe('var(--varia-statusPill-infoBackground)')
    expect(value('.object-dialog-message.info', 'color')).toBe('var(--varia-statusPill-infoForeground)')
  })
  it('draws the Table Designer grid\'s own ring only while it has no active cell, whose outline shows whole', () => {
    expect(value('.designer-grid:focus-visible:not(:has([data-active]))', 'outline')).toBe('2px solid var(--varia-focusBorder)')
    expect(value('.designer-grid:focus-visible', 'outline')).toBeUndefined()
  })
  it('frames New Login\'s Search, Add and Remove like the same buttons on its other pages', () => {
    expect(value('.securables-actions button, .new-login-inline button', 'border-color')).toBe('var(--varia-button-border)')
  })
  it('aligns Agent select text with text boxes including Chromium’s 4px native inset', () => {
    expect(value('.property-input', 'padding')).toBe('0 var(--varia-space-2)')
    expect(value(':where(.agent-step-edit, .agent-schedule-editor) select.property-input', 'padding-inline-start')).toBe('var(--varia-space-1)')
    for (const group of [
      '.inspector-pane-flow .property-field-control > select, .inspector-pane-flow select.property-input',
      '.inspector-pane-flow .agent-job-notify > select',
      '.agent-job-schedules-main .property-field-control > select, .agent-job-schedules-main select.property-input'
    ]) {
      expect(value(group, 'border-inline'), group).toBe('var(--varia-space-0) solid transparent')
      expect(value(group, 'padding-inline-start'), group).toBe('3px')
    }
  })
  it('draws every read-only field alike, apart from the fields that take typing', () => {
    const readOnly = ':is(.new-login-page, .server-file-picker, .create-catalog-dialog) input[readonly], .property-input[readonly], .property-value.restore-to'
    expect([value(readOnly, 'background'), value(readOnly, 'border-color')]).toEqual(['transparent', 'var(--varia-dialog-separatorBackground)'])
    expect(value('select, input, textarea.property-input', 'background')).not.toBe('transparent')
    expect(value('.property-value.restore-to', 'border-style')).toBe('solid')
    // In high contrast too, by the rule that finally applies.
    expect([['.property-input', '[readonly]'], ['.property-value', '.restore-to']].map(field => computed(field, true).get('border-color'))).toEqual(['GrayText', 'GrayText'])
  })
  it('draws an object dialog\'s destructive button as the ones of the dialogs over it', () => {
    expect(value(':is(.sub-dialog, .object-dialog) button.danger, :is(.sub-dialog, .object-dialog) button.danger:hover:not(:disabled)', 'color')).toBe('var(--varia-errorForeground)')
  })
  it('gives Delete Object\'s row the height of its Status chip before there is one', () => {
    expect(value('.object-dialog-delete-object td', 'height')).toBe('calc(var(--varia-space-5) + 2px)')
  })
  it('keeps New Login\'s fields in place: the unseen lists of notes take their room, and Passwords match lies inside its field', () => {
    expect([value('.new-login-notes', 'display'), value('.new-login-notes > .new-login-hints', 'grid-area')]).toEqual(['grid', '1 / 1'])
    expect([value('.new-login-notes > .reserved', 'visibility'), value('.new-login-notes > .reserved', 'display')]).toEqual(['hidden', undefined])
    expect([value('.new-login-confirm', 'position'), value('.new-login-match', 'position')]).toEqual(['relative', 'absolute'])
    // The field's padding, which keeps a long password clear of those words, wins over every dialog input's.
    const at = (test: (selector: string) => boolean, property: string) => base.findIndex(rule => test(rule.selector) && rule.declarations.some(item => item.property === property))
    const room = at(selector => selector.includes(':has(> .new-login-match)'), 'padding-inline-end'), dialogs = at(selector => selector.startsWith('.connection-modal input:not('), 'padding')
    expect(Math.min(room, dialogs)).toBeGreaterThan(-1)
    expect(compare(specificity(base[room].selector), specificity(base[dialogs].selector)) || room - dialogs).toBeGreaterThan(0)
  })
  it('keeps an object dialog\'s page as wide with a scroll bar as without, its grids ending at the message below', () => {
    expect([value('.object-dialog-page', 'overflow'), value('.object-dialog-page', 'scrollbar-gutter')]).toEqual(['auto', 'stable'])
    // The scroll bar is as wide as the padding it leaves: together they are the margin of the message and the toolbar.
    const bar = rules.find(({ selector, at }) => selector === '::-webkit-scrollbar' && at.some(rule => rule.includes('forced-colors: none')))!.declarations.find(({ property }) => property === 'width')!.value
    expect([value('.object-dialog-page', 'padding'), bar, spaceScale[2] + parseInt(bar)]).toEqual(['4px var(--varia-space-2) 10px var(--varia-space-4)', '8px', spaceScale[4]])
  })
  it('draws one object dialog separator and keeps the server file focus ring clear of its sticky headings', () => {
    expect(value('.connection-heading', 'border-bottom')).toBe('1px solid var(--varia-dialog-separatorBackground)')
    expect(value('.object-dialog-body', 'border-top')).toBeUndefined()
    const table = '.server-files-table:has(.server-files-tree:focus-visible)'
    expect([value(table, 'outline'), value(table, 'outline-offset')]).toEqual(['2px solid var(--varia-focusBorder)', '-1px'])
    expect(value('.server-files-tree:focus-visible', 'outline')).toBeUndefined()
  })
  it('dims a footer button that waits, and marks a field to correct in high contrast too', () => {
    const forced = (selector: string) => rules.filter(rule => rule.selector === selector && rule.at.some(at => at.includes('forced-colors: active'))).flatMap(rule => rule.declarations).map(({ property, value: set }) => `${property}: ${set}`)
    const waiting = '.dialog-footer button[aria-disabled="true"]'
    expect([value(waiting, 'opacity'), value(waiting, 'opacity')]).toEqual([value('button:disabled', 'opacity'), '.4'])
    expect(forced(waiting)).toEqual(['opacity: 1', 'color: GrayText'])
    expect(forced('.new-login-page :is(input, select, table)[aria-invalid="true"]:not(:focus)')).toEqual(['outline: 2px dashed CanvasText', 'outline-offset: -2px'])
  })
  it('keeps the place of the line that asks for a file to restore once one is checked', () => {
    expect(value('.restore-files-hint[data-answered]', 'visibility')).toBe('hidden')
    expect(value('.restore-files-hint[data-answered]', 'display')).toBeUndefined()
  })
  it('frames a tab\'s rename box once, inside the strip that would cut a ring around it', () => {
    expect([value('.tab-rename', 'border-color'), value('.tab-rename:focus-visible', 'outline'), value('.editor-groups .dv-tab:has(.tab-rename)::after', 'display')]).toEqual(['var(--varia-focusBorder)', 'none', 'none'])
    const forced = rules.find(({ selector, at }) => selector === '.tab-rename:focus-visible' && at.some(rule => rule.includes('forced-colors')))
    expect(forced?.declarations.map(({ property, value: set }) => `${property}: ${set}`)).toEqual(['outline: 1px solid Highlight', 'outline-offset: -1px'])
  })

  it('drops words, not letters, from Object Explorer\'s footer when the pane is narrow', () => {
    expect(value('.explorer-footer', 'container-type')).toBe('inline-size')
    const narrow = rules.filter(({ selector, at }) => selector.startsWith('.explorer-') && at.some(rule => rule.startsWith('@container (')))
    expect(narrow.map(({ selector, at, declarations }) => [at.at(-1), selector, ...declarations.map(({ property, value: set }) => `${property}: ${set}`)])).toEqual([
      ['@container (width < 270px)', '.explorer-freshness ~ .explorer-servers .explorer-servers-noun', 'display: none'],
      ['@container (width < 216px)', '.explorer-freshness-scope, .explorer-freshness-separator', 'display: none'],
      ['@container (width < 216px)', '.explorer-freshness .stale-badge', 'max-width: 100%'],
      // The count still says that it counts connected servers, by the dot their rows have.
      ['@container (width < 216px)', '.explorer-freshness ~ .explorer-servers > .oe-dot', 'display: inline-block'],
      ['@container (width < 216px)', '.explorer-freshness ~ .explorer-servers .explorer-servers-state', 'position: absolute', 'clip-path: inset(50%)']
    ])
    // Beside a long name only the name gives way: a badge that shrank with it would lose its last letters to an ellipsis.
    expect(value('.explorer-freshness .stale-badge', 'flex')).toBe('none')
  })

  it('gives an empty editor group\'s message the whole group to center in', () => {
    expect(['display', 'flex-direction', 'height'].map(property => value('.editor-empty', property))).toEqual(['flex', 'column', '100%'])
    expect(value('.empty-state', 'flex')).toMatch(/^1\b/)
  })

  it('draws a document tab\'s ring over the tab, whose fill cannot cover it, and clear of the dividers beside its strip', () => {
    const tab = '.editor-groups .dv-tab', ring = `${tab}:is(:focus-visible, [data-menu-target])::after`
    expect([value(`${tab}:focus-visible::after`, 'outline'), value(`${tab}:focus-visible::after`, 'outline-offset')]).toEqual(['2px solid var(--varia-focusBorder) !important', '-2px'])
    expect([value(ring, 'position'), value(ring, 'z-index'), value(ring, 'inset')]).toEqual(['absolute', '5', 'var(--tab-ring-top, 0px) 0 0 var(--tab-ring-left, 0px)'])
    expect(value(`${tab}:focus-visible, ${tab}[data-menu-target]`, 'outline')).toBe('none')
    // A floating pill's ring follows the pill, and an inactive tab that is faded at rest has its ring and name in full.
    const pill = '.editor-groups[data-tab-style="floatingPill"] .dv-tabs-container', pillRing = `${pill} .dv-tab:is(:focus-visible, [data-menu-target])::after`
    expect([value(pillRing, 'inset'), value(pillRing, 'border-radius')]).toEqual([value(`${pill} .dv-tab`, 'padding'), value(`${pill} .query-tab`, 'border-radius')])
    expect([value(pillRing, 'inset'), value(pillRing, 'border-radius')]).toEqual(['2px', 'var(--varia-radius-sm)'])
    expect(value('.editor-groups[data-tab-style] .dv-tabs-container .dv-tab:focus-visible .query-tab', 'opacity')).toBe('1')
  })

  it('gives the "… N more" cell the dividers of the tabs beside it: square, with a line on the right and below only', () => {
    expect(['border', 'border-width', 'border-radius'].map(property => value('.query-shelf-more', property))).toEqual(['0 solid var(--varia-documentTabs-border)', '0 1px 1px 0', '0'])
    // Pills have no divider between them.
    expect([value('.editor-groups[data-tab-style="floatingPill"] .dv-tabs-container .query-tab', 'border-right'), value('.editor-groups[data-tab-style="floatingPill"] .query-shelf-more', 'border-right-width')]).toEqual(['0', '0'])
    expect([value('.query-tab', 'border-right'), value('.editor-groups .query-shelves-header::before', 'border-bottom')]).toEqual(Array(2).fill('1px solid var(--varia-documentTabs-border)'))
  })

  it('lets the line under a shelf show along its tabs: no fill of Dockview\'s, and a tab\'s own ends above it', () => {
    for (const group of ['activegroup', 'inactivegroup']) for (const panel of ['visiblepanel', 'hiddenpanel']) expect(value('.varia-dock.editor-groups', `--dv-${group}-${panel}-tab-background-color`)).toBe('transparent')
    // Not while a server is dragged over the tab, whose border would lose its bottom edge; and the rule a drop draws above the tab stays in view.
    const clips = rules.filter(({ selector, declarations }) => selector.includes('[data-shelf-foot]') && declarations.some(({ property }) => property === 'clip-path')).map(({ selector }) => selector)
    const clipped = '.editor-groups .dv-tab[data-shelf-foot]:not([data-server-drop]) .query-tab:not(.active)'
    expect(clips).toEqual([clipped, '.editor-groups[data-tab-style="floatingPill"] .dv-tabs-container .dv-tab[data-shelf-foot] .query-tab'])
    expect(value('.editor-groups .dv-tab[data-server-landing] .query-tab::before', 'top')).toBe('-2px')
    expect(value(clipped, 'clip-path')).toBe('inset(-2px 0 1px)')
    // A pill ends above the line by itself, and a stripe at a tab's foot moves up instead of losing half of its height.
    expect(value('.editor-groups[data-tab-style="floatingPill"] .dv-tabs-container .dv-tab[data-shelf-foot] .query-tab', 'clip-path')).toBe('none')
    expect(value('.editor-groups[data-tab-style="contrastSplit"] .dv-tabs-container .dv-tab[data-shelf-foot] .query-tab:not(.active)::after', 'bottom')).toBe('1px')
    expect(value('.dv-tab-ghost-drag:has(.query-tab)', 'background')).toBe('var(--varia-documentTabs-background) !important')
  })

  it('shows one highlight where a docked panel lands, and the whole ring of a check box at the edge of its cell', () => {
    expect(value('[data-dock-landing] .dv-drop-target-selection, [data-dock-landing] .dv-drop-target-anchor', 'visibility')).toBe('hidden !important')
    expect(value('.recovery-grid td:first-child', 'overflow')).toBe('visible')
  })

  it('keeps the name in a narrow document tab: unpinned Pin gives up its place and the text keeps its distance from the edge', () => {
    const narrow = (selector: string) => rules.filter(rule => rule.at.some(at => at.includes('width < 140px')) && rule.selector === selector).flatMap(rule => rule.declarations)
    expect(narrow('.query-tab:not([data-pinned]) .tab-pin')).toEqual([expect.objectContaining({ property: 'display', value: 'none' })])
    expect(narrow('.query-tab .tab-select')).toEqual([expect.objectContaining({ property: 'padding-inline', value: '6px var(--varia-space-0)' })])
  })

  it('lines up the names in the list of hidden tabs: its icons keep one size, whichever button opened it', () => {
    // The list is drawn inside .tab-strip-more, so a glyph size for everything in there makes a codicon narrower than a drawn icon.
    expect(value('.tab-strip-count > .codicon', 'font-size')).toBe('var(--varia-glyph-sm)')
    expect(rules.filter(rule => /\.tab-strip-more\b.*(codicon|icon)|\.query-shelf-overflow\b.*(codicon|tab-icon)/.test(rule.selector) && rule.declarations.some(item => /^(font-size|width|flex)$/.test(item.property))).map(rule => rule.selector)).toEqual([])
  })

  it('gives a query in the list of hidden tabs the icon its tab has: the tint of its language, and what the icon options and forced colors make of it', () => {
    const icon = (selector: string, property: string, from = base) => from.filter(rule => selectorAlternatives(rule.selector).includes(`${selector} .tab-icon`)).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
    for (const [dialect, token] of [['tsql', 'tsql'], ['bigquery', 'bigquery'], ['cross', 'crossEngine']]) {
      expect([`.query-tab[data-dialect="${dialect}"]`, `.query-shelf-overflow > [data-dialect="${dialect}"]`].map(selector => icon(selector, 'color')), dialect).toEqual(Array(2).fill(`var(--varia-documentTabs-${token}IconForeground)`))
    }
    const plain = '.editor-groups[data-icon-tint="monochrome"]', off = '.editor-groups[data-dialect-icons="false"]'
    expect([`${plain} .query-tab[data-dialect]`, `${plain} .query-shelf-overflow > button[data-dialect]`].map(selector => icon(selector, 'color'))).toEqual(Array(2).fill('var(--varia-documentTabs-iconForeground)'))
    expect([`${off} .query-tab[data-query]`, `${off} .query-shelf-overflow > [data-dialect]`].map(selector => icon(selector, 'display'))).toEqual(['none', 'none'])
    const system = rules.filter(({ at }) => at.some(rule => rule.includes('forced-colors')))
    expect(['.query-tab[data-dialect]', '.editor-groups .query-shelf-overflow > [data-dialect]'].map(selector => [icon(selector, 'color', system), icon(selector, 'forced-color-adjust', system)])).toEqual(Array(2).fill(['inherit', 'auto']))
  })

  it('never fades a document tab under the pointer more than at rest', () => {
    expect(value('.editor-groups[data-tab-style] .dv-tabs-container .query-tab:not(.active):hover', 'opacity')).toBe('max(0.94, var(--tab-inactive-opacity))')
  })

  it('fills a document tab under the pointer in every tab style', () => {
    expect(value('.editor-groups[data-tab-style] .dv-tabs-container .query-tab:not(.active):hover', 'background')).toBe('var(--varia-list-hoverBackground)')
  })

  it('lets the compass show through the dragged tab', () => {
    const ghost = rules.filter(({ selector }) => selector.includes('.docking-compass:not([hidden])') && selector.endsWith('~ .dv-tab-ghost-drag')).flatMap(({ declarations }) => declarations)
    expect(ghost).toEqual([expect.objectContaining({ property: 'opacity', value: expect.stringMatching(/^\.4\b/) })])
  })

  it('never cuts a preset environment on a document tab without a session, while a custom one keeps its widest size', () => {
    expect(value('.query-tab .environment-tag[data-place="tab"]:not([data-custom], :has(~ .tab-sid))', 'flex-shrink')).toBe('0')
    expect(value('.environment-tag[data-place="tab"]', 'max-width')).toBe('10em')
  })

  it('keeps the layout dialog\'s size while its notes come and go', () => {
    expect(value('.layout-line', 'min-height')).toBeDefined()
    expect(value('.layout-outcome', 'height')).toBeDefined()
  })

  it('dims the layout dialog\'s buttons while an action runs, and draws no outline around the dialog itself', () => {
    const busy = '.layout-dialog .ui-button[aria-disabled="true"]'
    expect([value(busy, 'opacity'), value(busy, 'cursor')]).toEqual(['.5', 'default'])
    const forced = rules.find(({ selector, at }) => selector === busy && at.some(rule => rule.includes('forced-colors')))
    expect(forced?.declarations.map(({ property, value: set }) => `${property}: ${set}`)).toEqual(['color: GrayText', 'opacity: 1'])
    const dialog = base.filter(({ selector }) => selectorAlternatives(selector).includes('.connection-modal.layout-dialog:focus'))
    expect(dialog.flatMap(({ declarations }) => declarations.map(({ property, value: set }) => `${property}: ${set}`))).toEqual(['outline: none'])
  })

  it('keeps a query tab\'s name on its first line before there is a second, and centers the names of tabs that never get one', () => {
    const centered = base.filter(({ selector }) => selector.includes('.tab-title:only-child')).map(({ selector }) => selector)
    expect(centered).toHaveLength(2)
    for (const selector of centered) expect(selector).toMatch(/^\.query-tab:not\(\[data-query\]\) /)
  })

  it('draws one focus ring in the accent, inside every control but those with no room for it or an accent fill', () => {
    const ring = '2px solid var(--varia-focusBorder)', controls = 'button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible'
    // The zero-weight rule replaces the browser's ring wherever no rule of ours applies, and hides none that is set.
    for (const selector of [':where(:focus-visible)', controls]) expect([value(selector, 'outline'), value(selector, 'outline-offset')], selector).toEqual([ring, '-2px'])
    const offsets = allRules.filter(({ at, selector }) => !at.length && /:focus-(?:visible|within)/.test(selector)).flatMap(({ selector, declarations }) => declarations.filter(({ property }) => property === 'outline-offset').map(({ value }) => ({ selector, inside: /^(?:-|calc\(-)/.test(value) })))
    const [shared, ...others] = offsets.filter(({ inside }) => !inside).map(({ selector }) => selector)
    expect(shared).toMatch(/^input:where\(\[type="checkbox"\], \[type="radio"\], \[type="range"\]\):focus-visible, summary:focus-visible,/)
    expect(others.map(selector => selector.replace(':focus-visible', ''))).toEqual(['.ui-button.primary', '.bq-job-btn-primary', '.quick-input-message-link', '.live-chart-canvas', '.agent-step-edit', '.property-value',
      '.restore-timeline-track', '.toast', '.object-search-link', '.fact-grid-link', '.ssis-history-bar', '.ssis-eh-bar > .ssis-eh-create', '.agent-job-history-canvas'])
    // An offset on the control itself would move the ring without naming it.
    const unnamed = base.filter(({ selector, declarations }) => !selector.includes(':focus') && declarations.some(({ property }) => property === 'outline-offset') && !declarations.some(({ property }) => property === 'outline'))
    expect(unnamed.map(({ selector }) => selector).filter(selector => !selector.endsWith('[data-menu-target]'))).toEqual([])
    // A rule of its own may move the ring, not thin it. The current row or cell of a focused grid is no focused control.
    const thin = allRules.filter(({ selector, declarations }) => /:focus-(?:visible|within)\)?(?:::after)?(?:,|$)/.test(selector) && declarations.some(({ property, value }) => property === 'outline' && value === '1px solid var(--varia-focusBorder)'))
    expect(thin.map(({ selector }) => selector)).toEqual([])
    // The breadcrumb cuts long names off, but not the ring outside its links.
    expect([value('.ssis-crumbs', 'overflow'), value('.ssis-crumbs', 'overflow-clip-margin')]).toEqual(['clip', '4px'])
  })

  it('keeps the Peek ring on and outside the card border, clear of its tab and grid backgrounds', () => {
    for (const selector of ['.peek-card:focus-visible', '.inspector-frame.peek-card:focus-visible']) {
      expect([value(selector, 'outline'), value(selector, 'outline-offset')]).toEqual(['2px solid var(--varia-focusBorder)', '-1px'])
    }
  })

  it('distinguishes the Changed mark from the property name and uses dialog separators only inside dialogs', () => {
    expect(value('.property-field-label', 'gap')).toBe('var(--varia-space-2)')
    expect(value('.property-field-changed', 'color')).toBe('var(--varia-infoForeground)')
    expect(value('.connection-modal .fact-grid-row', 'border-bottom-color')).toBe('var(--varia-dialog-separatorBackground)')
    expect(value('.fact-grid-row', 'border-bottom')).toBe('1px solid var(--varia-sideBarSectionHeader-border)')
  })

  it('rounds the Search options popover like other popovers', () => {
    expect(value('.object-search-popover', 'border-radius')).toBe('var(--varia-radius-lg)')
  })

  it('draws the ring on a focused SSIS canvas, whose menu mark does not replace it', () => {
    const ring = '.ssis-canvas-surface:focus-visible', order = base.map(({ selector }) => selector)
    expect([value(ring, 'outline'), value(ring, 'outline-offset')]).toEqual(['2px solid var(--varia-focusBorder)', '-6px'])
    expect(order.indexOf(ring)).toBeGreaterThan(order.indexOf('.ssis-canvas-surface[data-menu-target]'))
  })

  it('gives a mapped variable that Apply refused one color, that of an error', () => {
    expect(value('.ssis-ed-table .ssis-ed-var-field[data-problem] > .ui-field:not(:focus-visible, [aria-invalid="true"])', '--ui-field-border')).toBe('var(--varia-warningForeground)')
    expect(value('.ssis-ed-var-field > [aria-invalid="true"] ~ [data-icon]', 'color')).toBe('var(--varia-errorForeground)')
  })

  it('cuts off a long preview error at its cell, so that it neither covers the delete button nor widens the grid', () => {
    const pill = '.ssis-studio-grid .ssis-pill.error'
    expect([value(pill, 'max-width'), value(pill, 'box-sizing')]).toEqual(['100%', 'border-box'])
    expect(['min-width', 'overflow', 'text-overflow'].map(property => value(`${pill} > span`, property))).toEqual(['0', 'hidden', 'ellipsis'])
    expect(value(`${pill} > [data-icon]`, 'flex')).toBe('none')
  })

  it('keeps room for the mark of a mapped variable whether it is marked or not, so that no column moves', () => {
    const room = allRules.filter(({ selector, declarations }) => selector.includes('.ssis-ed-var-field') && declarations.some(({ property }) => property.startsWith('padding')))
    expect(room.map(({ selector }) => selector)).toEqual(['.ssis-ed-table .ssis-ed-var-field > .ui-field'])
    expect(value('.ssis-ed-table .ssis-ed-var-field > .ui-field', 'padding-right')).toBe('26px')
    // What is left has to take "Choose a variable" and the arrow of the list beside it. A table that gets too wide scrolls.
    expect(Number.parseInt(value('.ssis-ed-var-field', 'min-width')!)).toBeGreaterThanOrEqual(172)
  })

  it('draws no ring around a whole SSIS document or pane that holds the focus for want of a control', () => {
    const ring = (selector: string) => base.filter(rule => selectorAlternatives(rule.selector).includes(selector)).flatMap(({ declarations }) => declarations).filter(({ property }) => property === 'outline').map(({ value: set }) => set)
    for (const selector of ['.ssis-doc-panel', '.ssis-variables-dock', '.ssis-column-lineage-pane'].map(name => name + ':focus-visible')) expect(ring(selector), selector).toEqual(['none'])
    expect(readFileSync('src/renderer/src/ssis-studio/properties/ssis-properties.css', 'utf8')).toMatch(/\.ssis-properties-pane \{[^}]*\boutline: none;/)
  })

  it('draws a Query History entry\'s ring once, around its whole card', () => {
    expect(value('.qh-item-select:focus-visible', 'outline')).toBe('none')
    const card = '.qh-item:has(> .qh-item-select:focus-visible)'
    expect([value(card, 'outline'), value(card, 'outline-offset')]).toEqual(['2px solid var(--varia-focusBorder)', '-2px'])
    // In a contrast theme the ring has the text's color, which a page can have too: the card's fill shows on both sides of it.
    const contrast = allRules.filter(({ at, selector }) => at.some(rule => rule.includes('forced-colors: active')) && selector === '.qh-item.is-selected:has(> .qh-item-select:focus-visible)').flatMap(({ declarations }) => declarations)
    expect(contrast.map(({ property, value }) => [property, value])).toEqual([['outline-color', 'HighlightText'], ['outline-offset', '-4px']])
  })

  it('spaces a guide\'s button from the text below it, and draws Read guide as a link', () => {
    expect(value('.help-prose > .document-verb', 'margin-bottom')).toBe('var(--varia-space-3)')
    expect(value('.help-card-open', 'color')).toBe(value('.link-button', 'color'))
  })

  it('keeps every variant of a guide\'s sample in one place, unseen but measured', () => {
    expect(value('.help-variants > :where(div), .help-variants > :where(span)', 'grid-area')).toBe('1 / 1')
    expect(value('.help-variants > [aria-hidden="true"]', 'visibility')).toBe('hidden')
    // A shorter pill in the room of the longest still ends at the card's edge.
    expect(value('.help-ssis-card-head > .help-variants', 'justify-items')).toBe('end')
    // So does whatever follows a title or a row's label, beside it or on a line below, in every row that wraps.
    const wrapping = base.filter(({ selector, declarations }) => selector.startsWith('.help-') && ['flex-wrap: wrap', 'justify-content: space-between'].every(wanted => declarations.some(({ property, value }) => `${property}: ${value}` === wanted)))
    expect(wrapping.length).toBeGreaterThan(5)
    const atEdge = base.find(({ selector }) => /^:is\(\.help-ssis-.*\) > :where\(\w+\):not\(:first-child\)$/.test(selector))!
    expect(atEdge.declarations).toEqual([{ property: 'margin-inline-start', value: 'auto' }])
    expect(/^:is\((.*?)\)/.exec(atEdge.selector)![1].split(', ').sort()).toEqual(wrapping.map(({ selector }) => selector).sort())
    expect(value('.help-ssis-card-head > .help-ssis-legend', 'justify-content')).toBe('flex-end')
    // In a step, which stacks its parts, a pill is as wide as its text.
    expect(value('.help-ssis-step-box > .help-ssis-pill', 'align-self')).toBe('flex-start')
    expect(value('.help-ssis-branch > .help-ssis-pill', 'align-self')).toBe('center')
  })

  it('lays out the SSIS comparison cards in pairs and stacks them in a narrow guide', () => {
    expect(value('.help-ssis-compare-grid', 'grid-template-columns')).toBe('repeat(2, minmax(0, 1fr))')
    const narrow = rules.find(rule => rule.selector === '.help-ssis-compare-grid' && rule.at.includes('@container help-ssis-card (width < 39em)'))
    expect(narrow?.declarations).toContainEqual({ property: 'grid-template-columns', value: 'minmax(0, 1fr)' })
  })

  it('gives the guides\' home page the header of the guides it opens', () => {
    expect(value('[data-help-document] .document-title', 'font-size')).toBe('var(--varia-size-xl)')
    expect(value('[data-help-document] .document-header', 'min-height')).toBe('calc(max(var(--varia-control), var(--varia-line-xl)) + var(--varia-space-3) + var(--varia-space-2))')
    // One row in a narrow tab too, where other documents put their buttons on a line below the title.
    expect(value('[data-help-document] .document-header, [data-help-document] .document-heading', 'flex-wrap')).toBe('nowrap')
    expect(value('[data-help-document] .document-actions', 'flex')).toBe('none')
    const narrow = allRules.filter(({ at, selector }) => at.some(rule => rule.includes('max-width: 500px')) && selector === '[data-help-document] .document-title, .help-intro h2').flatMap(({ declarations }) => declarations)
    expect(narrow.find(({ property }) => property === 'font-size')?.value).toBe('var(--varia-size-lg)')
  })

  it('draws the ring outside accent buttons, tight outlines and bare text', () => {
    const plain = allRules.filter(({ at }) => !at.length).map(({ selector, declarations }) => ({ parts: selectorAlternatives(selector).filter(part => !/:hover|::/.test(part)), get: (name: string) => declarations.find(({ property }) => property === name)?.value }))
    const isButton = (part: string) => /(?:^|\s)button\S*$/.test(part) || (/\.[\w-]+(?:\.is-\w+)?$/.test(part) && buttons.has(/\.([\w-]+?)(?:\.is-\w+)?$/.exec(part)![1]!))
    const filled = plain.filter(({ get }) => get('background') === 'var(--varia-button-background)').flatMap(({ parts }) => parts).filter(isButton)
    const text = plain.filter(({ get }) => /^0(?:$| .* 0$)/.test(get('padding') ?? '') && !get('height') && !['width', 'min-width'].some(name => /^[1-9].*(?:px|em)$|-control\)$/.test(get(name) ?? ''))).flatMap(({ parts }) => parts).filter(isButton)
      // What fills these is a tile or a bar with padding of its own.
      .filter(part => !['.ssis-tile', '.agent-tile', '.ratio-bar.flat'].includes(part))
    const outside = base.find(({ selector }) => selector.startsWith('input:where(') && selector.includes('summary:focus-visible'))!.selector
    // One with an offset of its own has been placed on purpose.
    const moved = base.filter(({ declarations }) => declarations.some(({ property }) => property === 'outline-offset')).map(({ selector }) => selector)
    // The short Unlock pill now has an outline. An inset ring would cover its border.
    const outlined = plain.filter(({ get }) => get('border-color') === 'currentColor').flatMap(({ parts }) => parts).filter(part => part === '.ssis-inline-pill.is-outline')
    expect(outlined).toEqual(['.ssis-inline-pill.is-outline'])
    expect([filled.length + outlined.length > 8, text.length > 15]).toEqual([true, true])
    const placed = (part: string) => { const name = /button(?:\[aria-pressed.*)?$/.test(part) ? part.split(' ')[0]! : /((?:\.[\w-]+)+)$/.exec(part)?.[1] ?? part; return outside.includes(name) || moved.some(selector => selector.includes(`${name}:focus-visible`)) }
    expect([...filled, ...outlined, ...text].filter(part => !placed(part))).toEqual([])
  })

  it('keeps the prompt of a list of check boxes on their left edge', () => {
    expect([value('.securables-types > legend', 'padding'), value('.securables-types > legend', 'margin-bottom')]).toEqual(['0', 'var(--varia-space-1)'])
  })

  it('puts the buttons that clear history at the end of their row, away from the one that asks at its start', () => {
    expect(value('.agent-purge-actions, .qh-options-confirm-actions', 'margin-left')).toBe('auto')
    expect(value('.qh-options-storage > .options-note', 'margin')).toBe('0')
    // Both ask in the same warning box, the question before the buttons.
    expect(value('.agent-purge-confirm, .qh-options-confirm', 'background')).toBe('var(--varia-banner-warningBackground)')
    expect(value('.agent-purge-question, .qh-options-question', 'flex')).toBe('1 1 320px')
  })

  it('keeps Compare in place while Close beside it turns into Cancel', () => {
    expect(value('.compare-foot > button:last-child', 'min-inline-size')).toBe('64px')
  })

  it('colors a succeeded run the same in SQL Server Agent and SSIS history', () => {
    expect(outcomeChartColor.succeeded).toBe('charts.succeeded')
    const succeeded = base.filter(({ selector }) => /history|agent-step-track/.test(selector) && selector.includes('[data-outcome="succeeded"]'))
    expect(succeeded.map(({ selector }) => selector.split(' ')[0])).toEqual(['.ssis-history-legend', '.agent-job-history-legend'])
    for (const { declarations } of succeeded) expect(declarations).toEqual([{ property: 'background', value: 'var(--varia-charts-succeeded)' }])
    // The usual range of a succeeded run, and its key.
    expect([value('.ssis-history-band', 'background'), value('.ssis-history-legend .ssis-history-key-band', 'background')]).toEqual(Array(2).fill('var(--varia-charts-succeeded)'))
  })

  it('keeps the outcomes of a run history apart in both themes, draws running hatched in iris, and draws unknown hollow', () => {
    // Running shares Succeeded's iris as a hatch/dashed pattern; Unknown shares Canceled's gray as an outline.
    expect(outcomeChartColor.running).toBe('charts.succeeded')
    const outcomes = (Object.keys(outcomeChartColor) as (keyof typeof outcomeChartColor)[]).filter(outcome => outcome !== 'unknown' && outcome !== 'running')
    for (const type of ['dark', 'light'] as const) {
      const { colors } = resolveBuiltin(type)
      for (const outcome of outcomes) for (const other of [...outcomes, 'unknown' as const].filter(item => item !== outcome && !(outcome === 'canceled' && item === 'unknown')))
        expect(deltaEOK(hexColor(colors[outcomeChartColor[outcome]]), hexColor(colors[outcomeChartColor[other]])), `${type} ${outcome} and ${other}`).toBeGreaterThanOrEqual(0.09)
    }
    const runningRules = base.filter(({ selector }) => /history|agent-step-track/.test(selector) && selector.includes('[data-outcome="running"]') && !selector.includes('-card-status'))
    expect(runningRules.map(({ selector }) => selector.split(' ')[0])).toEqual(['.ssis-history-legend', '.agent-job-history-legend'])
    for (const { declarations } of runningRules) {
      expect(declarations.find(({ property }) => property === 'background')?.value).toContain('var(--varia-charts-succeeded)')
      expect(declarations.find(({ property }) => property === 'box-shadow')?.value).toContain('var(--varia-charts-succeeded)')
    }
    expect(value('.ssis-history-card-status[data-outcome="running"]', 'color')).toBe('var(--varia-statusPill-runningForeground)')
    expect(value('.agent-job-history-card-status[data-outcome="running"]', 'color')).toBe('var(--varia-statusPill-runningForeground)')
    const unknown = base.find(({ selector }) => selector.startsWith('.agent-job-history-legend') && selector.includes('"unknown"'))!
    expect(unknown.selector).toContain('.agent-step-track > i[data-outcome="unknown"]')
    expect(unknown.declarations).toEqual([{ property: 'background', value: 'none' }, { property: 'box-shadow', value: 'inset 0 0 0 1px var(--varia-descriptionForeground)' }])
  })

  it('centers a check box on the text of its label wherever the label has no rule of its own', () => {
    const label = ':where(label:has(> input:is([type="checkbox"], [type="radio"]):first-child))'
    expect(['display', 'align-items', 'gap'].map(property => value(label, property))).toEqual(['inline-flex', 'center', 'var(--varia-space-1)'])
    // A label that lines its texts up by their baselines centers the box alone.
    expect(value('.agent-copy-preview li label > input', 'align-self')).toBe('center')
  })

  it('fills every check box, option button and slider with one accent', () => {
    expect(value('body', 'accent-color')).toBe('var(--varia-button-background)')
    // It inherits: a copy could only differ.
    expect(allRules.filter(({ selector, declarations }) => selector !== 'body' && declarations.some(({ property }) => property === 'accent-color')).map(({ selector }) => selector)).toEqual([])
  })

  it('shows the input fill and border on empty check boxes and radio buttons without replacing native states or switches', () => {
    const field = 'select, input, textarea.property-input'
    expect([value(field, 'background'), value(field, 'border')]).toEqual(['var(--varia-input-background)', '1px solid var(--varia-input-border)'])
    // Chromium reports the field colors even while its native control paints over them. Only the empty state opts out.
    const empty = 'input:where([type="checkbox"]:not(:indeterminate), [type="radio"]):where(:enabled:not(:checked, [aria-disabled="true"], .switch))'
    const paint = rules.find(rule => rule.selector === empty)!
    expect(paint?.at).toEqual(['@media (forced-colors: none) and (prefers-contrast: no-preference)'])
    expect(Object.fromEntries(paint.declarations.map(({ property, value }) => [property, value]))).toMatchObject({ appearance: 'none', padding: '0', width: '13px', height: '13px' })
    // The 14 and 16 px controls still set their own size. The dialog's text padding would stretch a radio button to 18 px.
    expect(specificity(empty)).toEqual(specificity('input'))
    expect(base.some(rule => rule.selector.startsWith('.connection-modal input:not([type="checkbox"])') && rule.selector.includes('[type="radio"]'))).toBe(true)
    expect(rules.find(rule => rule.selector === 'input:where([type="radio"])')?.declarations).toContainEqual({ property: 'border-radius', value: '50%' })
  })

  it('styles links once: a link keeps its color and stays unfilled while hovered', () => {
    const hover = '.link-button:hover:not(:disabled)'
    expect(value(hover, 'background')).toBe('none')
    expect(value(hover, 'color')).toBe(value('.link-button', 'color'))
    expect(compare(specificity(hover), specificity('button:hover:not(:disabled)'))).toBeGreaterThan(0)
    // A copy for one area would lack the hover rule's reach or drift from it.
    const copies = allRules.filter(({ at, selector, declarations }) => !at.length && /\S.*\.link-button/.test(selector) && declarations.some(({ property }) => /^(?:background|font|padding|border)$/.test(property)))
    expect(copies.map(({ selector }) => selector)).toEqual([])
  })

  it('shows a search match in SSIS Studio in the accent alone, without a fill that would read as a warning', () => {
    const match = allRules.filter(({ selector }) => selector.includes('.ssis-search-highlight')).flatMap(({ declarations }) => declarations)
    expect(match.filter(({ property }) => /^(?:background|color)/.test(property))).toEqual([{ property: 'background', value: 'transparent' }, { property: 'color', value: 'var(--varia-list-highlightForeground)' }])
  })

  it('leaves the hovered border of a shared field to the field, whose list has transparent sides', () => {
    const hovered = base.filter(({ selector, declarations }) => /(?:^|, )(?:select|input)\S*:hover/.test(selector) && declarations.some(({ property }) => property === 'border-color'))
    expect(hovered.length).toBeGreaterThan(0)
    for (const { selector } of hovered) for (const part of selector.split(/, (?=select|input|textarea)/)) expect(part).toContain(':not(.ui-field')
  })

  it('marks every kind of field New Login sends you to, a grid with a frame included', () => {
    expect(value('.new-login-page :is(input, select, table)[aria-invalid="true"]', 'border-color')).toBe('var(--varia-errorForeground)')
    expect(value('.new-login-credentials-grid', 'border')).toMatch(/^1px solid /)
  })

  it('gives every dialog the width its own rule asks for', () => {
    const width = (rule: typeof base[number]) => rule.declarations.some(({ property }) => property === 'width')
    const modal = base.findIndex(rule => rule.selector === '.connection-modal' && width(rule))
    const dialogs = new Set(globSync('src/renderer/src/**/*.tsx').flatMap(file => [...readFileSync(file, 'utf8').matchAll(/className=["'`{]*connection-modal ([\w -]+)/g)].flatMap(match => match[1]!.trim().split(' '))))
    expect(dialogs.size).toBeGreaterThan(20)
    expect(base.slice(0, modal).filter(rule => width(rule) && dialogs.has(rule.selector.slice(1))).map(({ selector }) => selector)).toEqual([])
    for (const name of ['filter', 'dependencies', 'recovery']) expect(value(`.connection-modal.${name}-dialog`, 'width'), name).toMatch(/^min\(/)
    // The shared section's line and gap come later in the sheet; the dialog's own first section has neither.
    expect(value('.property-section.dependencies-choice', 'margin')).toBe('0')
  })

  it('leaves a gap between a note and the fields or the note after it, and lines the compared details up with the dialog\'s text', () => {
    expect(value('.environment-dialog .field-note + .property-grid', 'margin-top')).toBe('var(--varia-space-2)')
    expect(value('.connection-details-dialog table + .field-note', 'margin-top')).toBe('var(--varia-space-2)')
    expect(value('.connection-details-dialog th, .connection-details-dialog td', 'padding')).toBe('var(--varia-space-2)')
    expect(value('.connection-details-dialog tr > :where(th):first-child', 'padding-inline-start')).toBe('0')
    expect(value('.backend-banner-content', 'gap')).toBe('var(--varia-space-2)')
    expect(value('.connection-details-dialog tbody tr', 'border-top')).toBe('1px solid var(--varia-dialog-separatorBackground)')
  })

  it('starts the chevron of a connection folder where an ungrouped server\'s starts, and a grouped server\'s one step in', () => {
    expect(value('.explorer-row.server', 'padding')).toMatch(/ var\(--varia-space-1\)$/)
    expect(value('.explorer-row.oe-connection-folder', 'padding-inline-start')).toBe('var(--varia-space-1)')
    expect(value('.explorer-row.oe-grouped-server', 'padding-inline-start')).toBe('calc(var(--varia-space-4) + var(--varia-space-1))')
  })

  it('starts a dialog\'s title, text and buttons at one left edge', () => {
    const start = (selector: string) => { const sides = (value(selector, 'padding') ?? value(selector, 'margin'))?.split(' ') ?? []; return sides[3] ?? sides[1] }
    const starts = ['.connection-heading', '.connection-scroll', '.connection-footer', '.sub-dialog-body', '.dialog-titlebar',
      '.object-dialog-caption', '.object-dialog-pages > button', '.object-dialog-box dl', '.object-dialog-progress', '.object-dialog-toolbar', '.object-dialog-page', '.object-dialog-steps', '.create-catalog-outcome',
      '.options-heading', '.options-filter-bar', '.options-form', '.options-description', '.options-nav-top', '.options-empty', '.options-note', '.options-dialog .options-error', '.connect-sources-pane']
    expect(starts.filter(selector => start(selector) !== 'var(--varia-space-4)')).toEqual([])
    // The footer holds its first item at that edge, so neither a status nor what leads the footer adds a start of its own.
    const footers = globSync('src/renderer/src/**/*.tsx').flatMap(file => readFileSync(file, 'utf8').split(/<DialogFooter\b/).slice(1).map(text => text.split(/\btrailing=/)[0]!))
    const first = new Set(footers.flatMap(text => [...text.matchAll(/\b(?:leading|status)=\{[^<]*<(?:span|div)\b[^>]*?className=\{?["'`]([\w-]+)/g)].map(match => match[1]!)))
    expect(first.size).toBeGreaterThan(5)
    // Forms share the note's class and may indent their own, so only its shared rule counts.
    const leads = (selector: string) => ['dialog-footer-message', ...first].some(name => name === 'field-note' ? selector === '.field-note' : new RegExp(`\\.${name}(?![\\w-])[^\\s>+~]*$`).test(selector))
    expect(base.filter(rule => rule.selector.split(/,\s*/).some(leads)).flatMap(rule => rule.declarations.filter(({ property, value }) => /^(?:padding|margin)(?:$|-left|-inline)/.test(property) && value !== '0').map(({ property }) => `${rule.selector} ${property}`))).toEqual([])
    // A message is a box of its own, so its margin holds the edge.
    expect(value('.object-dialog-message', 'margin')?.split(' ')[1]).toBe('var(--varia-space-4)')
    // Their right edge meets the footer's last button.
    expect(value('.object-dialog-toolbar', 'padding')?.split(' ')[1]).toBe('var(--varia-space-4)')
  })

  it('starts the statements a production confirmation lists at one x', () => {
    expect([value('.safety-guard-list', 'display'), value('.safety-guard-list', 'grid-template-columns')]).toEqual(['grid', 'max-content max-content minmax(0, 1fr)'])
    expect([value('.safety-guard-item', 'display'), value('.safety-guard-item', 'grid-template-columns')]).toEqual(['grid', 'subgrid'])
    // A badge keeps its own width in a column as wide as the longest.
    expect(value('.safety-guard-badge', 'justify-self')).toBe('start')
  })

  it('leaves room for the buttons beside the list of backup devices', () => {
    // A list is as wide as its container and does not shrink by itself.
    expect([value('.list-box', 'width'), value('.list-box', 'flex-shrink')]).toEqual(['100%', '0'])
    expect([value('.restore-media > .list-box', 'flex'), value('.restore-media > .list-box', 'min-width')]).toEqual(['1', '0'])
  })

  it('shows a choice in SSIS Properties at once, without the fade of a hover', () => {
    const selected = base.find(rule => rule.selector.split(/,\s*/).includes('.ssis-props-sort-btn.is-active'))!.selector
    expect(selected).toContain('.ssis-props-sort-btn.is-active:hover:not(:disabled)')
    for (const selector of [selected, '.ssis-props-row.is-focused']) expect(value(selector, 'transition'), selector).toBe('none')
    expect(['background', 'color', 'border-color'].map(property => value(selected, property))).toEqual([
      'var(--varia-chip-activeBackground)', 'var(--varia-chip-activeForeground)', 'var(--varia-chip-activeBorder)'
    ])
  })

  it('writes the headings of groups in one style, in sentence case', () => {
    const heading = base.find(({ selector }) => selector.split(/,\s*/).includes('.properties-group-title') && selector.includes('.table-inspector-heading'))!
    expect(heading.declarations).toEqual([{ property: 'color', value: 'var(--varia-descriptionForeground)' }, { property: 'font-size', value: 'var(--varia-size-xs)' }, { property: 'line-height', value: 'var(--varia-line-xs)' }, { property: 'font-weight', value: '600' }])
    // A heading's own rule sets its box alone, so none can drift from the others.
    const names = new Set(heading.selector.split(/,\s*/))
    expect(names.size).toBeGreaterThan(25)
    expect(base.filter(rule => names.has(rule.selector) && rule.declarations.some(({ property }) => /^(?:color|font|line-height|letter-spacing|text-transform)/.test(property))).map(({ selector }) => selector)).toEqual([])
    // Capitals are for the headers of menus and pickers, for tags and for pills.
    const capitals = allRules.filter(({ declarations }) => declarations.some(({ property, value }) => property === 'text-transform' && value === 'uppercase')).map(({ selector }) => selector)
    expect(capitals.filter(selector => /\b(?:h[1-6]|legend)$|-(?:title|heading|eyebrow|subhead|cat|label)$/.test(selector))).toEqual([])
    expect(capitals.filter(selector => /-(?:head|header|hdr)$/.test(selector))).toEqual(['.plan-menu-header', '.results-choice-head', '.intellisense-popover-section-head', '.compare-group-head', '.multi-target-section-head', '.ssis-port-target-menu-hdr'])
    // Buttons and notes on a heading's line do not take its weight.
    for (const selector of ['.agent-steps-view', '.agent-flow-head button', '.agent-flow-sec-right']) expect(value(selector, 'font-weight'), selector).toBe('normal')
  })

  it('dims a page once: a dialog over another adds a third of the scrim, on a layer of its own', () => {
    const stacked = base.filter(({ selector }) => selector.includes('.modal-backdrop ~ .modal-backdrop'))
    expect(stacked.map(({ declarations }) => declarations.find(({ property }) => property === 'background')?.value)).toEqual(['none', 'var(--varia-dialog-backdropBackground)'])
    expect(stacked[1].declarations).toContainEqual({ property: 'opacity', value: '0.33' })
    expect(stacked.every(({ selector }) => selector.includes('body:has(.modal-backdrop:not(.sub-dialog-backdrop)) .sub-dialog-backdrop'))).toBe(true)
  })

  it('turns a disclosure\'s chevron down while it is open, in place of the browser\'s triangle', () => {
    expect(value('.ui-summary', 'list-style')).toBe('none')
    expect(value('details[open] > .ui-summary > .ui-summary-twisty', 'transform')).toBe('rotate(90deg)')
    // The text beside the chevron lays itself out: a folder's count at the far end.
    expect([value('.connect-folder-summary > .ui-summary-text', 'display'), value('.connect-folder-summary > .ui-summary-text', 'justify-content')]).toEqual(['flex', 'space-between'])
  })

  it('draws the same changed-operator bar inside either plan, clear of the sash and selection outline', () => {
    const bars = allRules.filter(rule => rule.selector.includes('[data-comparison-change]'))
    expect(bars.map(rule => rule.selector)).toEqual(['.comparison-viewers [data-comparison-change]::before'])
    expect(bars.flatMap(rule => rule.declarations)).toEqual(expect.arrayContaining([
      { property: 'content', value: "''" },
      { property: 'position', value: 'absolute' },
      { property: 'inset', value: '1px auto 1px 3px' },
      { property: 'border-left', value: '3px solid var(--varia-warningForeground)' }
    ]))
  })

  it('gives a plan comparison\'s inputs more of their row than the counts, and a narrow outline\'s operator count a line of its own', () => {
    const own = (selector: string, property: string) => allRules.filter(rule => rule.selector === selector && !rule.at.length).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value
    const grown = (selector: string) => { const [grow, , basis] = own(selector, 'flex')!.split(' '); return [Number(grow), parseFloat(basis)] }
    const [inputGrow, input] = grown('.comparison-input'), [pairGrow, pair] = grown('.comparison-pair')
    // Beside Object Explorer in a 1440 px window the row has 1160 px: a line then has room for "Right · Actual · Mode unavailable · completed · Partial execution".
    const free = 1160 - 2 * input - pair
    expect(free).toBeGreaterThanOrEqual(0)
    expect(input + free * inputGrow / (2 * inputGrow + pairGrow)).toBeGreaterThanOrEqual(345)
    expect(own('.comparison-input > span:last-child', 'text-overflow')).toBe('ellipsis')
    expect([own('.plan-outline-meta', 'container-type'), own('.plan-outline-meta', 'flex-wrap')]).toEqual(['inline-size', 'wrap'])
    expect(allRules.find(({ selector, at }) => selector === '.plan-outline-meta .plan-outline-summary' && at.length)?.declarations).toContainEqual({ property: 'flex-basis', value: '100%' })
  })

  it('draws a chevron on native Connect suggestion buttons without narrowing their hit areas', () => {
    const selector = '.connect-dialog input.ui-field[list]::-webkit-calendar-picker-indicator'
    expect(value(selector, 'appearance')).toBe('none')
    expect(value(selector, 'background')).toBe('currentColor')
    expect(value(selector, 'mask')).toMatch(/linear-gradient\(45deg[^)]*\) right 9px center \/ 5px 6px/)
    expect(value(selector, 'mask')).toMatch(/linear-gradient\(-45deg[^)]*\) right 4px center \/ 5px 6px/)
    expect(value(selector, 'width')).toBe('20px')
    expect(value(selector, 'min-height')).toBe('calc(var(--ui-control-height) - var(--varia-space-0))')
    expect(value(selector, 'cursor')).toBe('pointer')
    // A clip path shrinks hit testing to the painted strokes. A mask leaves the entire button clickable.
    expect(value(selector, 'clip-path')).toBeUndefined()
    expect(value(selector, 'pointer-events')).not.toBe('none')
    const forced = rules.find(rule => rule.selector === selector && rule.at.includes('@media (forced-colors: active)'))
    expect(forced?.declarations).toEqual(expect.arrayContaining([
      { property: 'forced-color-adjust', value: 'none' }, { property: 'background', value: 'CanvasText' }
    ]))
  })

  it('tells a chosen color from the focused one: a check mark or a neutral ring, never the accent', () => {
    expect(value('.connect-swatch-btn > .codicon', 'color')).toBe('var(--varia-editorWidget-background)')
    expect(['display', 'align-items', 'justify-content'].map(property => value('.connect-swatch-btn', property))).toEqual(['inline-flex', 'center', 'center'])
    const chosen = allRules.filter(({ selector }) => /swatch[\w-]*\.is-(?:active|selected)/.test(selector))
    expect(chosen.length).toBeGreaterThan(0)
    expect(chosen.flatMap(({ declarations }) => declarations).filter(({ value }) => /focusBorder|Highlight/.test(value))).toEqual([])
  })

  it('draws the chosen card of Options and SSIS Studio in one style, also while hovered', () => {
    const cards = ['.options-theme-card[aria-checked="true"]', '.tab-style-card.is-active', '.ssis-rhost-mode-card.is-selected']
    const styled = base.filter(({ selector }) => cards.some(card => selector.includes(card)) && !/tab-style-card-(?:top|sub)/.test(selector))
    expect(styled.map(({ selector }) => selector)).toEqual([cards.join(', '), `button:is(${cards.join(', ')}):hover:not(:disabled)`])
    expect(value(cards.join(', '), 'box-shadow')).toBe('inset 0 0 0 1px var(--varia-chip-activeBorder)')
    for (const { declarations } of styled) {
      expect(declarations).toContainEqual({ property: 'background', value: 'var(--varia-chip-activeBackground)' })
      expect(declarations).toContainEqual({ property: 'transition', value: 'none' })
    }
  })

  it('lets no current-line highlight add to the tint of an added or removed line', () => {
    expect(value('.monaco-diff-editor .view-overlays > div:has(> .line-insert, > .line-delete) > .current-line', 'background')).toBe('none')
  })

  it('leaves the Messages text to the editor\'s high-contrast colors in forced colors', () => {
    const colored = rules.filter(({ selector, declarations }) => selector.includes('.messages-monaco .monaco-editor') && declarations.some(({ property }) => /^(?:background-)?color$/.test(property)))
    expect(colored.length).toBeGreaterThan(0)
    expect(colored.filter(({ at }) => !at.includes('@media (forced-colors: none)')).map(({ selector }) => selector)).toEqual([])
  })
  it('dims disabled New Database and Attach grid cells and frames secondary action buttons (UI-297, UI-298)', () => {
    const partValue = (selector: string, property: string) =>
      base.find(rule => rule.selector.split(/,\s*/).includes(selector))?.declarations.find(decl => decl.property === property)?.value
    for (const selector of ['.new-database-cell:disabled', '.attach-database-cell:disabled']) {
      expect(partValue(selector, 'opacity'), selector).toBe('.5')
    }
    for (const selector of ['.new-database-grid-bar > button', '.restore-media-buttons > button', '.restore-plan-row > button', '.dependencies-status > .peek-action']) {
      expect(partValue(selector, 'border-color'), selector).toBe('var(--varia-button-border)')
    }
  })
})

describe('selectors', () => {
  // Chromium files a rule under a class, attribute, tag or id of the last part of its selector, inside an :is() or :where() only
  // where that has one alternative, and tests a rule without one against every element of the page.
  const lastPart = (selector: string) => {
    let depth = 0, start = 0
    for (let index = 0; index < selector.length; index++) {
      if ('(['.includes(selector[index])) depth++
      else if (')]'.includes(selector[index])) depth--
      else if (!depth && /[\s>+~]/.test(selector[index])) start = index + 1
    }
    return selector.slice(start)
  }
  const filed = (part: string): boolean => {
    let own = '', index = 0
    while (index < part.length) {
      const name = /^:([\w-]+)\(/.exec(part.slice(index))
      if (!name) { own += part[index++]; continue }
      let end = index + name[0].length
      for (let depth = 1; depth; end++) depth += part[end] === '(' ? 1 : part[end] === ')' ? -1 : 0
      const inner = selectorParts(part.slice(index + name[0].length, end - 1))
      if (/^(?:is|where)$/.test(name[1]) && inner.length === 1 && filed(lastPart(inner[0]))) return true
      index = end
    }
    return /^[a-z]|[.#[]|::|:focus-visible|:root/i.test(own.replace(/::(?:before|after)/, ''))
  }

  it('ends every selector in a class, attribute or tag, so that a change to the page is not tested against all of them', () => {
    expect(['.a > .b', 'td', '.a [b]', '.a > :where(span)', ':is(.a, .b) > c:hover', ':focus-visible', '.a::before'].filter(part => !filed(lastPart(part)))).toEqual([])
    expect([':is(.a, .b)', '.a > *', '.a > :first-child', '.a > :not(.b)', ':has(> .a)', '.a > *::before'].filter(part => filed(lastPart(part)))).toEqual([])
    const files = globSync('src/renderer/src/**/*.css')
    expect(files.length).toBeGreaterThan(5)
    // Rules for forced colors cost nothing without them. These few style whatever element is there; do not add to them: split a
    // list instead of ending in it, or name the tags in a :where(), which weighs nothing.
    const open = files.flatMap(name => cssRules(readFileSync(name, 'utf8')))
      .filter(({ at }) => !at.some(rule => /forced-colors: active|@keyframes/.test(rule))).flatMap(({ selector }) => selectorParts(selector)).filter(selector => !selector.startsWith('@') && !filed(lastPart(selector)))
    expect([...new Set(open)].sort()).toEqual([
      '*',
      '.agent-job-history-head > :last-child',
      '.bq-plan-timeline[data-collapsed] .bq-plan-timeline-stats > :not(:last-child)',
      '.editor-overflow-widgets > div > *',
      '.explorer-tree[data-peek-armed] .explorer-row[data-peekable] *',
      '.lfv-run > :first-child',
      '.lfv-tools > *',
      '.messages-job-dock-body > :first-child',
      '.messages-job-dock[data-compact] > .messages-job-dock-body > :first-child',
      '.options-row :disabled:not(.ui-field)',
      '.query-bar > *',
      '.results-main > :not(.profile-panel)',
      '.rg.rg-border-hover .rg-head *',
      '.rg.rg-resizing *',
      '.scroll-strip-content > *',
      '.ssis-diff-view.is-hidden *',
      '.ssis-dock .dv-render-overlay[style*="visibility: hidden"] *',
      '.ssis-page > *',
      '.status-bar > :not(.status-scripting)',
      '.sub-dialog-body[tabindex="0"] > *',
      '.workspace-layer[data-active="false"] *'
    ])
  })
})

describe('forced colors', () => {
  const forced = rules.filter(({ at }) => at.includes('@media (forced-colors: active)'))
  const having = (selector: string, property: string, expected: string) => forced.some(rule => rule.selector.includes(selector) && rule.declarations.some(item => item.property === property && item.value === expected))

  /** The state a selector's last element is in and the class that names the element, its own or its nearest ancestor's. */
  const stateOf = (selector: string) => {
    const elements = selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, '').replaceAll("'", '"').split(/[\s>+~]+/).filter(Boolean)
    const state = /\.(?:is-(?:selected|active|pressed|current|open|on|following)|active|selected|current)(?![\w-])|\[(?:aria-(?:selected|pressed|checked)="true"|aria-current(?:="\w+")?|data-(?:holds-)?selected)\]/.exec(elements.at(-1) ?? '')?.[0]
    if (!state) return []
    const classes = (element: string) => element.replace(state, '').match(/\.[\w-]+/g) ?? []
    const own = classes(elements.at(-1)!)
    const shared = new Set(['.icon-button', '.ui-button', '.results-icon-toggle', '.results-choice-trigger', '.activity-tool'])
    const specific = own.filter(name => !shared.has(name))
    if (specific.length) return specific.map(name => `${name}${state}`)
    const parent = elements.slice(0, -1).flatMap(classes).slice(-1)
    if (own.length && parent.length) return own.map(name => `${parent[0]} ${name}${state}`)
    const names = own.length ? own : parent
    return names.map(name => `${name}${own.length ? '' : ' *'}${state}`)
  }

  it('marks every state that a theme fill or border shows, since forced colors repaint both', () => {
    const marked = new Set(allRules.filter(({ at, declarations }) => at.includes('@media (forced-colors: active)') && declarations.some(({ value }) => /Highlight|CanvasText/.test(value)))
      .flatMap(({ selector }) => selectorAlternatives(selector)).flatMap(stateOf))
    const shownOtherwise = new Set([
      '.monaco-preview-indent.is-active', // a picture of the editor's indentation guide
      '.ssis-port-badge-btn.is-pressed', // also an .ssis-run-btn.is-pressed
      '.title-bar-menus *.active' // marked by its aria-expanded
    ])
    const drawn = allRules.filter(({ at, declarations }) => !at.includes('@media (forced-colors: active)')
      && declarations.some(({ property, value }) => /^(?:background|border|box-shadow|outline)/.test(property) && value.includes('var(--varia-')))
      .flatMap(({ selector }) => selectorAlternatives(selector)).filter(selector => stateOf(selector).length)
    expect(drawn.length).toBeGreaterThan(150)
    // The rule of a shared class marks a control that adds a class of its own, as long as it wins over the theme's rule for that,
    // also over one in a container query.
    const sharedMark = (selector: string) => { const path = selectorPath(selector); return !!path && [false, true].every(conditional => computed(withNegations(path.at(-1)!), true, path.slice(0, -1), conditional).get('background-color') === 'Highlight') }
    expect([...new Set(drawn.filter(selector => !stateOf(selector).some(state => marked.has(state) || shownOtherwise.has(state)) && !sharedMark(selector)))]).toEqual([])
  })

  it('keeps the selected fill of every pressed or selected button under the pointer, including shared icon toggles', () => {
    const selectedState = /^\[aria-(?:pressed|selected)="true"\]$/, mark = /^(?:\[data-|\[aria-disabled=|\.is-)/
    const attribute = (token: string) => /^\[([\w-]+)/.exec(token)?.[1]
    // Every selector of the stylesheet that names a button in a state: the ancestors it names, and the button's own simple selectors without the pointer.
    const subjects = allRules.flatMap(({ selector }) => selectorAlternatives(selector)).flatMap(selector => {
      const path = selectorPath(selector), own = path?.at(-1)?.filter(token => !token.startsWith(':'))
      return path && own?.some(token => selectedState.test(token) || mark.test(token)) ? [{ ancestors: path.slice(0, -1), own }] : []
    })
    // Object Explorer's rows are no buttons, though the copy of a server's row pinned at an edge is one; that copy is never selected this way.
    const isButton = (own: readonly string[]) => !own.includes('.explorer-row') && (own[0] === 'button' || own.some(token => token.startsWith('.') && buttons.has(token.slice(1))))
    const classes = (own: readonly string[]) => own.filter(token => token.startsWith('.') && !token.startsWith('.is-'))
    const elements = new Map<string, { ancestors: string[][]; own: string[] }>()
    const add = (ancestors: string[][], tokens: readonly string[]) => {
      const own = [...new Set(['button', ...tokens])]
      elements.set(JSON.stringify([ancestors, [...own].sort()]), { ancestors, own })
    }
    for (const { ancestors, own } of subjects) {
      if (!isButton(own) || !own.some(token => selectedState.test(token))) continue
      add(ancestors, own)
      // The same button with each other mark the stylesheet knows on it: a deadlock's victim, a choice that is not the default.
      for (const other of subjects) {
        const sameButton = classes(own).length ? classes(other.own).some(name => own.includes(name)) : JSON.stringify(other.ancestors) === JSON.stringify(ancestors)
        const added = other.own.filter(token => mark.test(token) && !own.includes(token))
        if (sameButton && added.length && !added.some(token => token.startsWith('[') && own.some(mine => attribute(mine) === attribute(token)))) add(other.ancestors.length ? other.ancestors : ancestors, [...own, ...added])
      }
    }
    for (const own of [['.deadlock-node-chip', '[aria-selected="true"]', '[data-victim]'], ['.column-picker-pin', '[aria-pressed="true"]'], ['.fleet-server-chip', '[aria-pressed="true"]', '[data-issue]']]) {
      expect([...elements.keys()]).toContain(JSON.stringify([[], ['button', ...own].sort()]))
    }
    // The results toolbar's open menus share the rule of its pressed buttons, but one set to a choice has a fill of its own.
    for (const marks of [[], ['[data-active]']]) add([['.results-segments']], ['.results-choice-trigger', '[aria-expanded="true"]', ...marks])
    // Under the pointer a selected button keeps the colors it has at rest, in the theme's and in the system's.
    const changed: string[] = []
    for (const { ancestors, own } of elements.values()) {
      for (const forcedColors of [false, true]) {
        const at = (tokens: readonly string[]) => computed(withNegations(tokens), forcedColors, ancestors)
        const rest = at(own), hovered = at([...own, ':hover'])
        if (/^(?:none|transparent|undefined)$/.test(`${rest.get('background-color')}`)) continue
        for (const property of ['background-color', 'color', 'border-color', 'forced-color-adjust']) {
          if (rest.get(property) === hovered.get(property)) continue
          // A border that answers the pointer the same way on the button unselected marks no selection.
          const plain = own.filter(token => !selectedState.test(token))
          if (property === 'border-color' && at(plain).get(property) === rest.get(property) && at([...plain, ':hover']).get(property) === hovered.get(property)) continue
          changed.push(`${[...ancestors, own].map(tokens => tokens.join('')).join(' ')}${forcedColors ? ' (forced colors)' : ''} ${property}: ${rest.get(property)} -> ${hovered.get(property)}`)
        }
      }
    }
    expect(changed).toEqual([])
  })

  it('draws no focus outline on Dockview pane containers, pads the on-disk search note, and sizes Peek/Table Dependencies asymmetrically', () => {
    expect(value('.dv-render-overlay', 'outline')).toBe('none')
    const onDisk = computed(['.object-search-on-disk'], false, [['.object-search-pane']])
    expect(onDisk.get('padding')).toBe('var(--varia-space-1) var(--varia-space-2) 0')
    expect(onDisk.get('padding-bottom')).toBe('var(--varia-space-1)')
    for (const [grid, first] of [['.peek-dep-cols', '.peek-dep-cols > .peek-dep-section:first-child'], ['.table-inspector-deps', '.table-inspector-deps > section:first-child']]) {
      expect(value(grid, 'grid-template-columns'), grid).toBe('fit-content(50%) minmax(0, 1fr)')
      expect(value(first, 'min-width'), first).toBe('220px')
      const narrow = rules.filter(({ at, selector }) => at.includes('@container inspector-pane (max-width: 455px)') && (selector === grid || selector === first))
      expect(narrow.find(({ selector }) => selector === grid)?.declarations, grid).toContainEqual({ property: 'grid-template-columns', value: 'minmax(0, 1fr)' })
      expect(narrow.find(({ selector }) => selector === first)?.declarations, first).toContainEqual({ property: 'min-width', value: '0' })
    }
  })

  it('fills every pressed icon button consistently, at rest and under the pointer', () => {
    const shared = 'button.icon-button[aria-pressed="true"]'
    expect([value(shared, 'background'), value(shared, 'color'), value(shared, 'transition')])
      .toEqual(['var(--varia-list-inactiveSelectionBackground)', 'var(--varia-list-inactiveSelectionForeground)', 'none'])
    for (const ancestor of [['.profile-head'], ['.cell-preview-actions'], ['.table-designer-toolbar'], ['.table-designer-section-head'], ['.object-search-tab-status']]) {
      const rest = computed(['button', '.icon-button', '[aria-pressed="true"]'], false, [ancestor])
      const hover = computed(['button', '.icon-button', '[aria-pressed="true"]', ':hover', ':not(:disabled)'], false, [ancestor])
      expect([rest.get('background-color'), rest.get('color')], ancestor[0]).toEqual(['var(--varia-list-inactiveSelectionBackground)', 'var(--varia-list-inactiveSelectionForeground)'])
      expect([hover.get('background-color'), hover.get('color')], ancestor[0]).toEqual(['var(--varia-list-inactiveSelectionBackground)', 'var(--varia-list-inactiveSelectionForeground)'])
    }
    // Under forced colors, enabled pressed icon buttons take Highlight/HighlightText while disabled pressed ones are gray on the page, as every disabled control.
    for (const ancestors of [[], [['.explorer-toolbar']]]) {
      const enabled = computed(['button', '.icon-button', '[aria-pressed="true"]', ':not(:disabled)', ':not([aria-disabled="true"])'], true, ancestors)
      expect([enabled.get('background-color'), enabled.get('color'), enabled.get('forced-color-adjust')]).toEqual(['Highlight', 'HighlightText', 'none'])
      for (const dis of [':disabled', '[aria-disabled="true"]']) {
        const disabled = computed(['button', '.icon-button', '[aria-pressed="true"]', dis], true, ancestors)
        expect([disabled.get('background-color'), disabled.get('color'), disabled.get('opacity')], `${ancestors.flat().join(' ')} ${dis}`).toEqual(['Canvas !important', 'GrayText !important', '1 !important'])
      }
    }
  })

  it('marks what is selected or switched on with the system selection colors', () => {
    const selected = ['.icon-button[aria-pressed="true"]', 'button.ui-button[aria-pressed="true"]', '.connection-list-row.selected', '.plan-tools button[aria-pressed="true"]',
      '.deadlock-recent-item[aria-selected="true"]', '.deadlock-node-chip[aria-selected="true"]', '.deadlock-matrix tbody tr[data-selected]', '.qs-plan-legend-pill.is-selected',
      '.ssis-tree-row.is-selected', '.output-views button.active', '.ssis-sub-tab.is-active', '.ssis-dock-tab.is-active', '.ssis-hud-btn.is-active', '.ssis-props-sort-btn.is-active',
      '.ssis-script-ed-mode-card.is-active', '.ssis-lineage-hop.is-selected', '.object-dialog-pages > button[aria-current="page"]', '.quick-input-row.active']
    // SSIS Studio lists its pressed buttons once, for their hover; each needs the system colors too.
    const studio = base.filter(({ selector }) => selector.includes('button.ssis-sub-tab.is-active:hover'))
      .flatMap(({ selector }) => [...selector.matchAll(/button(\.ssis-[\w-]+\.is-\w+):hover/g)].map(match => match[1]))
    expect(studio.length).toBeGreaterThan(10)
    expect(studio).toContain('.ssis-exec-filter-btn.is-active')
    expect([...selected, ...studio].filter(selector => !having(selector, 'background', 'Highlight') || !having(selector, 'forced-color-adjust', 'none'))).toEqual([])
    // The row's buttons lie over the end of its name and cover it with the row's fill, which they take from this property.
    expect(having('.ssis-tree-row.is-selected', '--ssis-row-background', 'Highlight')).toBe(true)
  })

  it('leaves the focus ring of a selected SSIS tree row and those of the buttons over it whole', () => {
    const ring = forced.find(({ selector }) => selector.includes('.ssis-tree-row.is-selected') && selector.includes(':focus-visible'))?.declarations
    const px = (property: string) => Number(/-?\d+/.exec(ring?.find(item => item.property === property)?.value ?? '')?.[0])
    const inner = `${-px('outline-offset')}px`
    expect([px('outline'), inner]).toEqual([2, '3px'])
    for (const side of ['top', 'bottom']) expect(having('.ssis-tree-row.is-selected .ssis-tree-acts', side, inner), side).toBe(true)
    // The minimum height every button shares would win over the height, and the button would stick out of its row.
    const height = Number.parseInt(value('.ssis-tree-row', 'height')!)
    expect(Number.parseInt(value('.ssis-tree-badges .icon-button', 'height')!)).toBeLessThanOrEqual(height)
    expect(value('.ssis-tree-badges .icon-button', 'min-height')).toBe('0')
  })

  it('draws the focus ring of a control filled with the selection color in the color of its text', () => {
    const rings = ['.explorer-toolbar .icon-button[aria-pressed="true"]:not(:disabled):not([aria-disabled="true"])', '.chip.options-monaco-preview-toggle[aria-expanded="true"]', '.chip[aria-pressed="true"]', '.document-verb[aria-pressed="true"]',
      '.segmented-option[aria-checked="true"]', '.tab-style-card.is-active', '.query-bar-action.query-lock-button', '.plan-tools .plan-missing-index-chip']
    const ring = (selector: string) => forced.filter(rule => rule.selector === `${selector}:focus-visible`).flatMap(({ declarations }) => declarations).filter(({ property }) => property.startsWith('outline') && property !== 'outline-offset').at(-1)?.value
    expect(rings.filter(selector => !/^(?:HighlightText|currentColor)$/.test(ring(selector) ?? ''))).toEqual([])
    // A disabled one of the buttons that stay in the tab order is gray, as the system's.
    expect(having('.qh-options-actions > .ui-button[aria-disabled="true"]', 'color', 'GrayText')).toBe(true)
    // The theme fades it at rest and under the pointer; both keep the full strength of that gray here.
    const estimate = '.estimated-plan-popover-actions > .ui-button[aria-disabled="true"]'
    for (const selector of [estimate, `${estimate}:hover`]) {
      const own = forced.filter(rule => selectorAlternatives(rule.selector).includes(selector)).flatMap(({ declarations }) => declarations)
      expect(own, selector).toEqual(expect.arrayContaining([{ property: 'color', value: 'GrayText' }, { property: 'opacity', value: '1' }]))
    }
    // Nor does its label take the hover color in the themes.
    expect(value(`${estimate}, ${estimate}:hover`, 'color')).toBe('var(--varia-button-secondaryForeground)')
  })

  it('draws no ring in a color of the theme, or of the fill, on any control filled with the selection color', () => {
    const sources = globSync('src/renderer/src/**/*.tsx').map(file => new Set(readFileSync(file, 'utf8').match(/[\w-]+/g)))
    const names = (tokens: readonly string[]) => tokens.filter(token => token.startsWith('.')).map(token => token.slice(1))
    /** Whether some source file names the classes of both, so that the control may lie in that place. */
    const together = (path: readonly string[], place: readonly string[]) => names(path).length > 0 && names(place).length > 0 && sources.some(words => [...names(path), ...names(place)].every(name => words.has(name)))
    const simple = (tokens: readonly string[]) => tokens.filter(token => !/^:(?:not|hover|focus)/.test(token))
    // The places whose buttons, whatever their class, have a ring of their own.
    const places = allRules.flatMap(({ selector, declarations }) => declarations.some(({ property }) => /^outline(?:-color)?$/.test(property)) ? selectorAlternatives(selector) : [])
      .flatMap(selector => { const path = selectorPath(selector); return path && path.length > 1 && path.at(-1)!.includes(':focus-visible') && !names(path.at(-1)!).length ? [path.slice(0, -1).map(simple)] : [] })
    expect(places).toContainEqual([['.rg-compare-bar']])
    // Data and colors to pick from, whose ring lies on the page.
    const outside = new Set(['.ssis-history-bar', '.connect-swatch-btn', '.tab-studio-swatch'])
    const filled = forced.filter(({ declarations }) => declarations.some(({ property, value }) => /^background(?:-color)?$/.test(property) && value === 'Highlight')).flatMap(({ selector }) => selectorAlternatives(selector))
      .flatMap(selector => { const path = selectorPath(selector); return path ? [path.map(simple)] : [] })
      .filter(path => path.at(-1)!.length && !path.at(-1)!.some(token => token.startsWith('::') || outside.has(token)) && (path.at(-1)![0] === 'button' || names(path.at(-1)!).some(name => buttons.has(name))))
    expect(filled.length).toBeGreaterThan(100)
    const wrong = new Set<string>()
    for (const path of filled) {
      const own = withNegations([...new Set(['button', ...path.at(-1)!, ':focus', ':focus-visible'])])
      for (const ancestors of [path.slice(0, -1), ...places.filter(place => together(path.flat(), place.flat())).map(place => [...place, ...path.slice(0, -1)])]) for (const conditional of [false, true]) {
        const style = computed(own, true, ancestors, conditional), ring = style.get('outline-color') ?? ''
        if (style.get('background-color') === 'Highlight' && /var\(|(?<![\w-])Highlight(?!\w)/.test(ring)) wrong.add(`${[...ancestors, path.at(-1)!].map(tokens => tokens.join('')).join(' ')}: ${ring}`)
      }
    }
    expect([...wrong].sort()).toEqual([])
  })

  it('fills the chosen page and cards of Options with the selection color, also right after a click', () => {
    // The rules that apply to a focused, selected page; the list's own weight only adds to what is counted here.
    const row = ['[role="treeitem"]', '[aria-selected="true"]', ':focus']
    const applies = (selector: string) => selector.startsWith('.options-pages ') && (selector.slice(15).match(/\[[^\]]*\]|:[\w-]+(?:\([^)]*\))?/g) ?? []).join('') === selector.slice(15) && (selector.slice(15).match(/\[[^\]]*\]|:[\w-]+/g) ?? []).every(part => row.includes(part))
    const winner = (property: string) => rules.filter(({ at }) => !at.length || at.includes('@media (forced-colors: active)')).flatMap(({ selector, declarations }) => selectorAlternatives(selector).map(part => part.trim()).filter(applies)
      .flatMap(part => declarations.filter(item => item.property === property).map(item => ({ value: item.value, weight: specificity(part) })))).reduce<{ value: string; weight: [number, number, number] } | undefined>((best, item) => best && compare(item.weight, best.weight) < 0 ? best : item, undefined)?.value
    expect(['background', 'color', 'forced-color-adjust'].map(winner)).toEqual(['Highlight', 'HighlightText', 'none'])
    for (const card of ['.options-theme-card[aria-checked="true"]', '.tab-style-card.is-active', '.ssis-rhost-mode-card.is-selected']) expect([having(card, 'background', 'Highlight'), having(card, 'color', 'HighlightText')], card).toEqual([true, true])
    // The small pictures of the themes are what is chosen from, and keep their colors.
    expect(having('.options-theme-preview', 'forced-color-adjust', 'none')).toBe(true)
  })

  it('underlines only the open tab of every strip whose closed tabs hide a transparent border', () => {
    const strips = base.filter(({ selector, declarations }) => /(?:tab|tabs > button|\[role="tab"\])$/.test(selector) && declarations.some(({ property, value }) => property === 'border-bottom' && value === '2px solid transparent')).map(({ selector }) => selector)
    expect(strips).toEqual(['.object-dialog-tabs > button', '.page-tab'])
    // A page's tabs may lie over the line under their strip, so theirs give up the border instead of painting it with the page's color.
    const closed = (selector: string) => having(selector, 'border-bottom-color', 'Canvas') || having(`${selector}:not([aria-selected="true"])`, 'border-bottom-width', '0')
    expect(strips.filter(selector => !closed(selector) || !having(`${selector}[aria-selected="true"]`, 'border-bottom-color', 'Highlight'))).toEqual([])
  })

  it('keeps the keys and swatches that carry a color, and tells run outcomes apart by the pattern the chart draws', () => {
    expect(['.status-dot', '.connect-live-dot', '.connection-swatch', '.connect-swatch-btn', '.tab-studio-swatch', '.deadlock-legend-line', '.agent-job-history-legend', '.bq-timeline-key', '.ssis-cmp-bar', '.bq-plan-phase-bar > i'].filter(selector => !having(selector, 'forced-color-adjust', 'none'))).toEqual([])
    // A dot is nothing but its fill, which forced colors would paint over.
    const dot = /\.[\w-]+-dot(?![\w-])/g, ends = (selector: string) => selectorParts(selector).flatMap(part => part.split(/[\s>+~]+/).at(-1)!.replace(/::?[\w-]+(\(.*\))?/g, '').match(dot) ?? [])
    const filled = new Set(allRules.filter(({ at, declarations }) => !at.includes('@media (forced-colors: active)') && declarations.some(({ property, value }) => /^background(-color)?$/.test(property) && value !== 'transparent')).flatMap(({ selector }) => ends(selector)))
    const kept = new Set(allRules.filter(({ declarations }) => declarations.some(({ property, value }) => property === 'forced-color-adjust' && value === 'none')).flatMap(({ selector }) => ends(selector)))
    expect(filled.size).toBeGreaterThan(20)
    expect([...filled].filter(name => !kept.has(name))).toEqual([])
    // The chosen card opts out of forced colors, and its pill with it: both take the system's pair, not the theme's colors.
    expect([having('.tab-style-card.is-active .status-pill', 'background', 'Highlight'), having('.tab-style-card.is-active .status-pill', 'color', 'HighlightText')]).toEqual([true, true])
    // Wherever a connection's color shows, not in the query bar alone.
    expect(forced.some(({ selector, declarations }) => selectorParts(selector).includes('.connection-swatch') && declarations.some(({ property }) => property === 'forced-color-adjust'))).toBe(true)
    const outcomes = Object.keys(outcomePattern).map(outcome => JSON.stringify(forced.find(({ selector }) => selector.startsWith(':is(.agent-job-history-legend') && selector.includes(`"${outcome}"`))?.declarations.filter(({ property }) => property !== 'box-shadow')))
    expect(new Set(outcomes).size).toBe(outcomes.length)
    expect(outcomes).not.toContain(undefined)
    expect(new Set(Object.values(outcomePattern)).size).toBe(outcomes.length)
    // The SSIS key and its bars: each outcome's own rule, which the theme's rule for that outcome would otherwise outrank.
    const background = (selector: string) => forced.filter(rule => selectorParts(rule.selector).includes(selector)).flatMap(rule => rule.declarations).filter(({ property }) => property === 'background').at(-1)?.value
    const bar = '.ssis-history-plot > .ssis-history-bar[data-outcome'
    for (const outcome of ['succeeded', 'failed', 'canceled', 'running']) {
      const key = background(`.ssis-history-legend i[data-outcome="${outcome}"]`)
      expect(key, outcome).toBeDefined()
      expect(key, outcome).toBe(background(`${bar}="${outcome}"]`) ?? background(`${bar}]`))
    }
    expect(background('.ssis-history-legend .ssis-history-key-warnings')).toBe(background('.ssis-history-bar[data-warnings]::after'))
  })

  it('keeps the bars and color dots inside a selected row, in colors that show on its fill', () => {
    const cleared = forced.filter(({ at, declarations }) => declarations.some(({ property, value }) => property === 'background-color' && value === 'transparent !important') && !at.includes('@layer held'))
    expect(cleared).toHaveLength(1)
    expect(/:not\(([^()]*)\)$/.exec(cleared[0].selector)?.[1].split(', ')).toEqual(expect.arrayContaining(['.connection-swatch', '.live-dot', '.ssis-corner-count', '.ssis-sol-color-dot', '.agent-step-track > i']))
    const marks = (selector: string) => forced.find(rule => rule.selector === selector)?.declarations.map(({ value }) => value)
    expect(marks('.agent-job-history-legend, .agent-step-track')).toEqual(['CanvasText', 'Canvas'])
    expect(marks('.agent-job-history-steps tr[aria-selected="true"] .agent-step-track')).toEqual(['HighlightText', 'Highlight'])
    // Over the icon of a chosen button: the dot of a live run, and the disc that parts a dot or a count from the icon.
    const inside = (mark: string) => forced.find(({ selector }) => selector.includes('.ssis-dock-tab.is-active') && selector.includes('.ssis-run-btn.is-pressed') && selector.endsWith(` ${mark}`))?.declarations.map(({ value }) => value)
    expect(inside('.live-dot')).toEqual(['HighlightText'])
    expect(inside('.ssis-corner-count')).toEqual(['Highlight', '0 0 0 1px Highlight'])
    // The dots of a pressed Portability button and of a chosen file.
    const dots = ['.ssis-port-dot', '.ssis-port-mig-changed-dot']
    expect(/:not\(([^()]*)\)$/.exec(cleared[0].selector)?.[1].split(', ')).toEqual(expect.arrayContaining(dots))
    expect(dots.map(dot => forced.some(({ selector, declarations }) => selector.includes('.ssis-sub-tab.is-active') && selector.includes('.ssis-run-btn.is-pressed') && selectorParts(selector).some(part => part.endsWith(` ${dot}`)) && declarations.some(({ property, value: set }) => property === 'background' && set === 'HighlightText')))).toEqual([true, true])
  })

  it('draws the dot of a tab in the color that shows on the tab, chosen or not', () => {
    const dot = (name: string, tab: string[]) => { const style = computed([name], true, [tab]); return [style.get('forced-color-adjust'), style.get('background-color')] }
    expect(dot('.inspector-tab-dot', ['.page-tab', '.inspector-tab', '[aria-selected="false"]'])).toEqual(['none', 'CanvasText'])
    expect(dot('.inspector-tab-dot', ['.page-tab', '.inspector-tab', '[aria-selected="true"]'])).toEqual(['none', 'HighlightText'])
    expect(dot('.rt-dot', ['.rt-view', '[data-selected]'])).toEqual(['none', 'HighlightText'])
    // The same dot in the menu of the tabs that do not fit, whose chosen row clears what lies in it.
    expect(dot('.inspector-tab-dot', ['.inspector-tab-menu-item', '[aria-checked="false"]'])).toEqual(['none', 'CanvasText'])
    expect(dot('.inspector-tab-dot', ['.inspector-tab-menu-item', '[aria-checked="true"]'])).toEqual(['none', 'HighlightText'])
  })

  it('draws each part of the memory bars and its key in one pattern of system colors, and in one theme color otherwise', () => {
    const parts = ['raw', 'names', 'packed', 'definitions', 'cache', 'records', 'window', 'listings', 'leased', 'stubs', 'reading', 'returned']
    for (const part of parts) for (const system of [false, true]) {
      const bar = computed(['span', `[data-part="${part}"]`], system, [['.memory-bar']]).get('background-color')
      expect(bar, part).toBeDefined()
      expect(computed(['.memory-swatch', `[data-part="${part}"]`], system).get('background-color'), part).toBe(bar)
      if (system) expect(bar, part).toMatch(/^(?!.*(?:var\(|transparent)).*CanvasText/)
    }
  })

  it('never takes the ring of a button that keeps its own colors from the theme', () => {
    const own = forced.filter(({ declarations }) => declarations.some(({ property, value }) => property === 'forced-color-adjust' && value === 'none') && !declarations.some(({ property }) => property === 'color'))
      .flatMap(({ selector }) => selectorAlternatives(selector)).map(selector => /\.([\w-]+)(?:\[[^\]]*\])*$/.exec(selector)?.[1]).filter(name => name !== undefined && buttons.has(name))
    expect(own).toEqual(expect.arrayContaining(['connect-swatch-btn', 'tab-studio-swatch']))
    const system = /(?:^| )(?:CanvasText|Highlight|HighlightText|ButtonText)$/
    expect(own.filter(name => !forced.some(({ selector, declarations }) => selector.includes(`.${name}:focus-visible`) && declarations.some(({ property, value }) => /^outline(?:-color)?$/.test(property) && system.test(value))))).toEqual([])
  })

  it('writes all of a selected Query History entry in the selection\'s text color', () => {
    // Its connection, time and counts have theme colors of their own, which only the rule for what lies inside a selected item replaces.
    const inside = forced.filter(({ selector, declarations }) => selector.includes(' :not(.connection-swatch') && declarations.some(({ property, value: set }) => property === 'color' && set.startsWith('HighlightText')))
    expect(inside.map(({ selector }) => selector.includes('.qh-item.is-selected'))).toEqual([true])
    const card = computed(['.qh-item', '.is-selected'], true)
    expect([card.get('background-color'), card.get('color'), card.get('forced-color-adjust')]).toEqual(['Highlight', 'HighlightText', 'none'])
  })

  it('shows every splitter between panes: a line at rest and the selection\'s color under the pointer or with focus', () => {
    const splitters = ['.output-sash', '.rs-splitter', '.table-designer-splitter', '.messages-job-dock-splitter', '.document-script-splitter', '.object-search-splitter', '.object-search-details-sash']
    for (const splitter of splitters) for (const state of [':hover', ':focus-visible', ':active']) {
      // The `background` shorthand clears the line, too.
      const style = computed([splitter, ':not([data-inert])', state], true)
      expect([style.get('background-color'), style.get('forced-color-adjust')], splitter + state).toEqual(['Highlight', 'none'])
    }
    const line = 'linear-gradient(CanvasText, CanvasText)'
    expect(['.rs-splitter', '.table-designer-splitter'].map(splitter => computed([splitter], true).get('--splitter-line'))).toEqual(Array(2).fill(`${line} center / 100% 1px no-repeat`))
    expect(computed(['.output-sash'], true).get('background-image')).toBe(line)
    // The others lie on their pane's own border.
    for (const [direction, size, position] of [['.dv-horizontal', '1px 100%', '2px 0'], ['.dv-vertical', '100% 1px', '0 2px']]) {
      const sash = (...state: string[]) => computed(['.dv-sash', ...state], true, [['.varia-dock'], ['.dv-split-view-container', direction], ['.dv-sash-container']])
      const style = sash()
      // On the first pixel of the pane after it, whose own lines it then meets.
      expect([style.get('background-image'), style.get('background-size'), style.get('background-position')], direction).toEqual([line, size, position])
      expect([style.get('--dv-active-sash-color'), style.get('forced-color-adjust'), sash(':hover').get('background-image')], direction).toEqual(['Highlight', 'none', 'none'])
    }
  })

  it('writes the query hints in system colors, although the editor opts out of forced colors', () => {
    const inline = computed(['.query-hint-inline'], true, [['.monaco-editor']])
    // Each label also has a rule of its own with its colors, made while the app runs.
    expect([inline.get('color'), inline.get('--hint-fill')]).toEqual(['GrayText !important', 'Canvas !important'])
    const button = (...state: string[]) => { const style = computed(['button', '.query-hint-action', ...state], true, [['.query-hint-row']]); return [style.get('color'), style.get('background-color')] }
    expect(button()).toEqual(['ButtonText', 'ButtonFace'])
    expect(button(':hover', ':not(:disabled)')).toEqual(['HighlightText', 'Highlight'])
    // The marks of a traced column, whose fill would keep the theme's color.
    const mark = (...names: string[]) => { const style = computed(names, true, [['.monaco-editor']]); return [style.get('background-color'), style.get('box-shadow')] }
    const frame = 'inset 0 0 0 1px Highlight'
    expect(mark('.query-hint-trace-background')).toEqual(['transparent', frame])
    expect(mark('.query-hint-trace-background', '.query-hint-trace-origin')).toEqual(['transparent', frame])
    expect(mark('.query-hint-trace-outline')).toEqual([undefined, frame])
    expect(mark('.query-hint-trace-underline')).toEqual([undefined, 'inset 0 -2px Highlight'])
  })

  it('marks only the open one of the document and panel tabs', () => {
    const top = (selector: string) => forced.find(rule => rule.selector === selector)?.declarations.find(({ property }) => property === 'border-top-color')?.value
    expect([top('.editor-groups:not([data-tab-style]) .query-tab'), top('.editor-groups:not([data-tab-style]) .query-tab.active')]).toEqual(['Canvas', 'Highlight'])
    // Forced colors paint a transparent border too.
    expect(forced.filter(({ selector, declarations }) => selector.includes('.query-tab') && declarations.some(({ property, value }) => property.startsWith('border-top') && value.includes('transparent'))).map(({ selector }) => selector)).toEqual([])
    expect(having('.varia-dock .dv-tab.dv-active-tab .pane-tab::before', 'background', 'Highlight')).toBe(true)
    // An opt-out would leave the open tab's icon and close button in the theme's colors.
    expect(having('.query-tab.active', 'forced-color-adjust', 'none')).toBe(false)
  })

  it('shows the values of the object dialogs\' and documents\' grids: paths scrolled to their end, statuses and choices whole', () => {
    // An input scrolled to its end paints nothing with an ellipsis, which every input has.
    expect(value('input', 'text-overflow')).toBe('ellipsis')
    expect(value('input.end-input', 'text-overflow')).toBe('clip')
    // A default name (a placeholder) has nothing to scroll, so its field cuts it at the start.
    expect([value('.end-input:placeholder-shown:not(:focus)', 'direction'), value('.end-input:placeholder-shown:not(:focus)', 'text-overflow')]).toEqual(['rtl', 'ellipsis'])
    // One rule sizes Status for its longest word, in Attach Databases and Delete Object; Detach's holds Take Offline's chip.
    const status = base.filter(rule => rule.selector.includes('.attach-col-status') && rule.selector.includes('.object-dialog-delete-object')).flatMap(rule => rule.declarations)
    expect(status.map(({ property, value }) => `${property} ${value}`)).toEqual(['width calc(11ch + var(--varia-space-6) * 1.5)'])
    expect(value('.object-dialog-detach .object-dialog-col-status', 'width')).toBe(value('.object-dialog-state .object-dialog-col-status', 'width'))
    expect([value('.new-database-cell.new-database-type', 'min-width'), value('.new-database-cell.new-database-filegroup', 'min-width')]).toEqual(['max-content', '14ch'])
  })

  it('draws the deadlock graph in the system colors alone', () => {
    // The canvas reads its system colors from this element.
    expect(having('.live-chart-system', 'outline-color', 'Highlight')).toBe(true)
    const colors = deadlockSystemColors({ text: 'rgb(1, 1, 1)', canvas: 'rgb(2, 2, 2)', gray: 'rgb(3, 3, 3)', highlight: 'rgb(4, 4, 4)' })
    expect([...new Set(Object.values(colors))].sort()).toEqual(['rgb(1, 1, 1)', 'rgb(2, 2, 2)', 'rgb(3, 3, 3)', 'rgb(4, 4, 4)'])
    for (const [text, fill] of [[colors.text, colors.card], [colors.victimFg, colors.victimBg], [colors.victimPillFg, colors.victimPillBg], [colors.ownerBadgeFg, colors.ownerBadgeBg], [colors.waiterBadgeFg, colors.waiterBadgeBg]]) expect(text).not.toBe(fill)
    expect(colors.accent).not.toBe(colors.border)
    // The survivor's badge has the fill of its card, so only its outline shows it.
    expect(colors.survivorBorder).not.toBe(colors.survivorBg)
  })

  it('draws a refused value in the error color under its field, a warning in its own, and Peek\'s notes at the size of the facts', () => {
    expect(value('.field-note[data-tone="error"]', 'color')).toBe('var(--varia-errorForeground)')
    expect(value('.field-note[data-tone="warning"]', 'color')).toBe('var(--varia-warningForeground)')
    expect([value('.peek-note', 'font-size'), value('.peek-note', 'line-height')]).toEqual(['var(--varia-size-sm)', 'var(--varia-line-sm)'])
    // The job's SQL is as tall as its text there, not as the pane, so one line needs no scrollbar.
    const definition = base.findIndex(rule => rule.selector === '.peek-definition'), sql = base.findIndex(rule => rule.selector === '.bq-jobs-sql')
    expect([value('.bq-jobs-sql', 'min-height'), definition >= 0 && sql > definition]).toEqual(['0', true])
  })

  it('draws the File view\'s Switch to Split view as a bordered button, high contrast included', () => {
    expect([value('.cross-engine-switch-btn', 'border-color'), value('.cross-engine-switch-btn', 'height')]).toEqual(['currentColor', value('.cross-engine-guard-next, .cross-engine-guard-open', 'height')])
    expect(having('.cross-engine-switch-btn', 'border-color', 'CanvasText')).toBe(true)
  })

  it('keeps informational and success popovers neutral and reserves colored frames and glows for alerts', () => {
    const frame = (tone: string, caller?: string) => ['.state-chip-popover', `[data-tone="${tone}"]`, ...caller ? [caller] : []]
    const shadow = 'var(--varia-shadow-popover) var(--varia-widget-shadow)'
    // The first four are the BigQuery toolbar, the last is Query Store status when it is read-write.
    for (const surface of [
      frame('info', '.bigquery-session-popover'), frame('info', '.bigquery-params-popover'),
      frame('info', '.bigquery-hygiene-popover'), frame('info', '.bigquery-spend-popover'), frame('success')
    ]) {
      const panel = computed(surface)
      expect([panel.get('border-color'), panel.get('box-shadow')]).toEqual(['1px solid var(--varia-editorWidget-border)', shadow])
      expect([panel.get('background-color'), panel.get('color')]).toEqual(['var(--varia-editorWidget-background)', 'var(--varia-editorWidget-foreground)'])
    }
    for (const [tone, caller, token] of [['warning', '.bigquery-hygiene-popover', 'Warning'], ['error', '.bigquery-params-popover', 'Error']]) {
      const panel = computed(frame(tone, caller))
      expect(panel.get('border-color')).toBe(`var(--varia-notifications${token}-border)`)
      expect(panel.get('box-shadow')).toBe(`var(--varia-shadow-glow) var(--varia-notifications${token}-glow), ${shadow}`)
    }
    for (const token of ['Info', 'Success', 'Warning', 'Error']) {
      const panel = frame(token.toLowerCase())
      expect(computed(panel, true).get('border-color')).toBe('CanvasText')
      expect(computed(['.state-chip-popover-icon'], false, [panel]).get('color')).toBe(`var(--varia-notifications${token}Icon-foreground)`)
    }
  })
  it('keeps popover text, changed session markers and status icons readable on the widget surface in both themes', () => {
    for (const type of ['light', 'dark'] as const) {
      const { colors } = resolveBuiltin(type), background = hexColor(colors['editorWidget.background'])
      for (const text of ['editorWidget.foreground', 'descriptionForeground'] as const)
        expect(contrast(hexColor(colors[text]), background), `${type} ${text}`).toBeGreaterThanOrEqual(4.5)
      for (const icon of ['chip.activeForeground', 'notificationsInfoIcon.foreground', 'notificationsSuccessIcon.foreground', 'notificationsWarningIcon.foreground', 'notificationsErrorIcon.foreground'] as const)
        expect(contrast(hexColor(colors[icon]), background), `${type} ${icon}`).toBeGreaterThanOrEqual(3)
    }
  })
  it('keeps the day\'s BigQuery total on one line, and the cost hygiene badge, its icons and its popover in one tone', () => {
    expect([value('.bigquery-spend-total', 'flex'), value('.bigquery-spend-total', 'white-space')]).toEqual(['none', 'nowrap'])
    expect(value('.bigquery-hygiene-trigger[data-tone="warning"] > .bigquery-hygiene-badge', 'border-color')).toBe(value('.state-chip-popover[data-tone="warning"]', 'border-color'))
    expect(value('.bigquery-hygiene-item[data-tone="warning"] .bigquery-hygiene-item-icon', 'color')).toBe('var(--varia-notificationsWarningIcon-foreground)')
    expect(value('.bigquery-hygiene-item-icon', 'color')).toBe('var(--varia-notificationsInfoIcon-foreground)')
  })

  it('spaces the cost prompt\'s blocks, and draws a grid\'s plain strip as a description', () => {
    expect([value('.bigquery-cost-copy', 'display'), value('.bigquery-cost-copy', 'flex-direction'), value('.bigquery-cost-copy', 'gap')]).toEqual(['flex', 'column', 'var(--varia-space-2)'])
    // The rule above holds the prompt's text only while the prompt draws it in that box.
    expect(readFileSync('src/renderer/src/BigQueryCostPrompt.tsx', 'utf8')).toContain('className="bigquery-cost-copy"')
    expect([value('.rg-strip.plain', 'color'), value('.rg-strip', 'color')]).toEqual(['var(--varia-descriptionForeground)', 'var(--varia-resultsGrid-truncationForeground)'])
  })

  it('draws row-size bars as a bottom strip in GrayText on unselected rows and HighlightText on selected rows, never Highlight', () => {
    for (const [selector, ancestors] of [
      [['.rg-rn', "[style*='--rg-rs']", '::before'], []],
      [['.rg-ch', "[style*='--rg-rs']", '::before'], [['.rg', "[data-orientation='transposed']"]]]
    ] as const) {
      const bar = computed(selector, true, ancestors)
      expect([bar.get('top'), bar.get('height'), bar.get('background-color'), bar.get('opacity'), bar.get('forced-color-adjust')], selector.join('')).toEqual(['auto', '2px', 'GrayText', '1', 'none'])
      const selected = computed([selector[0], '.sel', ...selector.slice(1)], true, ancestors)
      expect(selected.get('background-color'), `${selector[0]}.sel`).toBe('HighlightText')
    }
  })

  describe('disabled controls', () => {
    const states = [[':disabled'], ['[aria-disabled="true"]']]
    const look = (simple: readonly string[], ancestors: ReadonlyArray<readonly string[]> = []) => {
      const style = computed(simple, true, ancestors)
      return ['forced-color-adjust', 'opacity', 'background-color', 'color'].map(property => style.get(property))
    }
    const gray = ['auto !important', '1 !important', 'Canvas !important', 'GrayText !important']
    /** The simple selectors of each element a selector names, without the states a disabled control is not in. */
    const elements = (selector: string): string[][] => selector.replace(/:(?:not|has|where)\((?:[^()]|\([^()]*\))*\)|:(?:hover|active|enabled|focus(?:-visible|-within)?)(?![\w-])/g, '').split(/\s*[>+~]\s*|\s+/).filter(Boolean)
      .map(part => part.match(/\[[^\]]*\]|::?[\w-]+|[.#][\w-]+|^[a-z][\w-]*/gi) ?? [])
    // Buttons that hold data, or a color to pick, keep what they show.
    const kept = ['.ssis-history-bar', '.agent-operators-cell', '.connect-swatch-btn', '.tab-studio-swatch']
    /** Every control that some rule fills with the selection color, as a path of elements. */
    const filled = allRules.filter(({ at, declarations }) => at.includes('@media (forced-colors: active)') && declarations.some(({ property, value }) => /^background(?:-color)?$/.test(property) && value === 'Highlight'))
      .flatMap(({ selector }) => selectorAlternatives(selector)).filter(selector => !/::(?:before|after)/.test(selector)).map(elements)
      .filter(path => path.length && !kept.some(name => path.at(-1)!.includes(name)) && (!/^[a-z]/i.test(path.at(-1)![0] ?? '') || path.at(-1)![0] === 'button'))
      // Selectors that differ only in states left out above name the same element.
      .filter((path, index, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(path)) === index)

    it('are gray on the page, whatever fill marks them while they work', () => {
      expect(filled.length).toBeGreaterThan(150)
      const wrong = filled.flatMap(path => states.filter(state => look(['button', ...path.at(-1)!, ...state], path.slice(0, -1)).join() !== gray.join()).map(state => [...path.map(part => part.join('')), ...state].join(' ')))
      expect(wrong).toEqual([])
      for (const tag of ['button', 'input', 'select', 'textarea']) for (const state of states) expect(look([tag, ...state]), tag + state.join('')).toEqual(gray)
      for (const state of [['[aria-disabled="true"]'], [] as string[]]) expect(look(['.compare-match-item', '.active', '[role="option"]', '[aria-selected="true"]', ...state], [['.compare-match-list', '[role="listbox"]', '[aria-disabled="true"]']])).toEqual(gray)
    })

    it('are gray in every place that has buttons of the shared style or of its own', () => {
      const places: Array<[string[], string[][]?]> = [
        [['.ui-button', '[data-control-variant="secondary"]']], [['.ui-button', '.primary']], [['.ui-button', '.danger', '[data-control-variant="secondary"]']],
        [['.ui-button', '.query-bar-action', '[aria-pressed="true"]'], [['.query-bar']]], [['.icon-button', '[aria-pressed="true"]'], [['.plan-tools']]], [['.icon-button', '[aria-pressed="true"]'], [['.explorer-toolbar']]],
        [['.rg-compare-exact', '[aria-pressed="true"]'], [['.rg-compare-bar']]], [['.rg-compare-chip', '[aria-pressed="true"]']], [['.column-picker-pin', '[aria-pressed="true"]']],
        [['.agent-operators-head', '[aria-pressed="true"]']], [['.agent-alert-method', '[aria-pressed="true"]']], [['.fleet-server-chip', '[aria-pressed="true"]', '[data-issue]']]
      ]
      for (const [own, ancestors = []] of places) {
        const pressed = own.includes('[aria-pressed="true"]')
        for (const state of states) for (const pointer of [[], [':hover']]) {
          expect(look(withNegations(['button', ...own, ...state, ...pointer]), ancestors), [...own, ...state, ...pointer].join('')).toEqual(gray)
          if (pressed) expect(computed(withNegations(['button', ...own, ...state, ...pointer]), true, ancestors).get('outline-color'), own.join('')).toBe('3px solid GrayText !important')
        }
        if (pressed) expect(look(withNegations(['button', ...own]), ancestors).filter((_, index) => index !== 1), own.join('')).toEqual(['none', 'Highlight', 'HighlightText'])
      }
    })

    it('show what is chosen by a thick edge, and the focus by the selection color', () => {
      const marked = filled.filter(path => stateOf(path.map(part => part.join('')).join(' ')).length && !path.at(-1)!.includes('[role="option"]'))
      expect(marked.length).toBeGreaterThan(100)
      const edge = (path: string[][], ...state: string[]) => { const style = computed(['button', ...path.at(-1)!, ...state], true, path.slice(0, -1)); return [style.get('outline-color'), style.get('outline-offset'), style.get('border-color')].join() }
      for (const state of states) {
        expect([...new Set(marked.filter(path => edge(path, ...state) !== '3px solid GrayText !important,-3px !important,GrayText !important').map(path => path.at(-1)!.join('')))]).toEqual([])
        // The rings of the selection's fill are in its text color, which the page does not show.
        expect([...new Set(filled.filter(path => !edge(path, ...state, ':focus-visible').startsWith('Highlight !important')).map(path => path.at(-1)!.join('')))]).toEqual([])
      }
      expect(computed(['.quick-input-row', '.active', '[role="option"]', '[aria-selected="true"]', '[aria-disabled="true"]'], true).get('outline-color')).toBe('Highlight !important')
    })

    it('keep their look for the moment in which a quick query or plan turns them off', () => {
      // The marks under which some rule delays the graying of a disabled control in the themes.
      const marks = new Set(base.filter(({ declarations }) => declarations.some(({ property, value }) => property === 'transition' && value.includes('var(--varia-motion-delay)')))
        .flatMap(({ selector }) => selectorAlternatives(selector)).flatMap(selector => /^\S*(\[data-[\w-]+\]).*:disabled/.exec(selector)?.[1] ?? []))
      expect([...marks].sort()).toEqual(['[data-previous]', '[data-run-starting]'])
      const longhand: Record<string, string> = { background: 'background-color', 'outline-color': 'outline' }
      const changed = new Set(allRules.filter(({ at }) => at.at(-1) === '@layer held').flatMap(({ declarations }) => declarations.map(({ property }) => longhand[property] ?? property)).filter(property => !property.startsWith('transition')))
      const delayed = (part: string[], ...ancestors: string[][]) => computed(part, true, ancestors).get('transition')?.split(', ').filter(each => each.includes(' var(--varia-motion-delay)')) ?? []
      const button = ['button', '.ui-button', '[aria-pressed="true"]', ':disabled']
      for (const mark of marks) {
        const control = delayed(button, ['.query-bar', mark]), inside = delayed(['.codicon'], ['.query-bar', mark], button)
        const missing = (transitions: string[]) => [...changed].filter(property => !transitions.some(each => each.startsWith(`${property} `)))
        expect(missing(control), mark).toEqual([])
        // Inherited from the control. With a transition of its own it would change after a quick query is over, and black out the text.
        expect(missing(inside), mark).toEqual(['forced-color-adjust'])
        // These two do not fade, so they would change at once.
        for (const property of ['forced-color-adjust', 'outline']) expect(control.find(each => each.startsWith(`${property} `)), mark).toContain(' allow-discrete')
        expect(inside.find(each => each.startsWith('outline ')), mark).toContain(' allow-discrete')
      }
      // The labels of Query Store's plan list are no control, so forced colors leave their gray to this rule.
      const picker = computed(['.qs-compare-picker'], true, [['.qs-plan-bar-actions', '[data-previous]']])
      expect([picker.get('opacity'), picker.get('color'), picker.get('transition')]).toEqual(['1', 'GrayText', 'color var(--varia-motion-base) var(--varia-motion-ease) var(--varia-motion-delay)'])
      // Without a mark they gray at once, and what is inside with them: a fade that began under the mark ends with it.
      expect(computed(button, true, [['.query-bar']]).get('transition')).toBe('none !important')
      expect(computed(['.codicon'], true, [['.query-bar'], button]).get('transition')).toBe('none !important')
    })

    it('write what is inside in the same gray, on no fill of its own', () => {
      const inside = (part: string[], ...ancestors: string[][]) => { const style = computed(part, true, ancestors); return [style.get('background-color'), style.get('color')] }
      const clear = ['transparent !important', 'GrayText !important']
      expect(inside(['.tile', '[data-tone="error"]'], ['button', '.ssis-tile', '[aria-pressed="true"]', ':disabled'])).toEqual(clear)
      expect(inside(['.ssis-lineage-item-origin'], ['button', '.ssis-lineage-item', '.is-active', ':disabled'])).toEqual(clear)
      expect(inside(['.column-filter-count'], ['.column-filter-actionlist', ':focus'], ['.column-filter-action', '.active', '[role="option"]', '[aria-disabled="true"]'])).toEqual(clear)
      // A disabled button in a chosen row or card, whose text and icons take the text color of the selection.
      expect(look(['button', ':disabled'], [['.ssis-tree-row', '.is-selected']])).toEqual(gray)
      expect(inside(['.codicon'], ['.ssis-tree-row', '.is-selected'], ['button', ':disabled'])).toEqual(clear)
      // Dots are nothing but their fill, and the text color of the selection does not show on the page.
      const dots = new Set(forced.filter(({ declarations }) => declarations.some(({ property, value }) => property === 'background' && value === 'HighlightText')).flatMap(({ selector }) => selectorAlternatives(selector)).map(elements)
        .filter(path => path.length > 1 && !/^tr|row|explorer/.test(path.at(-2)!.join(' '))).map(path => path.at(-1)!.find(name => /^\.[\w-]+-dot$/.test(name))).filter(name => name !== undefined))
      expect(dots.size).toBeGreaterThan(4)
      expect([...dots].filter(dot => computed([dot], true, [['button', '.page-tab', '[aria-selected="true"]', ':disabled']]).get('background-color') !== 'GrayText !important')).toEqual([])
    })

    it('leave out only what is not a control', () => {
      // The element of each aria-disabled in the source: a control, or one of the roles whose rows and parts mark themselves.
      const found = globSync('src/renderer/src/**/*.tsx').flatMap(file => [...readFileSync(file, 'utf8').matchAll(/<([a-z]+) (?:(?!<[a-z/])[\s\S])*?\baria-disabled=/g)]).map(([text, tag]) => /^(?:button|input|select|textarea)$/.test(tag) ? 'control' : / role="([\w-]+)"/.exec(text)?.[1] ?? 'computed')
      expect(found.length).toBeGreaterThan(30)
      expect([...new Set(found)].sort()).toEqual(['computed', 'control', 'listbox', 'option', 'radiogroup', 'row', 'treeitem'])
      for (const name of kept) expect(computed(['button', name, '[aria-disabled="true"]'], true).get('background-color'), name).not.toBe('Canvas !important')
      expect(computed(['button', '.connect-swatch-btn', ':disabled'], true).get('border-color')).toBe('GrayText')
    })

    it('are at full strength, as is what else a disabled state dims', () => {
      const dimmed = allRules.filter(({ at, selector, declarations }) => !at.includes('@media (forced-colors: active)') && !at.includes('@media (forced-colors: none)')
        && /disabled/i.test(selector) && declarations.some(({ property, value }) => property === 'opacity' && Number.parseFloat(value) < 1))
        .flatMap(({ selector }) => selectorAlternatives(selector)).filter(selector => /disabled/i.test(selector.replace(/:not\([^)]*\)/g, '')) && selector !== '.switch:disabled + .switch-state')
      expect(dimmed.length).toBeGreaterThan(50)
      // Any element with a class alone may be a button; what only a label, a list or an icon can be needs a rule of its own.
      const part = /^\.(?:codicon|menu-gutter|switch-state|search-field|time-field|[\w-]+-(?:fieldset|list|actionlist|row))$/
      expect(dimmed.filter(selector => {
        const path = elements(selector.replaceAll('[aria-disabled]', '[aria-disabled="true"]')), own = path.at(-1)!, tag = /^[a-z]/i.test(own[0]) || part.test(own[0]) || own.includes('.is-disabled') ? [] : ['button']
        return !['1', '1 !important'].includes(computed([...tag, ...own], true, path.slice(0, -1)).get('opacity') ?? '')
      })).toEqual([])
      expect(having('.switch:disabled + .switch-state', 'opacity', '1')).toBe(true)
      const words = computed(['.ssis-toolbox-name'], true, [['.ssis-toolbox-item', '.is-disabled']])
      expect([words.get('opacity'), words.get('color')]).toEqual(['1', 'GrayText'])
    })
  })

  it('draws the workspace switch count, active dot, running ring and finished dot in system colors', () => {
    const count = computed(['.workspace-switch-count'], true, [['.workspace-switch-btn', '.active']])
    expect([count.get('background-color'), count.get('color')]).toEqual(['HighlightText', 'Highlight'])
    const activeDot = computed(['.status-dot', '.online'], true, [['.workspace-switch-btn', '.active']])
    expect([activeDot.get('forced-color-adjust'), activeDot.get('background-color')]).toEqual(['none', 'HighlightText'])
    const running = computed(['.status-dot', '[data-run="running"]', '::before'], true, [['.workspace-switch-btn']])
    expect([running.get('border-color'), running.get('border-top-color')]).toEqual(['GrayText', 'Highlight'])
    const finished = computed(['.status-dot', '[data-run="finished"]'], true, [['.workspace-switch-btn']])
    expect([finished.get('background-color'), finished.get('box-shadow')]).toEqual(['Highlight', '0 0 0 1px Highlight'])
  })

  it('edges the bars of SSIS runs, their key, tasks and Agent overlaps in CanvasText, and keeps the color of a thin one', () => {
    const inset = 'inset 0 0 0 1px CanvasText', around = '0 0 0 1px CanvasText'
    for (const outcome of ['succeeded', 'failed', 'canceled', 'running']) {
      const bar = computed(['.ssis-history-bar', '[data-outcome]', `[data-outcome="${outcome}"]`], true, [['.ssis-history-plot']])
      // Along the top at any width; at the sides at most 15% of a bar, which are as many as the plot is wide in a long history.
      expect([bar.get('forced-color-adjust'), bar.get('box-shadow')], `bar ${outcome}`).toEqual(['none', 'inset 0 1px CanvasText, inset 0 0 0 min(1px, 15cqi / var(--ssis-history-bars)) CanvasText'])
      const key = computed(['i', '[data-outcome]', `[data-outcome="${outcome}"]`], true, [['.ssis-history-legend']])
      expect(key.get('box-shadow'), `legend ${outcome}`).toBe(inset)
    }
    const taskBar = computed(['i'], true, [['.ssis-timeline-row', '[data-failed]'], ['.ssis-track']])
    expect([taskBar.get('forced-color-adjust'), taskBar.get('background-color'), taskBar.get('box-shadow')]).toEqual(['none', 'Mark', around])
    expect(computed(['.ssis-track'], true).get('outline-color')).toBe('1px solid CanvasText')
    const overlap = computed(['.agent-timeline-bar', '[data-overlap]'], true)
    expect([overlap.get('forced-color-adjust'), overlap.get('background-color'), overlap.get('box-shadow')]).toEqual(['none', 'Mark', around])
    // A bar as wide as its share of the time can be 1 or 2 px, which an edge of a fixed width inside it would cover.
    const covered = forced.filter(({ selector, declarations }) => /-bar(?![\w-])|-track > i/.test(selector) && declarations.some(({ property, value }) => /^(?:box-shadow|border|outline)/.test(property) && /inset 0 0 0 \dpx/.test(value))).map(({ selector }) => selector)
    expect(covered).toEqual([])
  })

  it('highlights Choose Columns and Pin as Baseline in forced colors when open or active inside .results-segments', () => {
    for (const state of ['[aria-expanded="true"]', '[data-active]']) {
      const trigger = computed(['button', '.results-choice-trigger', state, ':not(:disabled)', ':not([aria-disabled="true"])'], true, [['.results-segments']])
      expect([trigger.get('forced-color-adjust'), trigger.get('background-color'), trigger.get('color'), trigger.get('border-color')], state)
        .toEqual(['none', 'Highlight', 'HighlightText', 'Highlight'])
    }
    for (const state of [':disabled', '[aria-disabled="true"]']) {
      const top = computed(['button', '.results-choice-trigger', '[data-active]', state], true)
      expect([top.get('opacity'), top.get('color'), top.get('forced-color-adjust')], `top ${state}`).toEqual(['1 !important', 'GrayText !important', 'auto !important'])
      const inside = computed(['button', '.results-choice-trigger', '[data-active]', state], true, [['.results-segments']])
      expect([inside.get('opacity'), inside.get('color'), inside.get('forced-color-adjust')], `segments ${state}`).toEqual(['1 !important', 'GrayText !important', 'auto !important'])
    }
  })

  it('draws object dialog table lines in CanvasText without opting out of forced colors, and hides read-only SSIS property borders', () => {
    for (const cell of ['th', 'td']) {
      const style = computed([cell], true, [['.object-dialog-grid']])
      expect([style.get('border-color'), style.get('forced-color-adjust')], cell).toEqual(['CanvasText', undefined])
    }
    expect(having('.ssis-props-readonly', 'border-color', 'Canvas')).toBe(true)
  })

  it('keeps each Cross-Engine pane\'s servers on one row, so both editors start level', () => {
    expect([value('.cross-engine-chips', 'flex-wrap'), value('.cross-engine-chips', 'flex'), value('.cross-engine-add-btn', 'flex')]).toEqual([undefined, '1 1 0', 'none'])
    // CrossEngineEditor alone decides each chip's width.
    expect([value('.cross-engine-chip', 'min-width'), value('.cross-engine-chip:not([data-live])', 'min-width')]).toEqual(['0', undefined])
  })
})
