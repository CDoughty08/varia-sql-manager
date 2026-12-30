// @vitest-environment happy-dom
// The pixel rules of the SQL Server Agent monitors, schedules and logs, read through styles.css's cascade: what would let a row
// grow, a value be cut or a chip run over a button. The agent-job and agent-jobs smoke suites measure the drawn result.
import { afterEach, describe, expect, it } from 'vitest'
import { compare, selectorParts, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

const rules = stylesheetRules()
afterEach(() => { document.body.innerHTML = '' })

/** `:is()` counts its most specific argument, which `specificity` leaves out. */
const rankOf = (selector: string) => specificity(selector.replace(/:is\(([^()]*)\)/g, (_, inner: string) => selectorParts(inner).sort((a, b) => compare(specificity(a), specificity(b))).at(-1)!.replace(/^(?=[a-z])/, ' ')))
/** The value that wins at the top level, and inside the at-rules named, for a property on an element drawn by `html`; `:has()`, which happy-dom reads only in part, is left out. */
function winner(html: string, target: string, property: string, within: readonly string[] = []): string | undefined {
  document.body.innerHTML = html
  const element = document.querySelector(target)!
  let best: { value: string; rank: [number, number, number] } | undefined
  for (const rule of rules) {
    if (!rule.at.every(at => within.includes(at))) continue
    const declared = rule.declarations.filter(item => item.property === property).at(-1)
    if (!declared) continue
    for (const part of selectorParts(rule.selector)) {
      if (/::|:hover|:focus|:active|:has\(/.test(part) || !element.matches(part)) continue
      const rank = rankOf(part)
      if (!best || compare(rank, best.rank) >= 0) best = { value: declared.value, rank }
    }
  }
  return best?.value
}

describe('The Schedules grid', () => {
  const grid = '<table class="agent-schedules-grid"><thead><tr><th class="agent-schedules-next">Next Run</th></tr></thead><tbody><tr>'
    + '<td class="text"></td><td class="num"></td><td class="agent-mono"></td><td class="switched"><span class="switch-field"></span></td></tr></tbody></table>'
  it('gives every cell the same height, line and baseline, whatever its font', () => {
    for (const cell of ['th', '.text', '.num', '.agent-mono', '.switched']) {
      expect(winner(grid, cell, 'vertical-align'), cell).toBe('baseline')
      expect(winner(grid, cell, 'line-height'), cell).toBe('var(--varia-line-sm)')
      expect(winner(grid, cell, 'height'), cell).toBe('calc(var(--varia-row) + 1px)')
    }
    expect(new Set(['.text', '.num', '.agent-mono', '.switched'].map(cell => winner(grid, cell, 'padding-top'))).size).toBe(1)
  })
  it('keeps the switch inside the line and the Next Run column as wide as a date and time', () => {
    expect(winner(grid, '.switch-field', 'height')).toBe('var(--varia-line-sm)')
    expect(winner(grid, '.switch-field', 'vertical-align')).toBe('middle')
    expect(winner(grid, 'th', 'min-width')).toBe('22ch')
  })
  it('starts the Unused note where the cells above it start', () => {
    const drawn = `<div class="document-body agent-schedules-doc"><div class="agent-schedules-grid-wrap">${grid}<p class="field-note agent-schedules-note"></p></div></div>`
    /** The sides of a `padding` or `margin` written with one or two values. */
    const sides = (target: string, property: string) => winner(drawn, target, property)?.split(' ').at(-1)
    expect(sides('.text', 'padding')).toBe('var(--varia-space-2)')
    for (const target of ['th', '.agent-schedules-note']) expect(sides(target, 'padding'), target).toBe(sides('.text', 'padding'))
    expect(sides('.agent-schedules-note', 'margin')).toBe('0')
    for (const property of ['padding-left', 'padding-inline', 'padding-inline-start', 'margin-left', 'margin-inline', 'margin-inline-start']) expect(winner(drawn, '.agent-schedules-note', property), property).toBeUndefined()
  })
})

describe('Schedules timeline and Log File Viewer', () => {
  it('hides the timeline slider while there is nothing to scroll, keeping its place', () => {
    const slider = (disabled: boolean) => `<div class="agent-timeline-tools"><input class="agent-timeline-scroll" aria-disabled="${disabled}"></div>`
    expect(winner(slider(true), 'input', 'visibility')).toBe('hidden')
    expect(winner(slider(true), 'input', 'display')).not.toBe('none')
    expect(winner(slider(false), 'input', 'visibility')).toBeUndefined()
  })
  it('leaves the Step # box room for its placeholder', () => {
    expect(winner('<div class="lfv-tools"><input class="property-input agent-mono lfv-step"></div>', 'input', 'width')).toBe('80px')
  })
  it('takes the room of a narrow filter row from around the other filters\' words, not from the text filter', () => {
    const narrow = (part: string) => rules.filter(rule => rule.at.join() === '@container (max-width: 860px)' && selectorParts(rule.selector).some(selector => selector.includes('.lfv-tools') && selector.endsWith(part))).flatMap(rule => rule.declarations)
    expect(narrow('.activity-filter-box')).toEqual([])
    expect(narrow('.activity-filter-box > [data-icon]')).toEqual([{ property: 'display', value: 'none' }])
    const drawn = (part: string, padding: number) => Number.parseInt(narrow(part).find(item => item.property === 'width')!.value) - 2 * padding
    expect(narrow('.lfv-step')).toContainEqual({ property: 'padding', value: '0 var(--varia-space-1)' })
    expect(narrow('.lfv-outcome')).toContainEqual({ property: 'padding', value: '0 var(--varia-space-0)' })
    expect([drawn('.lfv-step', 4), drawn('.lfv-outcome', 2)]).toEqual([60, 92])
  })
  it('centres a log\'s box on its name', () => {
    expect(winner('<label class="lfv-source"><input type="checkbox"><span></span></label>', 'input', 'top')).toBe('1px')
  })
})

describe('The popovers of the job monitors and documents', () => {
  it('sets the counts of a restore apart, wider between the pairs than within one', () => {
    const counts = '<dl class="agent-suspend-diff-counts"><div><dt></dt><dd></dd></div><div><dt></dt><dd></dd></div></dl>'
    expect(winner(counts, 'dl', 'grid-template-columns')).toBe('repeat(2, minmax(0, 1fr))')
    expect(winner(counts, 'dl', 'gap')).toBe('var(--varia-space-1) var(--varia-space-5)')
    expect(winner(counts, 'div', 'gap')).toBe('var(--varia-space-1)')
  })
  it('gives Compare with source the width of its three columns, inside the window', () => {
    expect(winner('<div class="state-chip-popover agent-copy-compare"></div>', 'div', 'max-width')).toBe('min(880px, calc(100vw - 16px))')
  })
  it('shrinks a state in a header to its icon, and leaves one without an icon whole', () => {
    const shrinks = (selector: string) => rules.filter(rule => !rule.at.length && selectorParts(rule.selector).includes(selector)).flatMap(rule => rule.declarations)
    expect(shrinks('.document-heading > .status-pill')).toContainEqual({ property: 'min-width', value: '30px' })
    const bare = '.document-heading > .status-pill:not(:has(> .icon, > .codicon))'
    expect(rules.filter(rule => !rule.at.length && rule.selector === bare).flatMap(rule => rule.declarations)).toEqual([{ property: 'flex-shrink', value: '0' }])
  })
  it('shows whole steps of the path or none, on one line', () => {
    const path = '<div class="document-heading"><nav class="document-crumbs"><ol><li><span class="document-crumb"></span></li></ol></nav><h1 class="document-title"></h1></div>'
    // A step without room for a few letters goes to a line below, past the one line's height.
    expect(winner(path, 'ol', 'flex-wrap')).toBe('wrap')
    expect(winner(path, 'ol', 'height')).toBe(winner(path, 'li', 'line-height'))
    expect(winner(path, 'li', 'flex')).toBe('1 0 7ch')
    expect(winner(path, 'li', 'max-width')).toBe('max-content')
    // An empty box holds the line, so the first step can go as well.
    expect(rules.filter(rule => rule.selector === '.document-crumbs ol::before').flatMap(rule => rule.declarations)).toContainEqual({ property: 'width', value: '0' })
    // What follows takes the room they leave.
    expect(winner(path, 'h1', 'inset-inline-start')).toBe('calc(-1 * var(--document-path-gap, 0px))')
  })
  /** What the rules for exactly these selectors declare. */
  const declared = (selector: string, at?: string) => Object.fromEntries(rules.filter(rule => rule.at.join() === (at ?? '') && selectorParts(rule.selector).includes(selector)).flatMap(rule => rule.declarations).map(({ property, value }) => [property, value]))
  it('keeps a narrow header that says its state on one line above its verbs, so no state that comes or goes moves the page', () => {
    const narrow = '@container (max-width: 640px)', heading = '.document-heading:has(> .document-progress, > .document-state-room)'
    expect(declared(heading, narrow)).toEqual({ flex: '1 1 100%', 'flex-wrap': 'nowrap' })
    // Its path is cut on that line, as in a wide one, and never wraps to more.
    expect(declared(`${heading} > .document-crumbs ol`, narrow).height).toBe(declared('.document-crumbs ol').height)
    for (const after of ['.document-title', ':where(span):not(.visually-hidden)']) {
      expect(declared(`${heading} > .document-crumbs ~ ${after}`, narrow)).toEqual({ 'inset-inline-start': declared(`.document-crumbs ~ ${after}`)['inset-inline-start'] })
    }
    // A header without a state wraps to show its whole path.
    expect(declared('.document-heading', narrow)).toMatchObject({ 'flex-wrap': 'wrap' })
  })
  it('gives a state its room all along, which shrinks with the state before the title does', () => {
    expect(declared('.document-state-room')).toMatchObject({ flex: '0 1e5 auto', 'min-width': '30px' })
    expect(declared('.document-state-room > .status-pill')).toMatchObject({ 'max-width': '100%' })
    // Without an icon a cut pill says nothing: it stays whole here too.
    expect(declared('.document-state-room:has(> .status-pill):not(:has(> .status-pill > .icon, > .status-pill > .codicon))')).toEqual({ 'min-width': 'min-content' })
    // The chip's room in a document that has no state gives way whole while it is empty, or holds only the progress.
    expect(declared('.document-state-room:not([data-room], :has(> :not(.document-progress)))')).toEqual({ 'min-width': '0' })
    // While it is awaited, what the header is doing has the place and all the room behind it.
    expect(declared('.document-state-room:has(> .document-progress)')).toEqual({ 'flex-grow': '1' })
    expect(declared('.document-state-room::after')).toMatchObject({ content: "attr(data-room) / ''", height: '0' })
    // The Disconnected chip's own room, whose border counts too.
    expect(declared('.document-state-room::before')).toMatchObject({ content: "attr(data-notice) / ''", height: '0', 'border-inline': '1px solid transparent' })
    expect(declared('.state-chip-trigger.document-kept-chip').border).toMatch(/^1px solid /)
  })
  it('puts Execute Package\'s state under the title where a narrow document has no room beside it, after a path or not', () => {
    const narrow = ['@container (640px < width <= 960px)'], title = '<h1 class="document-title"></h1><span class="ssis-exec-state"></span></div>'
    const path = '<div class="document-heading"><nav class="document-crumbs"></nav>'
    for (const heading of ['<div class="document-heading">', path]) expect(winner(heading + title, '.ssis-exec-state', 'position', narrow), heading).toBe('absolute')
    // Wider, it stands after the path like everything that follows one.
    expect(winner(path + title, '.ssis-exec-state', 'position')).toBe('relative')
  })
  it('cuts the path inside its own box in every document', () => {
    expect(winner('<div class="document-heading"><nav class="document-crumbs"></nav></div>', 'nav', 'overflow')).toBe('hidden')
    expect(rules.filter(rule => rule.selector.includes('.document-crumbs') && !rule.selector.includes('.document-crumbs ') && rule.declarations.some(item => item.property === 'overflow'))).toHaveLength(1)
  })
})

describe('The end of a job toolbar', () => {
  const bar = (stacked: boolean, chips: number) => `<div class="agent-jobs-toolbar" data-fleet=""${stacked ? ' data-stacked="true"' : ''}><div class="search-field activity-filter-box"></div><div class="agent-jobs-toolbar-end"><span class="agent-bulk-count"></span>`
    + '<button class="state-chip-trigger warn" data-warns=""><i class="icon"></i><span class="chip-text"><span class="chip-word"></span></span></button>'.repeat(chips)
    + '<button class="state-chip-trigger fleet-config-chip"><span class="chip-text config"></span></button></div></div>'
  it('gives way once the filter has, however wide the font, and asks for no width on a line of its own', () => {
    expect(winner(bar(false, 0), '.agent-jobs-toolbar-end', 'flex')).toBe('1 1 44ch')
    expect(winner(bar(false, 0), '.agent-jobs-toolbar-end', 'flex-basis')).toBe('60ch')
    expect(winner(bar(false, 0), '.agent-jobs-toolbar-end', 'min-width')).toBe('24ch')
    expect(winner(bar(false, 0), '.activity-filter-box', 'flex')).toBe('1 100 120px')
    expect(winner(bar(true, 0), '.agent-jobs-toolbar-end', 'min-width')).toBe('0')
  })
  it('lets chips give way before the selection count and before they leave it', () => {
    expect(winner(bar(false, 3), '.warn', 'flex')).toBe('0 1 auto')
    expect(winner(bar(false, 3), '.fleet-config-chip', 'flex')).toBe('0 1 auto')
    expect(winner(bar(false, 3), '.chip-text', 'text-overflow')).toBe('ellipsis')
    expect(winner(bar(false, 3), '.agent-bulk-count', 'min-width')).toBe('10ch')
  })
  it('drops the chips\' words when several share a narrow end, and never with one', () => {
    const hiding = rules.filter(rule => rule.at.join(' ').startsWith('@container agent-toolbar-end') && rule.selector.includes('.chip-word'))
    expect(hiding.length).toBeGreaterThan(0)
    for (const rule of hiding) {
      expect(rule.declarations).toContainEqual({ property: 'display', value: 'none' })
      for (const part of selectorParts(rule.selector)) expect(part).toMatch(/:has\(\[data-warns\]( ~ \[data-warns\])+\)/)
    }
    expect(winner(bar(false, 3), '.chip-word', 'display')).toBeUndefined()
  })
})

describe('States that must neither move a row nor go unseen', () => {
  const at = (query: string, selector: string) => new Map(rules.filter(rule => rule.at.join() === query && rule.selector === selector).flatMap(rule => rule.declarations).map(item => [item.property, item.value]))
  it('keeps the room of what comes and goes in a schedule\'s editor and beside it', () => {
    expect([at('', '.agent-schedule-rows').get('display'), at('', '.agent-schedule-rows > .agent-schedule-row').get('grid-area'), at('', '.agent-schedule-row[data-kept]').get('visibility')]).toEqual(['grid', '1 / 1', 'hidden'])
    expect(at('', '.agent-schedule-row > .chip-group').get('flex')).toBe('1 0 100%')
    for (const scroller of ['.agent-schedules-detail-body', '.agent-job-schedules-fill .agent-job-schedules-main']) expect(at('', scroller).get('scrollbar-gutter'), scroller).toBe('stable')
    // Narrow: the names above their fields, and what is said about a field under it.
    const narrow = '@container schedule-editor (max-width: 460px)'
    expect(at(narrow, '.agent-schedule-editor .property-field').get('grid-template-columns')).toBe('minmax(0, 1fr)')
    expect(at(narrow, '.agent-schedule-editor .property-field-note, .agent-schedule-editor .property-field-error').get('grid-column')).toBe('1')
  })
  it('centers a verb\'s own words over the room for its longest, and draws an unavailable primary verb with neutral disabled tokens', () => {
    expect([at('', '.document-verb[data-reserve] > .codicon').get('grid-column'), at('', '.document-verb[data-reserve] > .document-verb-label').get('grid-column')]).toEqual(['2', '3'])
    expect(at('', '.document-verb.primary[aria-disabled="true"], .document-verb.primary[aria-disabled="true"]:hover:not(:disabled)').get('background')).toBe('var(--varia-button-secondaryHoverBackground)')
  })
  it('outlines a field with an error until the focus ring takes its place, and never boxes a value that is only text', () => {
    expect(at('', ':is(.property-input, .password-field)[aria-invalid="true"]:not(:focus-visible)').get('border-color')).toBe('var(--varia-errorForeground)')
    expect(at('', 'input.property-input[data-fixed]:not(:focus-visible)').get('outline')).toBe('none')
  })
})
