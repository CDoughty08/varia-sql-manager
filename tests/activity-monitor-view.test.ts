// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { liveProbes } from '../src/shared/live/catalog'
import { tileSpecs } from '../src/shared/activity/catalog'
import { defaultSettings } from '../src/shared/settings/catalog'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import ProcessesPane from '../src/renderer/src/activity/panes/ProcessesPane'
import RecentQueriesPane from '../src/renderer/src/activity/panes/RecentQueriesPane'
import TempDbMemoryPane from '../src/renderer/src/activity/panes/TempDbMemoryPane'
import { seriesIndex, tileReading } from '../src/renderer/src/activity/tiles'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import Tile, { tileName } from '../src/renderer/src/kit/Tile'
import { ChartView } from '../src/renderer/src/live/ChartView'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { MetricRing } from '../src/renderer/src/live/ring'
import { computed } from './fixtures/css-cascade'
import { FakeCanvas, FakeChartEnvironment, fakeOwner } from './fixtures/fake-canvas'
import { connectionInfo } from './fixtures/workbench'
import { darkColors, mount, styleOf, themedWorkbench } from './fixtures/mounted-workbench'

it('chooses one Sessions view at a time, and offers Clear filters when no session matches', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.activity.open('c1')
  fixture.activity.setProcessesFilter(docId, { text: 'zzz' })
  const handle = fixture.activity.handle(docId)!
  const snapshot = { ...handle.getSnapshot(), status: 'live', probes: { 'activity.sessions': { state: 'fresh', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt: Date.now() } } } as unknown as LiveSnapshot
  const tableHandle = { getSnapshot: () => ({ rowsAvailable: 0, state: 'complete', truncated: undefined }), subscribe: () => () => {}, requestWindow: () => {}, row: () => undefined }
  vi.spyOn(handle, 'table').mockReturnValue({ probe: 'activity.sessions', table: 0, descriptor: { resultId: 1, index: 0, columns: [], rowsRead: 0, rowsStored: 0, rowsAvailable: 0, truncated: undefined }, generation: 1, handle: tableHandle } as never)

  const view = mount(ProcessesPane, { state: fixture.activity.get(docId)!, handle, snapshot, facts: { facets: {}, status: {} }, labelledBy: 'tab-sessions' }, workbench)
  await view.render()

  // UI-316: View is a radiogroup (Segmented), Show remains Chips.
  const viewGroup = view.host.querySelector('[role="radiogroup"][aria-label="View"]')!
  expect(viewGroup).not.toBeNull()
  expect(viewGroup.querySelectorAll('[role="radio"]').length).toBeGreaterThanOrEqual(4)
  const showGroup = view.host.querySelector('[role="group"][aria-label="Show"]')!
  expect(showGroup.querySelectorAll('button.chip')).toHaveLength(2)

  // UI-160: Empty filtered grid shows message + Clear filters button that resets the filter and focuses the filter box.
  const emptyBox = view.host.querySelector('.activity-pane-empty')!
  expect(emptyBox.textContent).toContain('No sessions match the filters.')
  // The button beside the message, not under it: two rows would not fit a pane at its smallest.
  expect([styleOf(emptyBox).get('display'), styleOf(emptyBox).get('padding-block')]).toEqual(['flex', 'var(--varia-space-1)'])
  const clearBtn = emptyBox.querySelector('button')!
  expect(clearBtn.textContent).toBe('Clear filters')
  await act(async () => { clearBtn.click() })
  expect(fixture.activity.get(docId)!.processes.text).toBe('')
  const filterInput = view.host.querySelector<HTMLInputElement>('input[type="search"]')!
  expect(document.activeElement).toBe(filterInput)
})

it('chooses one ranking at a time in Recent Expensive Queries', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.activity.open('c1')
  const handle = fixture.activity.handle(docId)!
  const snapshot = { ...handle.getSnapshot(), status: 'live' } as LiveSnapshot

  const view = mount(RecentQueriesPane, { state: fixture.activity.get(docId)!, handle, snapshot }, workbench)
  await view.render()

  const rankGroup = view.host.querySelector('[role="radiogroup"][aria-label="Rank by"]')!
  expect(rankGroup).not.toBeNull()
  expect(rankGroup.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('CPU')
  const showGroup = view.host.querySelector('[role="group"][aria-label="Show"]')!
  expect(showGroup.querySelectorAll('button.chip')).toHaveLength(1)
})

it('reads Resume with a play icon while paused, with room for it kept', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.activity.open('c1')
  const view = mount(ActivityMonitor, { documentId: docId }, workbench)
  await view.render()

  const toggleBtn = () => view.host.querySelector<HTMLButtonElement>('[data-command="activity.togglePause"]')!
  expect(toggleBtn().textContent).toBe('Pause')
  expect(toggleBtn().getAttribute('data-reserve')).toBe('Resume')
  expect(toggleBtn().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('debug-pause')

  await act(async () => { fixture.activity.togglePause(docId) })
  expect(toggleBtn().textContent).toBe('Resume')
  expect(toggleBtn().getAttribute('data-reserve')).toBe('Resume')
  expect(toggleBtn().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('play')
  // "Resume, pressed" would read as resumed. Split View keeps its words, so it says whether it is on.
  expect(toggleBtn().hasAttribute('aria-pressed')).toBe(false)
  expect(view.host.querySelector('[data-command="activity.toggleSplit"]')!.hasAttribute('aria-pressed')).toBe(true)
})

it('says in one line what the Buffer Pool page is for, and leaves the button to the toolbar', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.activity.open('c1')
  fixture.activity.setTempDbMemoryView(docId, 'bufferPool')
  const handle = fixture.activity.handle(docId)!
  const snapshot = { ...handle.getSnapshot(), status: 'live' } as LiveSnapshot

  const html = renderToStaticMarkup(createElement(WorkbenchProvider, {
    workbench,
    children: createElement(TempDbMemoryPane, { state: fixture.activity.get(docId)!, handle, snapshot })
  }))
  expect(html).toContain('>Buffer Pool</p>')
  expect(html).toContain('>Capture a snapshot to see cached pages by database.</p>')
  // An icon above the two lines would not fit the pane at its smallest.
  expect(html).not.toContain('empty-state-icon')
  expect(html.match(/Capture Buffer Pool Snapshot…/g)).toHaveLength(1)
})

it('keeps room for a tile\'s second line, and draws relative times before the first sample', () => {
  const reservedHtml = renderToStaticMarkup(createElement(Tile, { caption: 'Active Requests', reserveContext: true }))
  expect(reservedHtml).toContain('class="tile-context"')
  const plainHtml = renderToStaticMarkup(createElement(Tile, { caption: 'Executions' }))
  expect(plainHtml).not.toContain('class="tile-context"')

  // ChartView draws relative labels ("1 min ago" / "now") before the first sample arrives.
  const owner = fakeOwner(), env = new FakeChartEnvironment()
  env.time = 1_000_000
  const canvas = new FakeCanvas(owner, 400, 100), root = owner.createElement('div')
  const view = new ChartView({
    canvas: canvas as unknown as HTMLCanvasElement, root: root as unknown as HTMLElement,
    ring: () => undefined, title: 'CPU', series: [{ index: 0, label: 'CPU', color: 'charts.blue' }],
    scale: { unit: 'percent', max: 100 }, window: { spanMs: 60_000, end: 'live' }, labels: 'axes', colors: darkColors, current: false, env
  })
  env.flush()
  expect(canvas.context.texts.slice(3).map(t => t.text)).toEqual(['1 min ago', 'now'])
  view.dispose()
})

it('keeps the server line and says at its end that the server was disconnected', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.activity.open('c1')
  const handle = fixture.activity.handle(docId)!
  const view = mount(ActivityMonitor, { documentId: docId }, workbench)
  await view.render()

  const initialFacts = [...view.host.querySelectorAll('.document-facts dd')].map(el => el.textContent)
  expect(initialFacts.length).toBeGreaterThanOrEqual(2)
  expect(view.host.querySelector('[data-activity-disconnected]')).toBeNull()

  // Disconnect server and mark handle ended/disconnected.
  const ended = { ...handle.getSnapshot(), status: 'ended', ended: { ended: 'disconnected' } } as LiveSnapshot
  vi.spyOn(handle, 'getSnapshot').mockReturnValue(ended)
  await act(async () => { fixture.connections.remove('c1') })
  await view.render()

  const afterFacts = [...view.host.querySelectorAll('.document-facts dd')].map(el => el.textContent)
  expect(afterFacts).toEqual(initialFacts)
  expect(view.host.querySelector('[data-activity-disconnected]')).not.toBeNull()
  // Beside the facts and not above the tiles, so nothing under the line moves (the smoke suite measures it).
  const banner = view.host.querySelector('.activity-banner')!
  expect(banner.previousElementSibling).toBe(view.host.querySelector('.document-facts'))
  expect(view.host.querySelector('.activity-body')!.firstElementChild!.getAttribute('aria-label')).toBe('Server overview')
  // The one line may cut the sentence, so its tooltip has it whole.
  const message = banner.querySelector('.inline-error-message')!
  expect(message.getAttribute('title')).toBe(message.textContent)
})

it('holds a rate tile\'s figures over the baseline after Resume', () => {
  const overviewSeries = liveProbes['activity.overview'].series!.length
  const ring = new MetricRing(16, overviewSeries)
  const row1: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
  row1[seriesIndex('batchRequests')] = 420
  row1[seriesIndex('compilations')] = 15
  ring.push(1000, row1)

  // Resume baseline sample: rate series are null/NaN.
  const row2: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
  ring.push(12000, row2)

  const batchTile = tileSpecs.find(spec => spec.caption === 'Batch Requests/sec')!
  const reading = tileReading(batchTile, ring, defaultSettings)
  expect(reading.value).toBe('420')
  expect(reading.brief).toBe('15/s compiles')
  expect(reading.stale).toBe(true)

  // Next sample delivers a fresh rate: no longer stale.
  const row3: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
  row3[seriesIndex('batchRequests')] = 510
  ring.push(14000, row3)
  const fresh = tileReading(batchTile, ring, defaultSettings)
  expect(fresh.value).toBe('510')
  expect(fresh.stale).toBeUndefined()
})

/** An overview ring with these samples: the named series set, the rest missing. */
function overview(...samples: Readonly<Record<string, number>>[]): MetricRing {
  const width = liveProbes['activity.overview'].series!.length, ring = new MetricRing(16, width)
  samples.forEach((values, sample) => {
    const row: (number | null)[] = Array.from({ length: width }, () => null)
    for (const [id, value] of Object.entries(values)) row[seriesIndex(id)] = value
    ring.push(1_000 * (sample + 1), row)
  })
  return ring
}
const tile = (caption: string) => tileSpecs.find(spec => spec.caption === caption)!

it('drops an old latency, its outline with it, once the server reads and writes nothing', () => {
  const idle = Array.from({ length: 8 }, () => ({ ioMegabytes: 0 }))
  const reading = tileReading(tile('Database I/O'), overview({ ioMegabytes: 5 * 1_048_576, readLatency: 400 }, ...idle), defaultSettings)
  expect(reading).toEqual({ caption: 'Database I/O', value: '0', unit: 'MB/s' })
})

it('never outlines a held figure, in any tile, and names it as the last known one', () => {
  // Past every threshold, then a sample without a value.
  const crossed = Object.fromEntries(tileSpecs.flatMap(spec => [spec.series, ...spec.secondary]).map(id => [id, 1e9]))
  for (const spec of tileSpecs) {
    const before = tileReading(spec, overview(crossed), defaultSettings), held = tileReading(spec, overview(crossed, {}), defaultSettings)
    expect([before.tone !== undefined, before.stale], spec.caption).toEqual([spec.thresholds.length > 0, undefined])
    expect([held.tone, held.stale, held.value, held.context], spec.caption).toEqual([undefined, true, before.value, before.context])
    expect(tileName(held)).toContain(' (last known)')
    expect(tileName(before)).not.toContain('last known')
  }
  // All of a held tile is one sample's: a figure only an older one had stays away.
  expect(tileReading(tile('Database I/O'), overview({ ioMegabytes: 1, readLatency: 400 }, { ioMegabytes: 1 }, {}), defaultSettings).context).toBeUndefined()
})

it('draws a held tile dimmed, without a glyph', () => {
  const held = tileReading(tile('% Processor Time'), overview({ cpuPercent: 99 }, {}), defaultSettings)
  const html = renderToStaticMarkup(createElement(Tile, held))
  expect(html).toContain('aria-label="% Processor Time: 99 % (last known)"')
  expect(html).not.toMatch(/data-tone|codicon/)
  for (const part of ['.tile-value', '.tile-context']) expect(computed([part], false, [['.tile', '[data-stale]']]).get('opacity')).toBe('.6')
})

it('says a crossing once over a held sample, and says one that comes after it', () => {
  const { fixture } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const id = fixture.activity.open('c1'), read = (...samples: Readonly<Record<string, number>>[]) => fixture.activity.noteTones(id, [tileReading(tile('% Processor Time'), overview(...samples), defaultSettings)])
  expect(read({ cpuPercent: 99 })).toBe('% Processor Time is above its critical threshold.')
  expect([read({ cpuPercent: 99 }, {}), read({ cpuPercent: 99 }, {}, { cpuPercent: 98 })]).toEqual([undefined, undefined])
  expect(read({ cpuPercent: 10 })).toBeUndefined()
  expect([read({ cpuPercent: 10 }, {}), read({ cpuPercent: 10 }, {}, { cpuPercent: 98 })]).toEqual([undefined, '% Processor Time is above its critical threshold.'])
})
