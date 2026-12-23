import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { outcomeChartColor } from '../src/renderer/src/agent/JobHistory'
import { deadlockSystemColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import { cssRules, stylesheetRules } from './fixtures/css-rules'

const rules = [...stylesheetRules(), ...cssRules(readFileSync('src/renderer/src/ssis-studio/properties/ssis-properties.css', 'utf8'))]
const base = rules.filter(({ at }) => !at.length)
/** The value a selector's own rules give a property outside at-rules, the last one winning. */
const value = (selector: string, property: string) => base.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).filter(item => item.property === property).at(-1)?.value

describe('shared control styles', () => {
  it('sets the base text size on the document and gives text areas the font and box of the other inputs', () => {
    expect(value('body', 'font-size')).toBe('var(--varia-size-sm)')
    expect(value('button, input, select, textarea', 'font')).toBe('inherit')
    expect(value('select, input, textarea.property-input', 'background')).toBe('var(--varia-input-background)')
    // A second rule would bring back a text area that differs from the fields beside it.
    const own = base.filter(({ selector }) => /textarea\.property-input|\.agent-(?:job|proxy)-description/.test(selector) && !selector.startsWith('select'))
    expect(own.flatMap(({ selector, declarations }) => declarations.filter(({ property }) => /^(?:font|background|border|color)/.test(property)).map(({ property }) => `${selector} ${property}`))).toEqual([])
  })

  it('draws one focus ring: the accent on everything, inside icon buttons, and outside a button filled with the accent', () => {
    const ring = '2px solid var(--varia-focusBorder)'
    // The zero-weight rule replaces the browser's ring wherever no rule of ours applies, and hides none that is set.
    expect(value(':where(:focus-visible)', 'outline')).toBe(ring)
    expect(value('button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible', 'outline')).toBe(ring)
    expect(value('.icon-button:focus-visible, .workspace-switch-btn:focus-visible', 'outline-offset')).toBe('-2px')
    expect(value('.ssis-start-card:focus-visible', 'outline-offset')).toBe('-2px')
    expect(value('.ui-button.primary:focus-visible', 'outline-offset')).toBe('var(--varia-space-0)')
    expect(value('.bq-job-btn-primary:focus-visible', 'outline-offset')).toBe('1px')
    expect(value('.connect-sources-pane :is(.connection-choice, .discovered-server, summary):focus-visible', 'outline-offset')).toBe('-2px')
  })

  it('colors a succeeded run the same in SQL Server Agent and SSIS history', () => {
    expect(outcomeChartColor.succeeded).toBe('charts.succeeded')
    const succeeded = base.filter(({ selector }) => /history|agent-step-track/.test(selector) && selector.includes('[data-outcome="succeeded"]'))
    expect(succeeded.map(({ selector }) => selector.split(' ')[0])).toEqual(['.ssis-history-legend', '.agent-job-history-legend'])
    for (const { declarations } of succeeded) expect(declarations).toEqual([{ property: 'background', value: 'var(--varia-charts-succeeded)' }])
  })
})

describe('forced colors', () => {
  const forced = rules.filter(({ at }) => at.includes('@media (forced-colors: active)'))
  const having = (selector: string, property: string, expected: string) => forced.some(rule => rule.selector.includes(selector) && rule.declarations.some(item => item.property === property && item.value === expected))

  it('marks what is selected or switched on with the system selection colors', () => {
    const selected = ['button.ui-button[aria-pressed="true"]', '.connection-list-row.selected', '.plan-tools button[aria-pressed="true"]', '.plan-document-tools button[aria-pressed="true"]',
      '.deadlock-recent-item[aria-selected="true"]', '.deadlock-node-chip[aria-selected="true"]', '.deadlock-matrix tbody tr[data-selected]', '.qs-plan-legend-pill.is-selected',
      '.ssis-tree-row.is-selected', '.ssis-sub-tab.is-active', '.ssis-hud-btn.is-active', '.ssis-props-sort-btn.is-active', '.ssis-props-chip.is-active']
    // SSIS Studio lists its pressed buttons once, for their hover; each needs the system colors too.
    const studio = base.filter(({ selector }) => selector.includes('button.ssis-sub-tab.is-active:hover') || selector.includes('button.ssis-tier-btn.is-active:hover'))
      .flatMap(({ selector }) => [...selector.matchAll(/button(\.ssis-[\w-]+\.is-\w+):hover/g)].map(match => match[1]))
    expect(studio.length).toBeGreaterThan(10)
    expect([...selected, ...studio].filter(selector => !having(selector, 'background', 'Highlight') || !having(selector, 'forced-color-adjust', 'none'))).toEqual([])
  })

  it('underlines only the open tab of every strip whose closed tabs hide a transparent border', () => {
    const strips = base.filter(({ selector, declarations }) => /(?:tab|tabs > button|\[role="tab"\])$/.test(selector) && declarations.some(({ property, value }) => property === 'border-bottom' && value === '2px solid transparent')).map(({ selector }) => selector)
    expect(strips).toEqual(expect.arrayContaining(['.connection-tabs > button', '.inspector-tab', '.deadlock-inspector-tabs > [role="tab"]', '.ssis-ed-tab']))
    expect(strips.filter(selector => !having(selector, 'border-bottom-color', 'Canvas') || !having(selector, 'border-bottom-color', 'Highlight'))).toEqual([])
  })

  it('keeps the keys and swatches that carry a color, and tells run outcomes apart by the pattern the chart draws', () => {
    expect(['.status-dot', '.connect-live-dot', '.connection-swatch', '.connect-swatch-btn', '.tab-studio-swatch', '.deadlock-legend-line', '.agent-job-history-legend'].filter(selector => !having(selector, 'forced-color-adjust', 'none'))).toEqual([])
    const outcomes = ['succeeded', 'failed', 'canceled'].map(outcome => forced.find(({ selector }) => selector.startsWith(':is(.agent-job-history-legend') && selector.includes(`"${outcome}"`))?.declarations[0].value)
    expect(new Set(outcomes).size).toBe(3)
    expect(outcomes).not.toContain(undefined)
  })

  it('draws the deadlock graph in the system colors alone', () => {
    const colors = deadlockSystemColors({ text: 'rgb(1, 1, 1)', canvas: 'rgb(2, 2, 2)', gray: 'rgb(3, 3, 3)', highlight: 'rgb(4, 4, 4)' })
    expect([...new Set(Object.values(colors))].sort()).toEqual(['rgb(1, 1, 1)', 'rgb(2, 2, 2)', 'rgb(3, 3, 3)', 'rgb(4, 4, 4)'])
    for (const [text, fill] of [[colors.text, colors.card], [colors.victimFg, colors.victimBg], [colors.victimPillFg, colors.victimPillBg], [colors.ownerBadgeFg, colors.ownerBadgeBg], [colors.waiterBadgeFg, colors.waiterBadgeBg]]) expect(text).not.toBe(fill)
    expect(colors.accent).not.toBe(colors.border)
  })
})
