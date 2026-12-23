// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ZoomControls, ZoomStore } from '../src/renderer/src/kit/GraphZoom'
import Tile, { failureTone, tileName } from '../src/renderer/src/kit/Tile'
import { kindInfo } from '../src/renderer/src/documents'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { stylesheetRules } from './fixtures/css-rules'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
function mount(element: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(element))
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return host
}

const base = 'src/renderer/src/'
const sources = readdirSync(base, { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/')).filter(file => file.endsWith('.tsx'))
  .map(file => ({ file, text: readFileSync(base + file, 'utf8') }))
/** The files that do not hold `part`: named, so a failure does not print their source. */
const without = (files: readonly string[], part: string | RegExp) => files.filter(file => {
  const text = sources.find(source => source.file === file)!.text
  return typeof part === 'string' ? !text.includes(part) : !part.test(text)
})
const rules = stylesheetRules()
const declared = (selector: string, property: string) => rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).includes(selector))
  .flatMap(rule => rule.declarations).filter(declaration => declaration.property === property).at(-1)?.value

describe('monitoring pages', () => {
  it('have tab icons of their own, which the commands that open them share', () => {
    const icon = (kind: keyof typeof kindInfo) => kindInfo[kind].icon
    const pages = [icon('deadlocks'), icon('queryStore'), icon('activityMonitor'), icon('ssisOperations'), icon('ssisCandidate')]
    expect(new Set(pages).size).toBe(pages.length)
    expect(icon('xdl')).toBe(icon('deadlocks'))
    expect((['deadlocks.recent', 'deadlocks.openFile', 'queryStore.open', 'activity.open', 'ssis.allOperations'] as const).map(id => commandDescriptor(id).icon))
      .toEqual([icon('deadlocks'), icon('xdl'), icon('queryStore'), icon('activityMonitor'), icon('ssisOperations')])
  })
  it('read the same chart tooltip, whatever the chart sits in', () => {
    expect([declared('.live-chart-tip', 'font-size'), declared('.live-chart-tip', 'line-height')]).toEqual(['var(--varia-size-xs)', 'var(--varia-line-xs)'])
  })
})

describe('zoom controls', () => {
  it('reads out, percentage, in and fit, and the percentage resets the zoom', () => {
    const store = new ZoomStore(0.66), zoom = vi.fn(), reset = vi.fn(), fit = vi.fn()
    const host = mount(createElement(ZoomControls, { store, disabled: false, fitLabel: 'Fit batch', onZoom: zoom, onReset: reset, onFit: fit }))
    const buttons = [...host.querySelectorAll('button')]
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['Zoom out', 'Reset zoom to 100%', 'Zoom in', 'Fit batch'])
    expect(buttons.map(button => button.title)).toEqual(['Zoom out', 'Reset zoom to 100%', 'Zoom in', 'Fit batch'])
    expect(buttons[1]!.textContent).toBe('66%')
    act(() => store.set(1.5))
    expect(buttons[1]!.textContent).toBe('150%')
    act(() => buttons.forEach(button => button.click()))
    expect(zoom.mock.calls.map(([factor]) => factor > 1)).toEqual([false, true])
    expect([reset.mock.calls.length, fit.mock.calls.length]).toEqual([1, 1])
  })
  it('is what every diagram in a page uses; only the SSIS canvases float theirs, and the timeline zooms a time axis', () => {
    expect(sources.filter(({ text }) => text.includes('name="zoom-out"')).map(({ file }) => file).sort()).toEqual([
      'agent/SchedulesTimeline.tsx', 'kit/GraphZoom.tsx', 'ssis-studio/canvas/ControlFlowCanvasView.tsx', 'ssis-studio/canvas/DataFlowView.tsx'
    ])
    const own = sources.filter(({ text }) => text.includes('name="zoom-out"') && text.includes('name="zoom-in"'))
    for (const { file, text } of own) expect(text.indexOf('name="zoom-out"'), file).toBeLessThan(text.indexOf('name="zoom-in"'))
  })
})

describe('failure counts', () => {
  it('mark a tile only when something failed, in words that fit a count', () => {
    expect(failureTone(0)).toEqual({})
    expect(failureTone(undefined)).toEqual({})
    expect(tileName({ caption: 'Failed', value: '0', ...failureTone(0) })).toBe('Failed: 0')
    expect(tileName({ caption: 'Failed', value: '3', context: 'Last 24 hours', ...failureTone(3) })).toBe('Failed: 3, Last 24 hours, needs attention')
    const none = mount(createElement(Tile, { caption: 'Failed', value: '0', ...failureTone(0) })), some = mount(createElement(Tile, { caption: 'Failed', value: '3', ...failureTone(3) }))
    expect([none, some].map(host => host.querySelector('.tile')!.getAttribute('data-tone'))).toEqual([null, 'critical'])
    expect(some.querySelector('.tile-caption .codicon')).not.toBeNull()
  })
  it('use the one treatment on every page that counts failures', () => {
    expect(without(['agent/AgentOverview.tsx', 'agent/FleetJobActivity.tsx', 'agent/JobActivityMonitor.tsx', 'agent/JobHistory.tsx', 'ssis/RunHistory.tsx', 'ssis/SsisOperations.tsx'], 'failureTone(')).toEqual([])
  })
})

describe('tabs', () => {
  it('between the sections of a page share one height, size and weight', () => {
    expect(['height', 'font-size', 'font-weight', 'padding'].map(property => declared('.page-tab', property))).toEqual(['32px', 'var(--varia-size-sm)', '400', '0 var(--varia-space-3)'])
    expect(declared('.page-tab[aria-selected="true"]', 'font-weight')).toBe('600')
    // A tab's own rule only places it.
    const placed = /^(\.inspector-tab|\.connection-tabs > [\w["=-]+\]?|\.activity-pane-tabs > [\w["=-]+\]?|\.deadlock-inspector-tabs > [\w["=-]+\]?)(:[\w-]+|\[[^\]]+\])*$/
    for (const { selector, declarations } of rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).some(part => placed.test(part))))
      expect(declarations.map(declaration => declaration.property).filter(property => /^(height|font-|border-bottom|color)/.test(property)), selector).toEqual([])
    const strips = ['activity-pane-tabs', 'connection-tabs', 'deadlock-inspector-tabs', 'inspector-tab-strip', 'ssis-ed-tabs', 'ssis-rhosts-tabs']
    for (const { file, text } of sources) for (const strip of strips) {
      const at = text.search(new RegExp(`className="${strip}[" ]`))
      if (at < 0) continue
      const tabs = text.slice(at).split('role="tab"').length - 1
      expect(tabs, file).toBeGreaterThan(0)
      expect(text.slice(at).includes('page-tab'), file).toBe(true)
    }
  })
  it('keep the room of their selected weight, so choosing one moves nothing', () => {
    expect(declared('.tab-label::after', 'font-weight')).toBe('600')
    expect(declared('.tab-label::after', 'visibility')).toBe('hidden')
  })
  it('between views of one thing are filled, at one size and weight', () => {
    for (const tab of ['.output-views button', '.ssis-sub-tab', '.ssis-dock-tab']) {
      expect([declared(tab, 'height'), declared(tab, 'font-size'), declared(tab, 'font-weight')], tab).toEqual(['22px', 'var(--varia-size-sm)', undefined])
    }
    for (const tab of ['.output-views button.active', '.ssis-sub-tab.is-active', '.ssis-dock-tab.is-active']) expect(declared(tab, 'font-weight'), tab).toBe('600')
  })
})

describe('a choice of one', () => {
  it('is a segmented control, never a pair of chips that turn each other off', () => {
    const pairs = sources.flatMap(({ file, text }) => [...text.matchAll(/className="chip"[^>]*?aria-pressed=\{!(\w+)\}/g)]
      .filter(([, name]) => new RegExp(`className="chip"[^>]*?aria-pressed=\\{${name}\\}`).test(text)).map(() => file))
    expect(pairs).toEqual([])
    expect(without(['activity/panes/ResourcePanes.tsx', 'history/QueryHistoryPanel.tsx', 'ConnectDialog.tsx', 'settings/SqlFormattingPreview.tsx', 'settings/SqlFormattingStudio.tsx', 'ssis-studio/RemoteHostsModal.tsx'], '<Segmented')).toEqual([])
  })
})

describe('empty states', () => {
  it('have titles, not sentences: no full stop', () => {
    const titles = sources.flatMap(({ file, text }) => [...text.matchAll(/<EmptyState\b[^]*?\/>/g)].flatMap(([element]) => [...element.matchAll(/title=(?:"([^"]*)"|\{[`']([^`']*)[`']\})/g)].map(match => ({ file, title: match[1] ?? match[2]! }))))
    expect(titles.length).toBeGreaterThan(50)
    expect(titles.filter(({ title }) => title.endsWith('.'))).toEqual([])
  })
  it('say that nothing is selected on every page with a detail pane', () => {
    expect(without(['agent/SchedulesDocument.tsx', 'agent/JobSchedules.tsx', 'search/SearchDetails.tsx', 'bigquery/JobHistory.tsx', 'plans/PlanProperties.tsx', 'designer/TableDesigner.tsx', 'ssis-studio/properties/SsisPropertiesPane.tsx'], /<EmptyState[^]*?title="No \w+( \w+)? selected"/)).toEqual([])
  })
})

describe('header verbs', () => {
  it('draw Refresh the same way in every page header', () => {
    expect(without(['deadlocks/RecentDeadlocksDocument.tsx', 'query-store/QueryStoreDocument.tsx', 'history/QueryHistoryPanel.tsx'], /className="document-verb"[^<]*<Icon name="refresh" \/>\s*<span(?: className="document-verb-label")?>Refresh<\/span>/)).toEqual([])
  })

  it('keep their names when a narrow Query History shows only their icons', () => {
    const narrow = rules.filter(rule => rule.at.some(at => at.startsWith('@container')) && rule.selector === '.qh-header-actions .document-verb-label')
    expect(narrow.map(rule => rule.declarations.map(entry => entry.property))).toEqual([expect.arrayContaining(['clip-path'])])
    expect(narrow[0].declarations.some(entry => entry.property === 'display' || entry.property === 'visibility')).toBe(false)
  })
})
