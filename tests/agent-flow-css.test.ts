import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { compare, specificity } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

// Steps › Flow in a narrow pane (a split editor): the side panel, 380 px or 560 px with the docked editor, would leave the graph no width,
// so below what both need the panel goes under the graph, measured on Flow's own width rather than the window's.
const rules = stylesheetRules()
const valueOf = (selector: string, property: string, at: readonly string[] = []) =>
  rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations).find(declaration => declaration.property === property)?.value

it('scrolls Flow in its tab at any width, since a container query never matches the container itself', () => {
  expect(valueOf('.inspector-pane-fill .agent-flow', 'overflow-y')).toBe('auto')
  const own = rules.filter(rule => rule.at.some(at => at.startsWith('@container agent-flow'))).flatMap(rule => rule.selector.split(',')).filter(selector => /\.agent-flow(?::has\(.*\))?$/.test(selector.trim()))
  expect(own).toEqual([])
})

it('colors a step\'s outcome inside its cell, since the tone\'s own layout would take the cell out of its row', () => {
  const panel = readFileSync(join(import.meta.dirname, '../src/renderer/src/agent/FlowRunPanel.tsx'), 'utf8')
  expect(panel).toContain('<td><span className={toneClass[')
  expect(panel).not.toContain('<td className={toneClass')
})

it('stacks the Flow side panel under the graph when the pane cannot fit both, on Flow\'s own width', () => {
  expect(valueOf('.agent-flow', 'container')).toBe('agent-flow / inline-size')
  expect(valueOf('.agent-flow-body', 'grid-template-columns')).toBe('minmax(0, 1fr) auto var(--agent-flow-side-width, 380px)')
  expect(valueOf('.agent-flow-body[data-wide]', 'grid-template-columns')).toBe('minmax(0, 1fr) auto var(--agent-flow-edit-side-width, 560px)')
  const narrow = ['@container agent-flow (max-width: 760px)'], editing = ['@container agent-flow (min-width: 761px) and (max-width: 1040px)']
  expect(valueOf('.agent-flow-body, .agent-flow-body[data-wide]', 'grid-template-columns', narrow)).toBe('minmax(0, 1fr)')
  expect(valueOf('.agent-flow-sash', 'display', narrow)).toBe('none')
  expect(valueOf('.agent-flow-body[data-wide]', 'grid-template-columns', editing)).toBe('minmax(0, 1fr)')
  expect(valueOf('.agent-flow-body[data-wide] .agent-flow-sash', 'display', editing)).toBe('none')
  // Summary mode in 761..1040px keeps its 3-column track and draggable sash.
  expect(valueOf('.agent-flow-sash', 'display', editing)).toBeUndefined()
  // Stacked, the graph keeps a height of its own: a grid row, not what is left of a fixed body.
  expect(valueOf('.agent-flow-body, .agent-flow-body[data-wide]', 'grid-template-rows', narrow)).toBe('clamp(280px, 50vh, 520px) auto')
  expect(valueOf('.agent-flow-body, .agent-flow-body[data-wide]', 'height', narrow)).toBe('auto')
})

it('keeps the Flow run steps header flush with the top of its scroll panel and draws a bottom line', () => {
  expect(valueOf('.agent-flow-side', 'padding')).toBe('0')
  expect(valueOf('.agent-flow-side-inner', 'padding')).toBe('var(--varia-space-3)')
  // One line, not the table's own border with a shadow above it.
  const head = '.agent-table.agent-flow-passes thead th'
  expect(valueOf(head, 'box-shadow')).toBe('inset 0 -1px 0 var(--varia-panel-border)')
  expect(valueOf(head, 'border-bottom')).toBe('0')
  expect(compare(specificity(head), specificity('.agent-table thead th'))).toBeGreaterThan(0)
})

it('colors Flow check codicons and SVG icons via data-icon and stacks the fix button under full-width detail', () => {
  expect(valueOf('.agent-flow-check', 'grid-template-columns')).toBe('18px minmax(0, 1fr)')
  expect(valueOf('.agent-flow-check > [data-icon]', 'color')).toBe('var(--varia-warningForeground)')
  expect(valueOf('.agent-flow-check[data-tone="ok"] > [data-icon]', 'color')).toBe('var(--varia-successForeground)')
  expect(valueOf('.agent-flow-check[data-tone="error"] > [data-icon]', 'color')).toBe('var(--varia-errorForeground)')
  expect(valueOf('.agent-flow-check > button', 'grid-column')).toBe('2')
  expect(valueOf('.agent-flow-check > button', 'justify-self')).toBe('start')
  expect(valueOf('.agent-flow-check > button', 'border-color')).toBe('var(--varia-button-border)')
})
