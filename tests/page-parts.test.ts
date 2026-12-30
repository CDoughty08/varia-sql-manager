// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Segmented from '../src/renderer/src/kit/Segmented'
import { ZoomControls, ZoomStore } from '../src/renderer/src/kit/GraphZoom'
import Tile, { failureTone, tileName } from '../src/renderer/src/kit/Tile'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import { emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import BigQuerySessionChip from '../src/renderer/src/BigQuerySessionChip'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { kindInfo } from '../src/renderer/src/documents'
import { dialogTitle } from '../src/shared/actions/catalog'
import { agentJobTabName } from '../src/shared/actions/agent-job'
import { agentAlertTabName } from '../src/shared/actions/agent-alert'
import { agentOperatorTabName } from '../src/shared/actions/agent-operator'
import { agentProxyTabName, credentialTabName } from '../src/shared/actions/agent-proxy'
import { catalogPropertiesTabName } from '../src/shared/ssis/catalog-properties'
import { ssisDocumentName } from '../src/shared/ssis/catalog'
import { agentOperatorsTabName } from '../src/shared/actions/agent-operator'
import { agentSchedulesTabName } from '../src/shared/actions/agent-schedule'
import { logViewerTabName } from '../src/shared/agent/history'
import { jobActivityTabName } from '../src/shared/agent/jobs'
import { agentOverviewTabName } from '../src/shared/agent/overview'
import { tabNameParts, tabTooltip } from '../src/renderer/src/editor-groups/SqlDocumentTab'
import { queryStoreTitle } from '../src/renderer/src/query-store/QueryStoreService'
import { jobHistoryTabName } from '../src/shared/bigquery/history-catalog'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { operationsTabName } from '../src/shared/ssis/operations'
import { computed, selectorParts } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The comparison's canvas needs WebGL; its zoom controls only need what they call and what the camera reports.
const diffEngine = vi.hoisted(() => ({ camera: undefined as ((camera: { x: number; y: number; scale: number }) => void) | undefined, overlays: undefined as (() => unknown) | undefined, zoom: vi.fn(), resetZoom: vi.fn(), zoomToFit: vi.fn() }))
vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => ({
  SsisCanvasEngine: class {
    zoom = diffEngine.zoom; resetZoom = diffEngine.resetZoom; zoomToFit = diffEngine.zoomToFit
    constructor(options: { onCameraChanged: NonNullable<typeof diffEngine.camera>; overlays?: () => unknown }) { diffEngine.camera = options.onCameraChanged; diffEngine.overlays = options.overlays }
    update() {} updateDataFlow() {} redraw() {} setRunActive() {} colors() {} dispose() {}
  }
}))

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
    // Their empty views too: the SSIS pages never draw Activity Monitor's.
    expect(sources.filter(({ file, text }) => /^ssis(?:-studio)?\//.test(file) && text.includes(`icon="${icon('activityMonitor')}"`)).map(({ file }) => file)).toEqual([])
  })
  it('read the same chart tooltip, whatever the chart sits in', () => {
    expect([declared('.live-chart-tip', 'font-size'), declared('.live-chart-tip', 'line-height')]).toEqual(['var(--varia-size-xs)', 'var(--varia-line-xs)'])
  })
})

describe('zoom controls', () => {
  it('follow the zoom of an SSIS comparison, and the percentage takes it back to 100%', async () => {
    const host = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] },
      initialResult: {
        fileKind: 'dtsx', fileStatus: 'modified', hintsLoaded: false, wasEncrypted: false, locked: false, lockedCode: null, lockedMessage: null, addedCount: 1, modifiedCount: 0, removedCount: 0,
        relativePath: 'Orders.dtsx', beforeLabel: 'HEAD', afterLabel: 'Working Tree', dataFlowCanvases: [], codeDocument: null,
        items: [{ id: 'exec:a', category: 'executable', name: 'Load', changeKind: 'added', objectType: 'ExecuteSQL', parentId: null, canvasNodeId: '{A}', dataFlowTaskId: null, summary: 'added', properties: [] }],
        controlFlowCanvas: { nodes: [{ id: '{A}', name: 'Load', kind: 'ExecuteSQL', creationName: 'SQL', isContainer: false, parentId: null, disabled: false, diffStatus: 'added' }], edges: [], overlays: { '{A}': 'added' } }
      }
    }))
    await vi.waitFor(async () => { await act(async () => { await Promise.resolve() }); expect(diffEngine.camera).toBeDefined() }, { timeout: 10_000, interval: 25 })
    const button = (name: string) => host.querySelector<HTMLButtonElement>(`.ssis-diff-canvas-actions button[aria-label="${name}"]`)!
    act(() => diffEngine.camera!({ x: 0, y: 0, scale: 0.5 }))
    expect(button('Reset zoom to 100%').textContent).toBe('50%')
    act(() => ['Zoom out', 'Zoom in', 'Reset zoom to 100%', 'Fit to view'].forEach(name => button(name).click()))
    expect(diffEngine.zoom.mock.calls.map(([factor]) => factor > 1)).toEqual([false, true])
    expect(diffEngine.resetZoom).toHaveBeenCalledOnce()
    expect(diffEngine.zoomToFit).toHaveBeenLastCalledWith()
    // The legend and these buttons are never away, so their row is taken in a low canvas too.
    const bar = host.querySelector<HTMLElement>('.ssis-diff-canvas-toolbar')!
    Object.defineProperties(bar, { offsetTop: { value: 8 }, offsetHeight: { value: 26 } })
    expect(diffEngine.overlays!()).toEqual({ top: 34, bar: 34 })
  })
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
  it('is called what its button says in the Getting Started guides', () => {
    expect(without(['help/guides/activity-monitor.tsx'], '<strong>Fit to view</strong>')).toEqual([])
    expect(sources.filter(({ file, text }) => file.startsWith('help/') && /<strong>Fit<\/strong>/.test(text)).map(({ file }) => file)).toEqual([])
  })
  it('is what every diagram in a page uses; only the SSIS canvases float theirs, and the timeline zooms a time axis', () => {
    expect(sources.filter(({ text }) => text.includes('name="zoom-out"')).map(({ file }) => file).sort()).toEqual([
      'agent/SchedulesTimeline.tsx', 'kit/GraphZoom.tsx', 'ssis-studio/canvas/ControlFlowCanvasView.tsx', 'ssis-studio/canvas/DataFlowView.tsx'
    ])
    const own = sources.filter(({ text }) => text.includes('name="zoom-out"') && text.includes('name="zoom-in"'))
    for (const { file, text } of own) expect(text.indexOf('name="zoom-out"'), file).toBeLessThan(text.indexOf('name="zoom-in"'))
  })
})

describe('summary tiles', () => {
  it('go to two columns by the page\'s own width, before a caption is cut', () => {
    const grid = rules.filter(({ selector }) => selector === '.ssis-overview-metrics')
    expect(grid.map(({ at, declarations }) => [at, declarations.find(({ property }) => property === 'grid-template-columns')?.value])).toEqual([
      [[], 'repeat(4, minmax(0, 1fr))'], [['@container ssis-start (width < 640px)'], 'repeat(2, minmax(0, 1fr))']
    ])
    expect(declared('.ssis-start-inner', 'container')).toBe('ssis-start / inline-size')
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
    expect([none, some].map(host => host.querySelector('.tile')!.hasAttribute('data-failed'))).toEqual([false, true])
  })
  it('color the digit in one rule, so every page reads the same', () => {
    expect(declared('.tile[data-failed] > .tile-value', 'color')).toBe('var(--varia-errorForeground)')
    expect(rules.filter(({ selector, declarations }) => /\.tile-value\b/.test(selector) && declarations.some(({ property, value }) => property === 'color' && /error/i.test(value))).map(({ selector }) => selector)).toEqual(['.tile[data-failed] > .tile-value'])
  })
  it('use the one treatment on every page that counts failures', () => {
    expect(without(['agent/AgentOverview.tsx', 'agent/FleetJobActivity.tsx', 'agent/JobActivityMonitor.tsx', 'agent/JobHistory.tsx', 'ssis/RunHistory.tsx', 'ssis/SsisOperations.tsx'], 'failureTone(')).toEqual([])
  })
})

const buttonsOf = (text: string) => [...text.matchAll(/<button\b[^]*?<\/button>/g)].map(([button]) => button)
/** The markup of each button that is a tab. */
const tabButtons = (text: string) => buttonsOf(text).filter(button => button.includes('role="tab"'))
const sharedTab = /className=(?:"[^"]*\bpage-tab\b|\{`(?:ssis-sub-tab|ssis-dock-tab)(?![\w-]))/

describe('tabs', () => {
  it('shows the full custom name above an untitled query’s original name and state', () => {
    const tab = { id: 'q', database: 'master', dirty: true, savedVersionId: null, name: 'SQLQuery4.sql' }
    const name = 'Monthly revenue by region and customer segment.sql'
    expect(tabTooltip({ ...tab, name, baseName: tab.name })).toBe(`${name}\nSQLQuery4.sql (unsaved changes)`)
    expect(tabTooltip(tab)).toBe('SQLQuery4.sql (unsaved changes)')
    expect(tabTooltip({ ...tab, baseName: tab.name })).toBe('SQLQuery4.sql (unsaved changes)')
  })
  it('keeps a saved query’s path, status and last server without repeating its file name or path', () => {
    const file = { id: 'f', name: 'orders.sql', path: 'C:/q/orders.sql', readOnly: true, encoding: 'utf8' as const }
    const tab = { id: 'q', database: 'master', dirty: true, savedVersionId: 1, name: file.name, file, lastServer: 'sql01' }
    const details = 'C:/q/orders.sql (read-only) (unsaved changes)\nLast connected to sql01'
    expect(tabTooltip({ ...tab, name: 'Orders report', baseName: file.name })).toBe(`Orders report\n${details}`)
    expect(tabTooltip(tab)).toBe(details)
    expect(tabTooltip({ ...tab, baseName: file.name })).toBe(details)
    expect(tabTooltip({ ...tab, name: file.path, baseName: file.name })).toBe(details)
  })
  it('are one of the two shared styles in every file', () => {
    // Tabs of another kind: a result's own, the workspace switch, and rows of more than four filters.
    const own = ['grid/ResultsTabs.tsx', 'results/CompareNotice.tsx', 'ssis-studio/ExpressionEditorModal.tsx', 'ssis-studio/PortabilityDrawer.tsx', 'ssis-studio/WorkspaceSwitcher.tsx']
    expect(sources.filter(({ text }) => tabButtons(text).some(button => !sharedTab.test(button))).map(({ file }) => file).sort()).toEqual(own)
    // The migrated script's files are tabs of the shared kind beside that drawer's filters.
    expect(sources.find(({ file }) => file === 'ssis-studio/PortabilityDrawer.tsx')!.text).toMatch(/className=\{`ssis-sub-tab/)
  })
  it('between the sections of a page share one height, size and weight', () => {
    expect(['height', 'font-size', 'font-weight', 'padding'].map(property => declared('.page-tab', property))).toEqual(['32px', 'var(--varia-size-sm)', '400', '0 var(--varia-space-3)'])
    expect(declared('.page-tab[aria-selected="true"]', 'font-weight')).toBe('600')
    // A tab's own rule only places it.
    const placed = /^(\.inspector-tab|\.connection-tabs > [\w["=-]+\]?|\.activity-pane-tabs > [\w["=-]+\]?|\.deadlock-inspector-tabs > [\w["=-]+\]?)(:[\w-]+|\[[^\]]+\])*$/
    for (const { selector, declarations } of rules.filter(rule => !rule.at.length && rule.selector.split(/,\s*/).some(part => placed.test(part))))
      expect(declarations.map(declaration => declaration.property).filter(property => /^(height|font-|border-bottom|color)/.test(property)), selector).toEqual([])
    const strips = ['activity-pane-tabs', 'connection-tabs', 'deadlock-inspector-tabs', 'inspector-tab-strip', 'securables-tabs', 'ssis-ed-tabs', 'ssis-rhosts-tabs']
    for (const { file, text } of sources) for (const strip of strips) {
      const at = text.search(new RegExp(`className="${strip}[" ]`))
      if (at < 0) continue
      expect(tabButtons(text.slice(at)).length, file).toBeGreaterThan(0)
      expect(tabButtons(text.slice(at)).every(button => button.includes('page-tab')), file).toBe(true)
    }
  })
  it('of Login Properties\' permissions are a framed row of their own, which scrolls when narrow', () => {
    // A plain list, so nothing styled for another page's strip draws it.
    expect(sources.find(({ file }) => file === 'dialogs/pages/SecurablesPage.tsx')!.text).toContain('className="securables-tabs" role="tablist"')
    expect(['display', 'overflow-x', 'border', 'border-bottom', 'background'].map(property => declared('.securables-tabs', property)))
      .toEqual(['flex', 'auto', '1px solid var(--varia-panel-border)', undefined, 'var(--varia-panelTitle-background)'])
  })
  it('of a server\'s page shorten the page\'s words before the server', () => {
    expect(tabNameParts({ kind: 'queryStore', name: queryStoreTitle('server-b', 'AppData') })).toEqual(['Query Store', ' - AppData - server-b'])
    expect(tabNameParts({ kind: 'queryStore', name: queryStoreTitle('West: prod', 'Sales - Q4') })).toEqual(['Query Store', ' - Sales - Q4 - West: prod'])
    expect(tabNameParts({ kind: 'activityMonitor', name: 'Activity Monitor - a - b' })).toEqual(['Activity Monitor', ' - a - b'])
    expect(tabNameParts({ kind: 'agentOverview', name: agentOverviewTabName('server-b') })).toEqual(['Agent Overview', ' - server-b'])
    expect(tabNameParts({ kind: 'agentJobActivity', name: jobActivityTabName('server-b') })).toEqual(['Job Activity Monitor', ' - server-b'])
    expect(tabNameParts({ kind: 'agentLogViewer', name: logViewerTabName('server-b') })).toEqual(['Log File Viewer', ' - server-b'])
    expect(tabNameParts({ kind: 'agentSchedules', name: agentSchedulesTabName('server-b') })).toEqual(['Schedules', ' - server-b'])
    expect(tabNameParts({ kind: 'agentOperators', name: agentOperatorsTabName('server-b') })).toEqual(['Operators and Notifications', ' - server-b'])
    expect(tabNameParts({ kind: 'ssisOperations', name: operationsTabName('server-b') })).toEqual(['Operations', ' - server-b'])
    expect(tabNameParts({ kind: 'bigQueryJobs', name: jobHistoryTabName('my-project') })).toEqual(['Job History', ' - my-project'])
    // Designers, property pages, restores and comparisons: the object they are on stays readable.
    expect(tabNameParts({ kind: 'tableDesigner', name: 'server-b.AppData - dbo.Orders' })).toEqual(['server-b.AppData', ' - dbo.Orders'])
    expect(tabNameParts({ kind: 'databaseProperties', name: dialogTitle('databaseProperties', 'AppData') })).toEqual(['Database Properties', ' - AppData'])
    expect(tabNameParts({ kind: 'tableProperties', name: dialogTitle('tableProperties', 'dbo.Orders') })).toEqual(['Table Properties', ' - dbo.Orders'])
    expect(tabNameParts({ kind: 'restoreDatabase', name: 'Restore Files and Filegroups - AppData' })).toEqual(['Restore Files and Filegroups', ' - AppData'])
    expect(tabNameParts({ kind: 'agentJob', name: agentJobTabName('Nightly - load') })).toEqual(['Job Properties', ' - Nightly - load'])
    expect(tabNameParts({ kind: 'agentAlert', name: agentAlertTabName('Disk full') })).toEqual(['Alert Properties', ' - Disk full'])
    expect(tabNameParts({ kind: 'agentOperator', name: agentOperatorTabName('On call') })).toEqual(['Operator Properties', ' - On call'])
    expect(tabNameParts({ kind: 'credential', name: credentialTabName('Loader') })).toEqual(['Credential Properties', ' - Loader'])
    expect(tabNameParts({ kind: 'agentProxy', name: agentProxyTabName('Loader') })).toEqual(['Proxy Account Properties', ' - Loader'])
    expect(tabNameParts({ kind: 'ssisPackage', name: ssisDocumentName('ssisPackage', 'Daily.dtsx') })).toEqual(['Package Properties', ' - Daily.dtsx'])
    expect(tabNameParts({ kind: 'ssisCatalogProperties', name: catalogPropertiesTabName('SSISDB') })).toEqual(['Catalog Properties', ' - SSISDB'])
    expect(tabNameParts({ kind: 'objectDiff', name: 'Diff: dbo.Orders ↔ dbo.OrdersOld' })).toEqual(['Diff:', ' dbo.Orders ↔ dbo.OrdersOld'])
    expect(tabNameParts({ kind: 'agentJobDiff', name: 'Job Diff: Nightly - load' })).toEqual(['Job Diff:', ' Nightly - load'])
    // Any other document, and a name with nothing after the page, is one text.
    expect(tabNameParts({ kind: 'agentJob', name: agentJobTabName(undefined) })).toBeUndefined()
    expect([tabNameParts({ name: 'orders - old.sql' }), tabNameParts({ kind: 'deadlocks', name: 'Mine' })]).toEqual([undefined, undefined])
    expect(declared('.tab-name[data-page-first]', 'display')).toBe('flex')
    expect(declared('.tab-name[data-page-first] > span', 'flex')).toBe('0 1 auto')
    expect(Number(declared('.tab-name[data-page-first] > span:first-child', 'flex-shrink'))).toBeGreaterThan(1000)
  })
  it('show which one is chosen in forced colors, hovered or not', () => {
    const look = (...states: string[]) => { const style = computed(['button', ...states], true); return ['background-color', 'color', 'border-bottom-color', 'forced-color-adjust'].map(property => style.get(property)) }
    const chosen = ['.page-tab', '[aria-selected="true"]'], hovered = [':hover', ':not(:disabled)']
    expect([look(...chosen), look(...chosen, ...hovered)]).toEqual(Array(2).fill(['Highlight', 'HighlightText', 'Highlight', 'none']))
    // Forced colors paint a transparent border, so the others have none. Padding keeps its room, and nothing of theirs covers the line below the Connect window's strip.
    const other = ['.page-tab', ':not([aria-selected="true"])']
    for (const states of [other, [...other, ...hovered]]) {
      const style = computed(['button', ...states], true)
      expect(['border-bottom-width', 'padding-bottom', 'background-color'].map(property => style.get(property)), states.join('')).toEqual(['0', '2px', 'transparent'])
    }
    expect(declared('.page-tab', 'border-bottom')).toBe('2px solid transparent')
    // Inside the fill, where the ring's color shows: at its edge it would run into the page's background.
    const focused = computed(['button', ...chosen, ':focus-visible'], true)
    expect([focused.get('outline-color'), focused.get('outline-offset')]).toEqual(['2px solid HighlightText', '-4px'])
  })
  it('keep the room of their selected weight, so choosing one moves nothing', () => {
    expect(declared('.tab-label::after', 'font-weight')).toBe('600')
    expect(declared('.tab-label::after', 'visibility')).toBe('hidden')
    // Every tab that turns bold holds its words in the label that keeps the room.
    const bold = sources.flatMap(({ file, text }) => tabButtons(text).filter(button => sharedTab.test(button)).map(button => ({ file, button })))
    expect(new Set(bold.map(({ file }) => file)).size).toBeGreaterThanOrEqual(20)
    expect(bold.filter(({ button }) => !/<TabLabel |\btab-label\b/.test(button)).map(({ file }) => file)).toEqual([])
    expect(without(['results/OutputPane.tsx'], 'className="output-tab-label tab-label" data-label=')).toEqual([])
  })
  it('between views of one thing are filled, at one size and weight', () => {
    for (const tab of ['.output-views button', '.ssis-sub-tab', '.ssis-dock-tab']) {
      expect([declared(tab, 'height'), declared(tab, 'font-size'), declared(tab, 'font-weight')], tab).toEqual(['22px', 'var(--varia-size-sm)', undefined])
    }
    for (const tab of ['.output-views button.active', '.ssis-sub-tab.is-active', '.ssis-dock-tab.is-active']) expect(declared(tab, 'font-weight'), tab).toBe('600')
  })
})

describe('a choice of one', () => {
  it('has no filled switch of its own: a file that presses one of several values is listed here with its reason', () => {
    const pressed = sources.filter(({ text }) => {
      const values = new Map<string, Set<string>>()
      for (const button of buttonsOf(text)) for (const [, name, value] of button.matchAll(/aria-(?:pressed|checked|selected)=\{([\w.]+) === '([\w-]+)'/g)) values.set(name!, (values.get(name!) ?? new Set()).add(value!))
      if ([...values.values()].some(set => set.size > 1) && buttonsOf(text).some(button => /aria-(?:pressed|checked)=\{[\w.]+ === '/.test(button))) return true
      // A pair on one flag: one button pressed while it is on, the other while it is off. The kit's own segments are no switch of a page's.
      const own = buttonsOf(text).filter(button => !button.includes('segmented-option')).join('\n')
      return [...own.matchAll(/aria-(?:pressed|checked)=\{!([\w.]+)/g)].some(([, flag]) => new RegExp(`aria-(?:pressed|checked)=\\{${flag!.replaceAll('.', '\\.')}(?![\\w.])`).test(own))
    }).map(({ file }) => file).sort()
    expect(pressed).toEqual([
      'CrossEngineEditor.tsx', // toolbar toggles beside its other icon buttons
      'agent/FleetJobActivity.tsx', // summary tiles
      'agent/JobActivityMonitor.tsx', // each press looks for that run again, and neither is pressed once the run ends
      'designer/TableDesigner.tsx', // icons only
      'help/Samples.tsx', // a guide's sample
      'help/SsisGuideVisuals.tsx', // a guide's sample
      'ssis-studio/RemoteHostsModal.tsx', // cards with a description
      'ssis-studio/canvas/ControlFlowCanvasView.tsx', // icons only
      'ssis-studio/canvas/DataFlowView.tsx', // icons only
      'ssis-studio/editors/ScriptTaskEditor.tsx', // cards with a description
      'ssis-studio/properties/SsisPropertyGrid.tsx' // icons only
    ])
    expect(without(['ssis-studio/ScriptEditorTab.tsx', 'ssis-studio/ConnectionManagersTab.tsx', 'ssis-studio/SemanticDiffView.tsx', 'ssis-studio/ExecutionOutputLog.tsx', 'ssis-studio/ProblemsPanel.tsx', 'ssis-studio/SchemaPropagationDrawer.tsx', 'ssis-studio/properties/SsisPropertyGrid.tsx',
      'ssis-studio/RemoteWinFormsModal.tsx', 'ssis-studio/ImportSsisdbModal.tsx', 'ssis-studio/NewProjectModal.tsx', 'ssis-studio/editors/ScriptTaskEditor.tsx', 'ssis-studio/editors/ScriptComponentEditor.tsx', 'ssis-studio/editors/SelectScriptComponentTypeModal.tsx',
      'BigQuerySessionChip.tsx', 'results/CellPreviewPanel.tsx', 'plans/PlanDocument.tsx', 'plans/PlanViewer.tsx', 'deadlocks/DeadlockDocument.tsx'], '<Segmented')).toEqual([])
  })
  const options = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('.segmented-option')]
  const press = (key: string) => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  const three = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', disabled: true }, { value: 'c', label: 'C' }]
  it('is made as the arrow keys move, passing over a value that is unavailable', () => {
    const chosen = vi.fn(), host = mount(createElement(Segmented, { id: 'x', label: 'X', value: 'a', onChange: chosen, segments: three }))
    act(() => { options(host)[0]!.focus() })
    press('ArrowRight')
    expect(chosen.mock.calls).toEqual([['c', true]])
    expect(document.activeElement).toBe(options(host)[2])
    expect(options(host).map(option => option.disabled)).toEqual([false, true, false])
    const off = mount(createElement(Segmented, { id: 'y', label: 'Y', value: 'b', onChange: chosen, segments: three }))
    expect(options(off).map(option => option.tabIndex)).toEqual([0, -1, -1])
  })
  it('waits for Enter, Space or a click where it is costly: the arrows only move focus, and the tab stop with it', () => {
    const chosen = vi.fn(), host = mount(createElement(Segmented, { id: 'x', label: 'X', manual: true, value: 'a', onChange: chosen, segments: three }))
    act(() => { options(host)[0]!.focus() })
    press('ArrowRight')
    expect(document.activeElement).toBe(options(host)[2])
    expect([chosen.mock.calls.length, options(host).map(option => option.tabIndex)]).toEqual([0, [-1, -1, 0]])
    press('ArrowRight')
    expect(document.activeElement).toBe(options(host)[0])
    press('End')
    act(() => { options(host)[2]!.click() })
    expect(chosen.mock.calls).toEqual([['c', true]])
    act(() => { options(host)[2]!.blur() })
    expect(options(host).map(option => option.tabIndex)).toEqual([0, -1, -1])
  })
  it('keeps focus and ignores a pick while one is being applied', () => {
    const chosen = vi.fn(), host = mount(createElement(Segmented, { id: 'x', label: 'X', busy: true, value: 'a', onChange: chosen, segments: three }))
    act(() => { options(host)[0]!.focus() })
    press('ArrowRight')
    act(() => { options(host)[2]!.click() })
    expect([chosen.mock.calls.length, document.activeElement === options(host)[0], options(host)[0]!.disabled, options(host)[0]!.getAttribute('aria-disabled')]).toEqual([0, true, false, 'true'])
    expect(declared('.segmented-option[aria-disabled="true"]', 'opacity')).toBe('.5')
  })
  it('is one stop in the BigQuery session popover, where a pick from the keyboard returns focus to the chip', () => {
    const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
    const connection = { id: 'bq', providerId: 'bigquery', options: { provider: 'bigquery', project: 'billing' } }
    const setMode = vi.fn(async () => {})
    const workbench = {
      documents: store({ documents: [{ id: 't', connectionId: 'bq', provider: 'bigquery', database: 'sales' }], busy: false }), queries: store({}), connections: store([connection]),
      settings: store({ values: { 'queryExecution.bigQuery.queryMode': 'session' } }), commands: { execute: vi.fn() }, targets: { setBigQueryMode: setMode }
    }
    const host = mount(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(BigQuerySessionChip, { tabId: 't' }) }))
    const chip = host.querySelector<HTMLButtonElement>('.bigquery-session-chip')!
    act(() => { chip.focus(); chip.click() })
    const popover = document.querySelector<HTMLElement>('.bigquery-session-popover')!
    expect([popover.classList.contains('state-chip-popover'), popover.dataset.tone, popover.getAttribute('aria-label')]).toEqual([true, 'info', 'Tab session'])
    expect([chip.getAttribute('aria-haspopup'), chip.getAttribute('aria-controls')]).toEqual(['dialog', popover.id])
    expect(document.activeElement).toBe(options(popover)[0])
    press('Tab')
    expect(document.activeElement?.textContent).toBe('Close')
    press('Tab')
    press('ArrowRight')
    expect([document.activeElement === options(popover)[1], setMode.mock.calls.length]).toEqual([true, 0])
    act(() => { options(popover)[1]!.click() })
    expect(setMode).toHaveBeenCalledWith('t', 'fresh')
    expect([document.querySelector('.bigquery-session-popover'), document.activeElement]).toEqual([null, chip])
    // A mouse press on any part of the popover leaves the focus where it is, in the query, where F5 and typing go on.
    const query = document.createElement('textarea'), click = (element: Element) => act(() => {
      const down = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
      element.dispatchEvent(down)
      expect(down.defaultPrevented, element.textContent!).toBe(true)
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    const shown = () => document.querySelector<HTMLElement>('.bigquery-session-popover')!, closeButton = () => [...shown().querySelectorAll('button')].find(button => button.textContent === 'Close')!
    const pressOutside = (surface: HTMLElement) => act(() => { surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })) })
    document.body.append(query); query.focus()
    click(chip)
    expect(shown()).not.toBeNull()
    pressOutside(host)
    expect([shown(), document.activeElement]).toEqual([null, query])
    for (const pressed of [() => options(shown())[1]!, closeButton]) {
      click(chip); click(shown().querySelector('.bigquery-session-key')!); click(pressed())
      expect([shown(), document.activeElement]).toEqual([null, query])
    }
    // Opened by a key, the popover holds the focus: a click that closes it gives it to the chip.
    act(() => { chip.focus(); chip.click() })
    expect(shown().contains(document.activeElement)).toBe(true)
    click(closeButton())
    expect([shown(), document.activeElement]).toEqual([null, chip])
    press('ArrowDown')
    expect(document.activeElement).toBe(options(shown())[0])
    press('Escape')
    expect([shown(), document.activeElement]).toEqual([null, chip])
    click(chip)
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(shown()).toBeNull()
    query.remove()
    // The current mode is the second segment in Fresh each run. Keyboard entry skips the first.
    const fresh = { ...workbench, settings: store({ values: { 'queryExecution.bigQuery.queryMode': 'fresh' } }) }
    const freshHost = mount(createElement(WorkbenchProvider, { workbench: fresh as never, children: createElement(BigQuerySessionChip, { tabId: 't' }) }))
    const freshChip = freshHost.querySelector<HTMLButtonElement>('.bigquery-session-chip')!
    act(() => { freshChip.focus(); freshChip.click() })
    expect([shown().getAttribute('aria-label'), document.activeElement]).toEqual(['Fresh each run', options(shown())[1]])
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })) })
    expect(document.activeElement).toBe(closeButton())
    // A press on blank toolbar space takes no focus. Return the dialog's focus to the trigger.
    pressOutside(freshHost)
    expect([shown(), document.activeElement]).toEqual([null, freshChip])
  })
  it('keeps the BigQuery session popover inside a short window, where its list of temp tables scrolls and takes the keyboard', () => {
    const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
    let open = { documents: [{ id: 't', connectionId: 'bq', provider: 'bigquery', database: 'sales' }], busy: false }, changed = () => {}
    const documents = { getSnapshot: () => open, subscribe: (listener: () => void) => { changed = listener; return () => {} } }
    const workbench = {
      documents,
      queries: store({ t: { bigQuerySession: { connectionId: 'bq', info: { sessionId: 's', tempTables: Array.from({ length: 20 }, (_, index) => `stage_${index}`), tempTableCount: 20, scratchTables: [], lastDataset: '' } } } }),
      connections: store([{ id: 'bq', providerId: 'bigquery', options: { provider: 'bigquery', project: 'billing' } }]),
      settings: store({ values: { 'queryExecution.bigQuery.queryMode': 'session' } }), commands: { execute: vi.fn() }, targets: { setBigQueryMode: vi.fn(async () => {}) }
    }
    const names = 20 * 16
    let list = names
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('bigquery-session-popover') ? 200 + list : 0 })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'group' ? names : 0 })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'group' ? list : 0 })
    const host = mount(createElement(WorkbenchProvider, { workbench: workbench as never, children: createElement(BigQuerySessionChip, { tabId: 't' }) }))
    const chip = host.querySelector<HTMLButtonElement>('.bigquery-session-chip')!
    chip.getBoundingClientRect = () => new DOMRect(40, 60, 120, 24)
    const height = window.innerHeight, popover = () => document.querySelector<HTMLElement>('.bigquery-session-popover')!, temps = () => popover().querySelector<HTMLElement>('[role="group"][aria-labelledby$="-temps"]')!
    const tall = (value: number) => act(() => { Object.defineProperty(window, 'innerHeight', { configurable: true, value }); window.dispatchEvent(new Event('resize')) })
    try {
      tall(900)
      act(() => { chip.focus(); chip.click() })
      expect([temps().textContent, temps().getAttribute('tabindex')]).toEqual([expect.stringContaining('stage_19'), null])
      tall(400)
      const { top, maxHeight } = popover().style
      expect(parseFloat(top)).toBeGreaterThanOrEqual(84)
      expect(parseFloat(top) + parseFloat(maxHeight)).toBeLessThanOrEqual(400)
      expect(temps().getAttribute('tabindex')).toBe('0')
      // Cut down to that height, it is measured as tall as it would be in full, so it does not grow back.
      list = 60
      tall(401)
      expect([temps().getAttribute('tabindex'), parseFloat(popover().style.maxHeight)]).toEqual(['0', parseFloat(maxHeight) + 1])
      act(() => { temps().focus() })
      press('Tab')
      expect(popover().contains(document.activeElement) && document.activeElement !== temps()).toBe(true)
      // While documents are busy the mode cannot be chosen, and Tab goes past it instead of staying on the list.
      act(() => { open = { ...open, busy: true }; changed() })
      // In a window too short for the rest too, the popover scrolls, so each stop is brought into view: nothing holds the scroll back.
      const focus = vi.spyOn(HTMLElement.prototype, 'focus')
      const focused = () => document.activeElement === temps() ? 'list' : document.activeElement!.textContent
      act(() => { temps().focus() })
      const order = [1, 2, 3].map(() => { press('Tab'); return focused() })
      expect(order.filter(name => name === 'list')).toHaveLength(1)
      expect(order).toContain('Close')
      expect(focus.mock.calls.slice(-3)).toEqual([[], [], []])
      press('Escape')
      focus.mockClear()
      act(() => { chip.click() })
      expect(popover().contains(document.activeElement)).toBe(true)
      expect(focus.mock.calls.at(-1)).toEqual([])
      chip.getBoundingClientRect = () => new DOMRect(window.innerWidth - 120, 350, 120, 24)
      tall(402)
      expect(parseFloat(popover().style.top) + parseFloat(popover().style.maxHeight)).toBe(346)
      expect(parseFloat(popover().style.left)).toBeLessThan(window.innerWidth - 120)
      act(() => { [...popover().querySelectorAll('button')].find(button => button.textContent === 'Reset Project and Dataset')!.click() })
      expect(workbench.commands.execute).toHaveBeenCalledWith('query.resetBigQuerySessionDefaults', expect.objectContaining({ tabId: 't' }), 'toolbar')
      expect([popover(), document.activeElement]).toEqual([null, chip])
    } finally { Object.defineProperty(window, 'innerHeight', { configurable: true, value: height }); vi.restoreAllMocks() }
    expect([declared('.bigquery-session-temps .bigquery-session-value', 'overflow-y'), declared('.state-chip-popover.bigquery-session-popover', 'overflow')]).toEqual(['auto', 'hidden auto'])
    // The ring of the list stands beside its names, which keep their place.
    expect(['margin-inline', 'padding-inline'].map(property => declared('.bigquery-session-temps[data-scrolls] .bigquery-session-value', property))).toEqual(['calc(-1 * var(--varia-space-1))', 'var(--varia-space-1)'])
  })
  it('waits for a deliberate pick where it writes files, goes back to a server or rebuilds a graph', () => {
    // Each control by its label or, where the page has others that filter what is held, by what its choice calls.
    const costly: readonly (readonly [file: string, control: string])[] = [
      ['ConnectDialog.tsx', 'connect-server-type'],
      ['ssis-studio/ScriptEditorTab.tsx', 'Script execution tier'], ['ssis-studio/ScriptEditorTab.tsx', 'Tier B runtime deployment'], ['ssis-studio/RemoteWinFormsModal.tsx', 'transport mode'],
      ['ssis-studio/ImportSsisdbModal.tsx', 'Import source'], ['ssis-studio/SemanticDiffView.tsx', 'Diff comparison mode'], ['BigQuerySessionChip.tsx', 'setMode('], ['bigquery/JobHistory.tsx', 'service.setScope('], ['agent/JobHistory.tsx', 'history.setWindow('], ['agent/JobHistory.tsx', 'history.setFailedOnly('],
      ['agent/LogFileViewer.tsx', 'service.setDays('], ['restore/RestoreDatabase.tsx', 'update({ source:'], ['restore/RestoreFiles.tsx', 'update({ source:'],
      ['plans/PlanDocument.tsx', 'label="View"'], ['plans/PlanViewer.tsx', 'Plan shown'], ['deadlocks/DeadlockDocument.tsx', 'label="View"']
    ]
    const tags = (file: string) => sources.find(source => source.file === file)!.text.split(/(?=<Segmented\s)/).slice(1).map(text => text.slice(0, text.indexOf('/>')))
    expect(costly.map(([file, control]) => [file, control, tags(file).filter(tag => tag.includes(control)).map(tag => /\smanual\s/.test(tag))]))
      .toEqual(costly.map(([file, control]) => [file, control, [true]]))
  })
  it('leaves the thick border of forced colors to a BigQuery session that holds something', () => {
    const forced = rules.filter(rule => rule.at.join(' ') === '@media (forced-colors: active)').map(rule => ({ ...rule, parts: rule.selector.split(/,\s*/) }))
    const system = (selector: string, property: string) => forced.filter(rule => rule.parts.includes(selector)).flatMap(rule => rule.declarations).find(declaration => declaration.property === property)?.value
    const thick = ['.bigquery-session-chip', '.bigquery-session-popover', '.bigquery-session-chip[data-changed]', '.query-session-override'].map(selector => [system(selector, 'border-color'), system(selector, 'border-width')])
    expect(thick).toEqual([['CanvasText', undefined], ['CanvasText', undefined], [undefined, '2px'], ['CanvasText', '2px']])
    // The chip's second pixel comes out of its padding, so its neighbors stay where they are.
    expect(system('.bigquery-session-chip[data-changed]', 'padding')).toBe('0 calc(var(--varia-space-2) - 1px)')
    // A selector listed twice is two rules run together, the first one's declarations lost.
    expect(rules.map(rule => rule.selector).filter(selector => { const parts = selectorParts(selector); return new Set(parts).size < parts.length })).toEqual([])
  })
  it('keeps the room of its bold label, so a pick moves nothing beside it', () => {
    const room = '.segmented-option[data-label]::after'
    // Its own weight, so one in a bold heading still shows which is chosen.
    expect(declared('.segmented-option', 'font-weight')).toBe('400')
    expect([declared('.segmented-option[aria-checked="true"]', 'font-weight'), declared(room, 'font-weight'), declared(room, 'content'), declared(room, 'visibility')]).toEqual(['600', '600', "attr(data-label) / ''", 'hidden'])
    const host = mount(createElement(Segmented, { id: 'state', label: 'State', value: 'all', onChange: () => {}, segments: [{ value: 'all', label: 'All 3' }, { value: 'fx', label: 'fx 1', name: 'Expressions (1)' }] }))
    expect([...host.querySelectorAll('.segmented-option')].map(option => [option.getAttribute('data-label'), option.getAttribute('aria-label')])).toEqual([['All 3', null], ['fx 1', 'Expressions (1)']])
    // Segments drawn by hand, for an icon or a wrapping label, keep it too.
    const drawn = sources.flatMap(({ file, text }) => buttonsOf(text).filter(button => button.includes('segmented-option')).map(button => ({ file, button })))
    expect(drawn.length).toBeGreaterThan(4)
    expect(drawn.filter(({ button }) => !/<TabLabel |data-label=/.test(button)).map(({ file }) => file)).toEqual([])
  })
  it('is a segmented control, never a pair of chips that turn each other off', () => {
    const pairs = sources.flatMap(({ file, text }) => [...text.matchAll(/className="chip"[^>]*?aria-pressed=\{!(\w+)\}/g)]
      .filter(([, name]) => new RegExp(`className="chip"[^>]*?aria-pressed=\\{${name}\\}`).test(text)).map(() => file))
    expect(pairs).toEqual([])
    expect(without(['activity/panes/ResourcePanes.tsx', 'history/QueryHistoryPanel.tsx', 'ConnectDialog.tsx', 'settings/SqlFormattingPreview.tsx', 'settings/SqlFormattingStudio.tsx', 'ssis-studio/RemoteHostsModal.tsx', 'activity/panes/TempDbMemoryPane.tsx', 'ssis-studio/SsisSearchDock.tsx'], '<Segmented')).toEqual([])
  })
  it('is no chip row in a pane where one value is always on', () => {
    // A row of up to four values, each pressed when it is the state's one value.
    expect(['activity/panes/ResourcePanes.tsx', 'activity/panes/TempDbMemoryPane.tsx'].filter(file => /<ChipGroup\b/.test(sources.find(source => source.file === file)!.text))).toEqual([])
  })
  it('gives way in a narrow toolbar by scrolling, as chips do, not by running past the edge', () => {
    const host = mount(createElement(Segmented, { id: 'view', label: 'View', scroll: true, value: 'all', onChange: () => {}, segments: [{ value: 'all', label: 'All' }, { value: 'log', label: 'Log' }] }))
    const row = host.querySelector<HTMLElement>('[role="radiogroup"]')!
    expect(row.className).toBe('segmented scroll')
    expect([declared('.segmented.scroll', 'min-width'), declared('.segmented.scroll', 'overflow-x'), declared('.segmented.scroll > .segmented-option', 'flex')]).toEqual(['0', 'auto', 'none'])
    Object.defineProperties(row, { scrollWidth: { value: 400 }, clientWidth: { value: 200 } })
    act(() => { row.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, deltaY: 40 })) })
    expect(row.scrollLeft).toBe(40)
  })
})

describe('empty states', () => {
  it('have titles, not sentences: no full stop', () => {
    const titles = sources.flatMap(({ file, text }) => [...text.matchAll(/<EmptyState\b[^]*?\/>/g)].flatMap(([element]) => [...element.matchAll(/title=(?:"([^"]*)"|\{[`']([^`']*)[`']\})/g)].map(match => ({ file, title: match[1] ?? match[2]! }))))
    expect(titles.length).toBeGreaterThan(50)
    expect(titles.filter(({ title }) => title.endsWith('.'))).toEqual([])
    // The title says what is missing; what to do about it is the detail's.
    expect(titles.filter(({ title }) => /^(?:Select|Choose|Pick|Click)\b/.test(title))).toEqual([])
  })
  it('say that nothing is selected on every page with a detail pane', () => {
    expect(without(['agent/SchedulesDocument.tsx', 'agent/JobSchedules.tsx', 'search/SearchDetails.tsx', 'bigquery/JobHistory.tsx', 'plans/PlanProperties.tsx', 'designer/TableDesigner.tsx', 'ssis-studio/properties/SsisPropertiesPane.tsx',
      'agent/JobHistory.tsx', 'agent/JobDiffDocument.tsx', 'agent/SsisCandidate.tsx', 'bigquery/BigQueryPlanViewer.tsx', 'ssis/SsisOperations.tsx', 'ssis-studio/SemanticDiffView.tsx', 'ssis-studio/BlueprintUpdateModal.tsx',
      'results/CellPreviewPanel.tsx', 'results/ColumnProfilePanel.tsx', 'deadlocks/DeadlockViewer.tsx', 'deadlocks/RecentDeadlocksDocument.tsx', 'history/QueryHistoryPanel.tsx', 'query-store/QueryStoreDocument.tsx'], /<EmptyState[^]*?title="No \w+( \w+)? selected"/)).toEqual([])
  })
  it('stand in the middle of the pane they fill', () => {
    expect(['flex', 'justify-content', 'align-items'].map(property => declared('.empty-state', property))).toEqual(['1', 'center', 'center'])
    expect(declared('.agent-job-schedules-main > .agent-schedule-detail:has(> .empty-state)', 'height')).toBe('100%')
  })
  it('say it once: the pane around an empty state does not repeat its title', () => {
    const repeated = sources.flatMap(({ file, text }) => [...text.matchAll(/<EmptyState\b[^]*?title="(No [^"]* selected)"/g)]
      .filter(([, title]) => text.match(new RegExp(`['">]${title}['"<]`, 'g'))!.length > 1).map(() => file))
    expect(repeated).toEqual([])
  })
  it('fill the SSIS comparison while a file is compared, and every class it uses is drawn', async () => {
    const host = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [{ relativePath: 'Orders.dtsx', fileName: 'Orders.dtsx', fileKind: 'dtsx', status: 'modified' }] },
      onCompare: () => new Promise<never>(() => {})
    }))
    await act(async () => { host.querySelector<HTMLButtonElement>('.ssis-diff-file-row')!.click() })
    const loading = host.querySelector('.ssis-diff-main > .empty-state')!
    expect([loading.querySelector('.empty-state-title')?.textContent, loading.querySelector('[data-icon="loading"]') !== null]).toEqual(['Computing 4-layer semantic SSIS diff…', true])
    const css = readFileSync(base + 'styles.css', 'utf8'), view = sources.find(({ file }) => file === 'ssis-studio/SemanticDiffView.tsx')!.text
    const names = new Set([...view.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)].flatMap(([, plain, template]) => (plain ?? template!).match(/(?<![\w-])ssis-diff-[\w-]*\w(?![\w-])/g) ?? []))
    expect(names.size).toBeGreaterThan(30)
    expect([...names].filter(name => !new RegExp(`\\.${name}(?![\\w-])`).test(css))).toEqual([])
  })
  it('style only classes that a rule still draws', () => {
    // A class of its own on a note is there for its padding; without a rule the text sits against the edge.
    const css = readFileSync(base + 'styles.css', 'utf8')
    const notes = sources.flatMap(({ file, text }) => [...text.matchAll(/className="field-note ([\w-]+-(?:empty|same|note|more))"/g)].map(([, name]) => ({ file, name: name! })))
    expect(notes.length).toBeGreaterThan(3)
    expect(notes.filter(({ name }) => !new RegExp(`\\.${name}(?![\\w-])`).test(css))).toEqual([])
  })
  it('centre in a pane that otherwise lays its details out as blocks', () => {
    const panes = [['plans/PlanProperties.tsx', 'plan-properties-pane'], ['deadlocks/DeadlockViewer.tsx', 'deadlock-inspector-body'], ['bigquery/JobHistory.tsx', 'bq-jobs-details-body']] as const
    const centred = rules.find(rule => rule.selector.endsWith(':has(> .empty-state)') && rule.selector.includes(panes[0][1]))
    for (const [file, pane] of panes) {
      expect(without([file], `className="${pane}"`)).toEqual([])
      expect(centred?.selector).toContain(`.${pane}`)
    }
    expect(centred?.declarations.map(({ property, value }) => `${property}: ${value}`)).toEqual(['display: flex', 'flex-direction: column'])
  })
})

describe('header verbs', () => {
  const pages = ['deadlocks/RecentDeadlocksDocument.tsx', 'query-store/QueryStoreDocument.tsx', 'history/QueryHistoryPanel.tsx']

  it('share the document title and action layout across Deadlocks, Query History and Query Store', () => {
    expect(without(pages, /<Document(?:Frame|Header)\b/)).toEqual([])
  })

  it('draw Refresh the same way in every page header', () => {
    expect(without(pages, /className="document-verb"[^<]*<Icon name="refresh" \/>\s*<span(?: className="document-verb-label")?>Refresh<\/span>/)).toEqual([])
  })

  it.each(['.qh-header-actions', '.qs-toolbar'])('keep their names when a narrow %s shows only their icons', bar => {
    const narrow = rules.filter(rule => rule.at.some(at => at.startsWith('@container')) && selectorParts(rule.selector).includes(`${bar} .document-verb-label`))
    expect(narrow.map(rule => rule.declarations.map(entry => entry.property))).toEqual([expect.arrayContaining(['clip-path'])])
    expect(narrow[0].declarations.some(entry => entry.property === 'display' || entry.property === 'visibility')).toBe(false)
  })
})
