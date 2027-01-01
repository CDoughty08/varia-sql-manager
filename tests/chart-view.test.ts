import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { liveUnits, type LiveProbeId, type LiveUnit } from '../src/shared/live/catalog'
import { chartSeriesColors } from '../src/shared/theme/charts'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { axisLabels, chartLabel, formatAgo, formatChartValue, formatClock, formatSpan, niceCeiling, scaleCeiling } from '../src/renderer/src/live/chart-format'
import { columnsWiden } from '../src/renderer/src/grid/measure'
import { ChartLink, ChartView, chartColor, chartLimits, chartTable, forcedColorsDashes, probeCurrent, type ChartBarPattern, type ChartSeries, type ChartViewOptions } from '../src/renderer/src/live/ChartView'
import type { LiveSnapshot, PageVisibility } from '../src/renderer/src/live/LiveService'
import { MetricRing, ringGap } from '../src/renderer/src/live/ring'
import { FakeCanvas, FakeChartEnvironment, fakeOwner, type FakeElement } from './fixtures/fake-canvas'

const dark = resolveBuiltin('dark').colors, light = resolveBuiltin('light').colors
const start = 1_000_000
/** A ring of `points` samples one second apart, ending at the environment's clock. */
function ringOf(points: number, series: number, value: (index: number, series: number) => number | null, flags: (index: number) => number = () => 0): MetricRing {
  const ring = new MetricRing(points, series)
  for (let index = 0; index < points; index++) ring.push(start - (points - 1 - index) * 1000, Array.from({ length: series }, (_, at) => value(index, at)), flags(index))
  return ring
}
interface Fixture { view: ChartView; canvas: FakeCanvas; env: FakeChartEnvironment; root: FakeElement; ring: { current: MetricRing | undefined } }
function chart(o: Partial<ChartViewOptions> & { ringValue?: MetricRing; width?: number; height?: number; env?: FakeChartEnvironment } = {}): Fixture {
  const owner = fakeOwner(), env = o.env ?? new FakeChartEnvironment()
  env.time = start
  const canvas = new FakeCanvas(owner, o.width ?? 400, o.height ?? 100), root = owner.createElement('div')
  const ring = { current: o.ringValue }
  const view = new ChartView({
    canvas: canvas as unknown as HTMLCanvasElement, root: root as unknown as HTMLElement, ring: () => ring.current, title: 'Wave',
    series: [{ index: 0, label: 'Wave', color: 'charts.blue' }], scale: { unit: 'percent', max: 100 }, window: { spanMs: 60_000, end: 'live' }, colors: dark, env,
    ...o
  })
  return { view, canvas, env, root, ring }
}
/** What the tooltip shows for a crosshair sentence: each part's spaces do not break, so it wraps only between parts. */
const tipText = (sentence: string) => sentence.split(' · ').map(part => part.replaceAll(' ', '\u00a0')).join(' · ')
const seriesStrokes = (canvas: FakeCanvas, color: string) => canvas.context.strokes.filter(stroke => stroke.style === color && stroke.width > 1.5)

describe('chart text', () => {
  it('formats values with their units', () => {
    expect(formatChartValue(93.4, 'percent')).toBe('93.4 %')
    expect(formatChartValue(100, 'percent')).toBe('100 %')
    expect(formatChartValue(1234.5, 'perSecond')).toBe('1,235/s')
    expect(formatChartValue(12, 'ms')).toBe('12 ms')
    expect(formatChartValue(2840, 'msPerSecond')).toBe('2,840 ms/s')
    expect(formatChartValue(13.1 * 1048576, 'bytesPerSecond')).toBe('13.1 MB/s')
    expect(formatChartValue(512, 'bytesPerSecond')).toBe('512 B/s')
    expect(formatChartValue(0.25, 'count')).toBe('0.25')
    // The Activity Monitor's page life expectancy is in seconds.
    expect(formatChartValue(3725, 'seconds')).toBe('3,725 s')
    for (const unit of liveUnits) expect(formatChartValue(1, unit)).toMatch(/^1( |\/|$)/)
    expect(formatChartValue(Number.NaN, 'count')).toBe('no value')
  })
  it('rounds scale tops up to a number that halves cleanly', () => {
    expect([0, -3, Number.NaN, 0.3, 0.57, 1, 1.01, 2.2, 4, 7, 9, 10, 2840, 4100].map(niceCeiling)).toEqual([1, 1, 1, 0.4, 0.6, 1, 2, 4, 4, 8, 10, 10, 4000, 6000])
  })
  it('labels an axis in one unit, each value exact and unlike the others', () => {
    const axis = (value: number, unit: LiveUnit) => axisLabels(0, scaleCeiling(value, unit), unit)
    expect(axis(2.3, 'count')).toEqual(['4', '2', '0'])
    expect(axis(0.01, 'count')).toEqual(['0.01', '0.005', '0'])
    expect(axis(4.7 * 1048576, 'bytesPerSecond')).toEqual(['6 MB/s', '3 MB/s', '0 MB/s'])
    expect(axis(900, 'bytesPerSecond')).toEqual(['1,000 B/s', '500 B/s', '0 B/s'])
    expect(axis(1010 * 1024, 'bytesPerSecond')).toEqual(['1 MB/s', '0.5 MB/s', '0 MB/s'])
    // Tops a caller sets need not halve cleanly.
    expect(axisLabels(0, 2.5, 'count')).toEqual(['2.5', '1.25', '0'])
    expect(axisLabels(0, 15, 'seconds')).toEqual(['15 s', '7.5 s', '0 s'])
    for (const unit of liveUnits) for (let value = 0.0001; value < 1e13; value *= 1.7) {
      const top = scaleCeiling(value, unit), labels = axisLabels(0, top, unit)
      expect(top, `${value} ${unit}`).toBeGreaterThanOrEqual(value * (1 - 1e-9))
      expect(new Set(labels).size, labels.join(' / ')).toBe(3)
      expect(new Set(labels.map(label => label.replace(/^[\d.,]+/, ''))).size, labels.join(' / ')).toBe(1)
      const [high, half] = labels.map(label => Number(label.replaceAll(',', '').match(/^[\d.]+/)![0]))
      expect(half * 2, labels.join(' / ')).toBeCloseTo(high, 9)
    }
  })
  it('says when a sample was', () => {
    expect([0, 400, 45_000, 250_000, 3_725_000].map(formatAgo)).toEqual(['now', 'now', '0:45 ago', '4:10 ago', '1:02:05 ago'])
    expect(formatClock(new Date(2026, 9, 22, 22, 41, 7).getTime())).toBe('22:41:07')
    expect([45_000, 60_000, 900_000, 3_600_000, 5_400_000].map(formatSpan)).toEqual(['45 seconds', '1 minute', '15 minutes', '1 hour', '1.5 hours'])
  })
  it('names a chart by its current value and range over the window', () => {
    expect(chartLabel('SQL Server CPU', 'percent', { spanMs: 300_000 }, [{ label: 'CPU', latest: 12, min: 3, max: 40 }])).toBe('SQL Server CPU: 12 %, 3 % to 40 % over the last 5 minutes')
    expect(chartLabel('Database I/O', 'bytesPerSecond', { spanMs: 60_000 }, [{ label: 'Read', latest: 1048576, min: 0, max: 2097152 }, { label: 'Write', latest: Number.NaN, min: 5, max: 5 }]))
      .toBe('Database I/O: Read 1 MB/s, 0 B/s to 2 MB/s; Write no current value, steady at 5 B/s over the last 1 minute')
    expect(chartLabel('Waits', 'msPerSecond', { spanMs: 60_000 }, [{ label: 'Lock', latest: Number.NaN, min: Number.NaN, max: Number.NaN }])).toBe('Waits: no data yet')
  })
})

describe('ChartView', () => {
  it('strokes at most two vertices a device pixel column, whatever the history holds', () => {
    for (const ratio of [1, 2]) {
      const env = new FakeChartEnvironment()
      env.ratio = ratio
      const ring = ringOf(7200, 6, (index, series) => 50 + 40 * Math.sin(index / (3 + series)) + (index % 7))
      const series: ChartSeries[] = Array.from({ length: 6 }, (_, at) => ({ index: at, label: `S${at}`, color: chartColor(at), style: at === 0 ? 'area' : 'line' }))
      const { canvas } = chart({ ringValue: ring, env, width: 1600, height: 160, series, window: { spanMs: 7_200_000, end: 'live' } })
      expect(env.flush()).toBe(1)
      expect(canvas.width).toBe(1600 * ratio)
      const lines = canvas.context.strokes.filter(stroke => stroke.width === 1.75)
      expect(lines).toHaveLength(6)
      for (const stroke of lines) {
        expect(stroke.vertices).toBeGreaterThan(1600 * ratio)
        expect(stroke.vertices).toBeLessThanOrEqual(2 * 1600 * ratio)
        expect(stroke.moves).toBe(1)
      }
      // The area under the first series is filled faintly, in its own color, and costs the same bound plus its baseline.
      const area = canvas.context.fills.filter(fill => fill.alpha < 1)
      expect(area).toEqual([{ style: dark['charts.blue'], alpha: 0.14, vertices: expect.any(Number) }])
      expect(area[0].vertices).toBeLessThanOrEqual(2 * 1600 * ratio + 2)
    }
  })
  it('keeps each column\'s smallest and largest value, in the order they came', () => {
    // 60 samples over a 30-pixel plot: two a column, rising then falling.
    const ring = ringOf(60, 1, index => index < 30 ? index : 60 - index)
    const { canvas, env } = chart({ ringValue: ring, width: 36, height: 100, labels: 'none', window: { spanMs: 60_000, end: 'live' }, scale: { unit: 'count', max: 60 } })
    env.flush()
    const [line] = seriesStrokes(canvas, dark['charts.blue'])
    const ys = line.points.map(([, y]) => y)
    const top = Math.min(...ys)
    // The peak (30) is drawn even though no column keeps every sample.
    expect(top).toBeCloseTo(4 + (1 - 30 / 60) * (98 - 4), 5)
    expect(line.vertices).toBeLessThanOrEqual(2 * 30)
  })
  it('breaks the line at gaps and missing values, and marks a lone sample', () => {
    const ring = ringOf(40, 2, (index, series) => series === 1 && index === 20 ? null : 10 + index, index => index === 10 ? ringGap : 0)
    const { canvas, env } = chart({ ringValue: ring, series: [{ index: 0, label: 'A', color: 'charts.blue' }, { index: 1, label: 'B', color: 'charts.orange' }], scale: { unit: 'count' } })
    env.flush()
    expect(seriesStrokes(canvas, dark['charts.blue'])[0].moves).toBe(2)
    expect(seriesStrokes(canvas, dark['charts.orange'])[0].moves).toBe(3)
    // A sample alone between two gaps still shows, as a one-pixel tick.
    const lone = ringOf(5, 1, index => index === 2 ? 50 : null)
    const single = chart({ ringValue: lone })
    single.env.flush()
    const [tick] = seriesStrokes(single.canvas, dark['charts.blue'])
    expect(tick.vertices).toBe(2)
    expect(tick.points[1][0] - tick.points[0][0]).toBe(1)
  })
  it('draws only while the canvas is on screen and the page is visible, and only what changed', () => {
    const ring = ringOf(10, 1, index => index)
    const listeners = new Set<() => void>()
    let hidden = false
    const page: PageVisibility = { hidden: () => hidden, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) } }
    const { view, canvas, env } = chart({ ringValue: ring, page })
    // One frame however often it is asked for.
    view.invalidate(); view.invalidate()
    expect(env.frames).toHaveLength(1)
    env.flush()
    expect(view.stats.draws).toBe(1)
    // Nothing changed: the frame draws nothing.
    view.invalidate(); env.flush()
    expect(view.stats).toEqual({ frames: 2, draws: 1 })
    // Off screen, a new sample asks for no frame; back on screen it is drawn once.
    env.visibility!(false)
    ring.push(start + 1000, [11])
    view.invalidate()
    expect(env.frames).toHaveLength(0)
    env.visibility!(true)
    env.flush()
    expect(view.stats.draws).toBe(2)
    // A hidden page: the same.
    hidden = true
    for (const listener of listeners) listener()
    ring.push(start + 2000, [12])
    view.invalidate()
    expect(env.frames).toHaveLength(0)
    hidden = false
    for (const listener of listeners) listener()
    env.flush()
    expect(view.stats.draws).toBe(3)
    // A size, pixel ratio, forced colors or theme change redraws.
    canvas.clientWidth = 500; env.size!(); env.flush()
    env.ratio = 2; env.ratioListener!(); env.flush()
    env.forced = true; env.forcedListener!(); env.flush()
    view.setTheme(light); env.flush()
    expect(view.stats.draws).toBe(7)
  })
  it('takes every color from the theme', () => {
    const ring = ringOf(30, 7, (index, series) => index + series)
    const series = chartSeriesColors.map((color, at): ChartSeries => ({ index: at, label: color, color, style: at < 2 ? 'stacked' : at === 2 ? 'area' : 'line' }))
    for (const colors of [dark, light]) {
      const { view, canvas, env } = chart({ ringValue: ring, series, colors, scale: { unit: 'count' }, labels: 'axes', surface: 'editor.background' })
      env.flush()
      view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
      env.flush()
      const allowed = new Set(Object.values(colors))
      expect(canvas.context.styles.filter(style => !allowed.has(style))).toEqual([])
      for (const color of chartSeriesColors) expect(canvas.context.styles).toContain(colors[color])
      for (const key of ['charts.lines', 'charts.foreground', 'editor.background'] as const) expect(canvas.context.styles).toContain(colors[key])
      expect(canvas.context.texts.every(text => text.style === colors['charts.foreground'])).toBe(true)
    }
  })
  it('draws with system colors, strokes only and dashes under forced colors', () => {
    const env = new FakeChartEnvironment()
    env.forced = true
    const ring = ringOf(30, 3, (index, series) => index + series)
    const series: ChartSeries[] = [{ index: 0, label: 'A', color: 'charts.blue', style: 'area' }, { index: 1, label: 'B', color: 'charts.orange' }, { index: 2, label: 'C', color: 'charts.green', style: 'stacked' }]
    const { canvas } = chart({ ringValue: ring, env, series, scale: { unit: 'count' } })
    env.flush()
    // The system colors as the DOM resolves them, never the keywords: a canvas keeps its own stale reading of those.
    expect(new Set(canvas.context.styles)).toEqual(new Set(Object.values(env.palette)))
    // No translucent area and no filled band; only the end markers are filled.
    expect(canvas.context.fills.every(fill => fill.alpha === 1 && fill.vertices === 0)).toBe(true)
    // Each series takes the dash of its place in the chart, as the legend shows it: the stacked band (C, third) is
    // stroked first, then the area (A, first) and the line (B, second).
    const lines = canvas.context.strokes.filter(stroke => stroke.width === 1.75)
    expect(lines.map(stroke => stroke.dash)).toEqual([[...forcedColorsDashes[2]], [...forcedColorsDashes[0]], [...forcedColorsDashes[1]]])
  })
  it('follows the forced palette the DOM resolves, which changes while forced colors stay on', () => {
    // Windows going from Night sky to Desert: forced colors stay active, the palette (and the color scheme) flips.
    const env = new FakeChartEnvironment()
    env.forced = true
    const { view, canvas } = chart({ ringValue: ringOf(30, 1, index => index), env, labels: 'axes' })
    env.flush()
    expect(seriesStrokes(canvas, 'rgb(255, 255, 255)')).toHaveLength(1)
    canvas.context.reset()
    env.palette = { text: 'rgb(61, 61, 61)', canvas: 'rgb(255, 250, 239)', gray: 'rgb(96, 0, 0)' }
    env.forcedListener!()
    env.flush()
    expect(view.stats.draws).toBe(2)
    expect(seriesStrokes(canvas, 'rgb(61, 61, 61)')).toHaveLength(1)
    expect(canvas.context.texts.every(text => text.style === 'rgb(61, 61, 61)')).toBe(true)
    expect(canvas.context.styles).not.toContain('rgb(255, 255, 255)')
    // With no event at all, the next tick's draw still reads the palette again.
    canvas.context.reset()
    env.palette = { text: 'rgb(255, 255, 0)', canvas: 'rgb(0, 0, 0)', gray: 'rgb(0, 255, 0)' }
    view.invalidate(); env.flush()
    expect(seriesStrokes(canvas, 'rgb(255, 255, 0)')).toHaveLength(1)
  })
  it('breaks stacked bands only at a sample with no stacked value at all', () => {
    // A missing series counts as nothing in its column (its band drops onto the one below); a sample with none breaks them.
    const ring = ringOf(30, 2, (index, series) => index === 15 ? null : series === 1 && index === 5 ? null : 10)
    const series: ChartSeries[] = [0, 1].map(at => ({ index: at, label: `C${at}`, color: chartColor(at), style: 'stacked' }))
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count', max: 40 }, labels: 'none', width: 60 })
    env.flush()
    const bands = canvas.context.fills.filter(fill => fill.vertices > 0)
    expect(bands.map(band => band.style)).toEqual([dark['charts.blue'], dark['charts.blue'], dark['charts.orange'], dark['charts.orange']])
    expect(canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'])).toHaveLength(4)
  })
  it('breaks stacked bands at a gap flag though every value is there', () => {
    const ring = ringOf(30, 2, () => 10, index => index === 15 ? ringGap : 0)
    const series: ChartSeries[] = [0, 1].map(at => ({ index: at, label: `C${at}`, color: chartColor(at), style: 'stacked' }))
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count', max: 40 }, labels: 'none', width: 60 })
    env.flush()
    expect(canvas.context.fills.filter(fill => fill.vertices > 0).map(band => band.style)).toEqual([dark['charts.blue'], dark['charts.blue'], dark['charts.orange'], dark['charts.orange']])
    expect(canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'])).toHaveLength(4)
  })
  it('marks a lone stacked sample between two gaps with a one-pixel tick', () => {
    const ring = ringOf(5, 2, () => 10, index => index === 2 || index === 3 ? ringGap : 0)
    const series: ChartSeries[] = [0, 1].map(at => ({ index: at, label: `C${at}`, color: chartColor(at), style: 'stacked' }))
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count', max: 40 }, labels: 'none' })
    env.flush()
    const parts = canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'])
    expect(parts).toHaveLength(6)
    const ticks = parts.filter(part => part.vertices === 2 && part.points[1][0] - part.points[0][0] === 1)
    expect(ticks).toHaveLength(2)
    expect(ticks.every(tick => tick.points[0][1] === tick.points[1][1])).toBe(true)
  })
  it('counts a stacked series missing from some of a column\'s samples as 0 in them', () => {
    // 40 samples over a 20-pixel plot, two a column: A is always 10, B only in every second sample, so B's band adds 5.
    const ring = ringOf(40, 2, (index, series) => series === 0 ? 10 : index % 2 === 0 ? 10 : null)
    const series: ChartSeries[] = [0, 1].map(at => ({ index: at, label: `C${at}`, color: chartColor(at), style: 'stacked' }))
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count', max: 40 }, labels: 'none', width: 26, window: { spanMs: 40_000, end: 'live' } })
    env.flush()
    const y = (value: number) => 98 - value / 40 * 94
    const parts = canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'])
    expect(parts).toHaveLength(2)
    expect(parts[0].points[5][1]).toBeCloseTo(y(10), 6)
    expect(parts[1].points[5][1]).toBeCloseTo(y(15), 6)
  })
  it('gives a series whose index the ring does not have no value, never another series\' values', () => {
    // The ring keeps values sample-major, so index 2 of a two-series ring would read the next sample's first value.
    const ring = ringOf(5, 2, (index, series) => (series + 1) * 100 + index)
    const series: ChartSeries[] = [{ index: 2, label: 'Past', color: 'charts.blue' }, { index: -1, label: 'Before', color: 'charts.orange' }, { index: 0.5, label: 'Half', color: 'charts.green' }, { index: 1, label: 'B', color: 'charts.yellow' }]
    const { view, canvas, env, root } = chart({ ringValue: ring, series, scale: { unit: 'count' }, labels: 'axes' })
    env.flush()
    expect(view.latest()).toEqual([Number.NaN, Number.NaN, Number.NaN, 204])
    expect(view.table().rows[1].values).toEqual(['no value', 'no value', 'no value', '203'])
    for (const color of ['charts.blue', 'charts.orange', 'charts.green'] as const) expect(seriesStrokes(canvas, dark[color]).filter(stroke => stroke.vertices > 0)).toEqual([])
    expect(seriesStrokes(canvas, dark['charts.yellow'])).toHaveLength(1)
    // The scale follows only the series the ring has.
    expect(canvas.context.texts[0].text).toBe('400')
    view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    env.flush()
    expect((root.children.find(child => (child as FakeElement).attributes?.get('role') === 'status') as FakeElement).text).toBe('now · Past no value · Before no value · Half no value · B 204')
  })
  it('redraws a crosshair\'s move without reading the window\'s samples again', () => {
    const ring = ringOf(3600, 2, (index, series) => series === 0 ? index % 100 : 5)
    const series: ChartSeries[] = [{ index: 0, label: 'A', color: 'charts.blue', style: 'area' }, { index: 1, label: 'B', color: 'charts.orange', style: 'stacked' }]
    const link = new ChartLink()
    const one = chart({ ringValue: ring, series, link, labels: 'axes', scale: { unit: 'count' }, width: 600, window: { spanMs: 3_600_000, end: 'live' } })
    const two = chart({ ringValue: ring, series, link, labels: 'axes', scale: { unit: 'count' }, width: 600, window: { spanMs: 3_600_000, end: 'live' } })
    one.env.flush(); two.env.flush()
    const reads = vi.spyOn(ring, 'value')
    for (const clientX of [100, 220, 340]) {
      reads.mockClear()
      one.canvas.listeners.get('pointermove')!({ clientX })
      one.env.flush(); two.env.flush()
      // The crosshair's own sample, a few reads a series, not the 7,200 a draw of the window takes.
      expect(reads.mock.calls.length, `at ${clientX}`).toBeLessThan(20)
    }
    expect([one.view.stats.draws, two.view.stats.draws]).toEqual([4, 4])
    expect(one.canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')).toHaveLength(3)
    // A tick still reads them all.
    reads.mockClear()
    ring.push(start + 1000, [1, 5])
    one.view.invalidate(); one.env.flush()
    expect(reads.mock.calls.length).toBeGreaterThan(3600)
    reads.mockRestore()
  })
  it('draws at most 12 series, however many it is given', () => {
    const ring = ringOf(30, 13, (index, series) => index + series)
    const series = Array.from({ length: 13 }, (_, at): ChartSeries => ({ index: at, label: `S${at}`, color: chartColor(at) }))
    const { view, canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count' } })
    env.flush()
    expect(canvas.context.strokes.filter(stroke => stroke.width === 1.75)).toHaveLength(chartLimits.series)
    expect(view.latest()).toHaveLength(12)
    expect(view.table().rows[0].values).toHaveLength(12)
  })
  it('calls a probe\'s newest sample current only within twice its effective interval', () => {
    const probe = 'debug.synthetic.metrics' as LiveProbeId
    const snapshot = (state: string, age: number | undefined): LiveSnapshot => ({ status: 'live', connectionId: 'c', probes: { [probe]: { state, effectiveIntervalMs: 1000, lastSampleAt: age === undefined ? undefined : start - age } } } as unknown as LiveSnapshot)
    expect(probeCurrent(snapshot('fresh', 1900), probe, start)).toBe(true)
    expect(probeCurrent(snapshot('fresh', 2000), probe, start)).toBe(true)
    expect(probeCurrent(snapshot('fresh', 2500), probe, start)).toBe(false)
    expect(probeCurrent(snapshot('limited', 500), probe, start)).toBe(true)
    expect(probeCurrent(snapshot('stale', 500), probe, start)).toBe(false)
    expect(probeCurrent(snapshot('fresh', undefined), probe, start)).toBe(false)
    // The interval was shortened since: until the next sample the limit is the one the Stale chip uses.
    const shortened = snapshot('fresh', 2500), late = (lateAfterMs: number) => ({ ...shortened, probes: { [probe]: { ...shortened.probes[probe]!, lateAfterMs } } }) as LiveSnapshot
    expect([probeCurrent(late(3000), probe, start), probeCurrent(late(2400), probe, start)]).toEqual([true, false])
  })
  it('puts a stacked crosshair\'s dots on the bands drawn in its column', () => {
    // 3,600 samples over a 100 px plot: 38 a column. A alternates 0 and 100, so its band sits at the column's mean, far
    // from either sample's own value.
    const ring = ringOf(3600, 2, (index, series) => series === 1 ? 10 : index % 2 ? 100 : 0)
    const series: ChartSeries[] = [0, 1].map(at => ({ index: at, label: `S${at}`, color: chartColor(at), style: 'stacked' }))
    const { view, canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count', max: 120 }, labels: 'none', width: 100, window: { spanMs: 3_600_000, end: 'live' } })
    env.flush()
    view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    canvas.context.reset()
    env.flush()
    const [line] = canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')
    const x = line.points[0][0]
    const dots = canvas.context.arcs.filter(arc => arc.radius === 3 && arc.x === x)
    expect(dots).toHaveLength(2)
    // The top of each band where the crosshair stands: the band's parting line passes through the dot.
    const parts = canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'] && stroke.width === 1)
    expect(parts).toHaveLength(2)
    for (const [at, part] of parts.entries()) {
      const top = part.points.find(([px]) => Math.abs(px - x) < 1e-9)
      expect(top, `band ${at}`).toBeDefined()
      expect(dots[at].y).toBeCloseTo(top![1], 6)
    }
  })
  it('stacks bands on each other, parted by the surface', () => {
    const ring = ringOf(20, 3, (index, series) => series === 2 && index === 5 ? null : [100, 50, 25][series])
    const series: ChartSeries[] = [0, 1, 2].map(at => ({ index: at, label: `C${at}`, color: chartColor(at), style: 'stacked' }))
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'msPerSecond' }, labels: 'max' })
    env.flush()
    // The scale's top is the largest column total, rounded up.
    expect(canvas.context.texts.map(text => text.text)).toEqual(['200 ms/s'])
    const bands = canvas.context.fills.filter(fill => fill.vertices > 0)
    expect(bands.map(band => band.style)).toEqual([dark['charts.blue'], dark['charts.orange'], dark['charts.green']])
    const parts = canvas.context.strokes.filter(stroke => stroke.style === dark['panel.background'])
    expect(parts).toHaveLength(3)
    const y = (value: number) => 15 + (1 - value / 200) * (98 - 15)
    expect(parts[2].points[0][1]).toBeCloseTo(y(175), 5)
    expect(parts[0].points[0][1]).toBeCloseTo(y(100), 5)
  })
  it('holds its accessible name still while it has focus, and catches up on blur', () => {
    // A screen reader speaks the focused element's name each time it changes: stepping the crosshair would be cut across
    // by the whole chart sentence every 5 s.
    const ring = ringOf(10, 1, index => 10 + index)
    const { view, canvas, env } = chart({ ringValue: ring })
    env.flush()
    const before = canvas.getAttribute('aria-label')
    canvas.listeners.get('focus')!({})
    for (let at = 1; at <= 14; at++) {
      env.time = start + at * 1000
      ring.push(env.time, [50 + at])
      view.invalidate(); env.flush(); env.advance(0)
    }
    env.advance(6000)
    expect(canvas.getAttribute('aria-label')).toBe(before)
    canvas.listeners.get('blur')!({})
    env.advance(0)
    expect(canvas.getAttribute('aria-label')).toBe('Wave: 64 %, 55 % to 64 % over the last 1 minute')
  })
  it('keeps its accessible name current, at most once every 5 s', () => {
    const ring = ringOf(10, 1, index => 10 + index)
    const { view, canvas, env } = chart({ ringValue: undefined })
    expect(canvas.getAttribute('role')).toBe('img')
    expect(canvas.getAttribute('aria-label')).toBe('Wave: no data yet')
    env.flush()
    expect(view.ariaLabel).toBe('Wave: no data yet')
    const fixture = chart({ ringValue: ring })
    fixture.env.flush()
    expect(fixture.canvas.getAttribute('aria-label')).toBe('Wave: 19 %, 10 % to 19 % over the last 1 minute')
    ring.push(start + 1000, [42])
    fixture.view.invalidate(); fixture.env.flush()
    expect(fixture.canvas.getAttribute('aria-label')).toBe('Wave: 19 %, 10 % to 19 % over the last 1 minute')
    fixture.env.advance(4999)
    expect(fixture.canvas.getAttribute('aria-label')).toMatch(/: 19 %/)
    fixture.env.advance(1)
    expect(fixture.canvas.getAttribute('aria-label')).toBe('Wave: 42 %, 11 % to 42 % over the last 1 minute')
  })
  it('steps a crosshair through the samples with the keys, announces it, and shows it on linked charts', () => {
    const ring = ringOf(10, 1, index => index * 10)
    const link = new ChartLink()
    const one = chart({ ringValue: ring, link }), two = chart({ ringValue: ringOf(10, 1, index => index), link })
    one.env.flush(); two.env.flush()
    const press = (key: string, modifiers: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => one.view.key({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...modifiers })
    const status = () => (one.root.children.find(child => (child as FakeElement).attributes?.get('role') === 'status') as FakeElement).text
    const tip = one.root.children[0] as FakeElement
    expect(press('Escape')).toBe(false)
    expect(press('ArrowLeft', { shiftKey: true })).toBe(false)
    expect(press('ArrowLeft')).toBe(true)
    expect(status()).toBe('now · 90 %')
    expect(press('ArrowLeft')).toBe(true)
    expect(status()).toBe('0:01 ago · 80 %')
    expect(press('Home')).toBe(true)
    expect(status()).toBe('0:09 ago · 0 %')
    expect(press('ArrowLeft')).toBe(true)
    expect(status()).toBe('0:09 ago · 0 %')
    expect(press('End')).toBe(true)
    one.env.flush(); two.env.flush()
    expect(tip.hidden).toBe(false)
    expect(tip.text).toBe(tipText('now · 90 %'))
    // The other chart shows the same moment as a line, without a tooltip of its own.
    const crosshair = (fixture: Fixture) => fixture.canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')
    expect(crosshair(two)).toHaveLength(1)
    expect((two.root.children[0] as FakeElement).hidden).toBe(true)
    expect(press('Escape')).toBe(true)
    expect(status()).toBe('')
    one.env.flush(); two.env.flush()
    expect(tip.hidden).toBe(true)
    two.canvas.context.reset(); two.view.invalidate(); two.env.flush()
    expect(crosshair(two)).toHaveLength(0)
  })
  it('follows the pointer with the crosshair and its tooltip', () => {
    const ring = ringOf(61, 1, index => index)
    const { canvas, env, root } = chart({ ringValue: ring, width: 400 })
    env.flush()
    // Halfway across the plot (1 px to 395 px) is 30 s ago.
    canvas.listeners.get('pointermove')!({ clientX: 198 })
    env.flush()
    const tip = root.children[0] as FakeElement
    expect(tip.text).toBe(tipText('0:30 ago · 30 %'))
    expect(tip.hidden).toBe(false)
    canvas.listeners.get('pointerleave')!({})
    env.flush()
    expect(tip.hidden).toBe(true)
  })
  it('lists the window as a table, newest first, sampled evenly when long', () => {
    const ring = ringOf(300, 1, index => index, index => index === 299 ? ringGap : 0)
    const { view } = chart({ ringValue: ring, window: { spanMs: 600_000, end: 'live' } })
    const { rows, total } = view.table()
    expect(total).toBe(300)
    expect(rows).toHaveLength(chartLimits.tableRows)
    expect(rows[0]).toEqual({ time: 'now', values: ['299 %'], gapBefore: true })
    expect(rows.at(-1)).toEqual({ time: '4:59 ago', values: ['0 %'], gapBefore: false })
    // The ring's first sample is flagged (a view's baseline), but no gap lies between rows the table lists.
    const fresh = chart({ ringValue: ringOf(5, 1, index => index, index => index === 0 ? ringGap : 0) })
    expect(fresh.view.table(5).rows.map(row => row.gapBefore)).toEqual([false, false, false, false, false])
    // Nor before the oldest row of a window that starts after the ring's first sample.
    const later = chart({ ringValue: ringOf(10, 1, index => index, index => index === 5 ? ringGap : 0), window: { spanMs: 4000, end: 'live' } })
    expect(later.view.table().rows.map(row => [row.values[0], row.gapBefore])).toEqual([['9 %', false], ['8 %', false], ['7 %', false], ['6 %', false], ['5 %', false]])
    expect(view.table(60).rows).toHaveLength(60)
    expect(view.table(1000).rows).toHaveLength(120)
    // A fixed window names samples by the clock; both of its ends are in it.
    view.setWindow({ spanMs: 10_000, end: start - 100_000 })
    expect(view.table().rows.map(row => row.time)).toEqual(Array.from({ length: 11 }, (_, k) => formatClock(start - 100_000 - k * 1000)))
    expect(chart({ ringValue: undefined }).view.table()).toEqual({ rows: [], total: 0 })
  })
  it('gives View as table\'s grid the time and one number column a series, a gap marked on its row', () => {
    const series: ChartSeries[] = [{ index: 1, label: 'Wave', color: 'charts.blue' }, { index: 2, label: 'Rate', color: 'charts.orange' }]
    const table = chartTable(series, [{ time: 'now', values: ['5 %', '2/s'], gapBefore: true }, { time: '0:01 ago', values: ['4 %'], gapBefore: false }])
    expect(table.columns).toEqual([{ name: 'Time' }, { name: 'Wave', kind: 'number' }, { name: 'Rate', kind: 'number' }])
    // A row is as wide as the columns, whatever the sample gave: a value it lacks is NULL, never a shifted column.
    expect(table.rows).toEqual([['now (after a gap)', '5 %', '2/s'], ['0:01 ago', '4 %', null]])
    expect(chartTable([], []).columns).toEqual([{ name: 'Time' }])
  })
  it('has the chart table\'s columns sized again only when a value outgrows every one before it', () => {
    const series: ChartSeries[] = [{ index: 1, label: 'Rate', color: 'charts.blue' }]
    const table = (value: string) => chartTable(series, [{ time: 'now', values: [value], gapBefore: false }])
    // The first table sets the lengths; it is what the grid sized its columns from.
    const first = columnsWiden([], table('0/s'))
    expect(first).toEqual({ widest: [4, 4], grew: false })
    expect(columnsWiden(first.widest, table('9/s')).grew).toBe(false)
    const wider = columnsWiden(first.widest, table('12,345/s'))
    expect(wider).toEqual({ widest: [4, 8], grew: true })
    // A shorter value later keeps the widest, and asks for nothing.
    expect(columnsWiden(wider.widest, table('1/s'))).toEqual({ widest: [4, 8], grew: false })
    // A re-fit sizes every column from the table it happens on, narrowing one whose long value has gone: from then on that
    // column outgrows its width at its new length, not at its longest ever.
    const row = (time: string, value: string) => chartTable(series, [{ time, values: [value], gapBefore: time.startsWith('0:40') }])
    const gap = columnsWiden([], row('0:40 ago', '0/s'))
    expect(gap.widest).toEqual([22, 4])
    const refit = columnsWiden(gap.widest, row('now', '12,345/s'))
    expect(refit).toEqual({ widest: [4, 8], grew: true })
    expect(columnsWiden(refit.widest, chartTable(series, [{ time: 'now', values: ['1/s'], gapBefore: true }])).grew).toBe(true)
    // While a measure is pending the grid sizes from the latest table: the lengths are that table's, not the wider one before.
    const pending = columnsWiden(gap.widest, row('now', '0/s'), false)
    expect(pending).toEqual({ widest: [4, 4], grew: false })
    expect(columnsWiden(pending.widest, chartTable(series, [{ time: 'now', values: ['1/s'], gapBefore: true }])).grew).toBe(true)
    // A column that is not drawn (a row's tone) has no width to outgrow.
    const toned = (tone: string | null) => ({ columns: [{ name: 'Source' }, { name: 'Tone', role: 'tone' as const }], rows: [['Load', tone]] })
    expect(columnsWiden(columnsWiden([], toned(null)).widest, toned('warning')).grew).toBe(false)
  })
  it('uses fixed timeline dates for axes and accessibility and the full interval for a keyboard reading', () => {
    const ring = ringOf(3, 1, index => index + 1)
    const formatAxis = (time: number) => time === ring.time(0) ? 'Dec 29' : 'Dec 30'
    const { view, env, canvas, root } = chart({ ringValue: ring, labels: 'axes', window: {
      spanMs: ring.lastTime! - ring.time(0), end: ring.lastTime!, formatAxis, formatSample: () => 'Dec 30 18:00–Dec 31 18:00'
    } })
    env.flush()
    expect(canvas.context.texts.slice(3).map(t => t.text)).toEqual(['Dec 29', 'Dec 30'])
    expect(canvas.getAttribute('aria-label')).toContain('from Dec 29 to Dec 30')
    view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    const status = root.children.find(node => (node as FakeElement).attributes?.get('role') === 'status') as FakeElement
    expect(status.text).toContain('Dec 30 18:00–Dec 31 18:00')
    view.dispose()
  })
  it('labels expanded charts with values and times', () => {
    const ring = ringOf(30, 1, index => index)
    const live = chart({ ringValue: ring, labels: 'axes', scale: { unit: 'count' }, window: { spanMs: 900_000, end: 'live' } })
    live.env.flush()
    expect(live.canvas.context.texts.map(text => text.text)).toEqual(['40', '20', '0', '15 min ago', 'now'])
    const fixed = chart({ ringValue: ring, labels: 'axes', scale: { unit: 'count' }, window: { spanMs: 20_000, end: start } })
    fixed.env.flush()
    expect(fixed.canvas.context.texts.slice(3).map(text => text.text)).toEqual([formatClock(start - 20_000), formatClock(start)])
  })
  it('draws a sparkline as one trace with its end marker, and nothing to hover', () => {
    const ring = ringOf(30, 1, index => index)
    const { view, canvas, env } = chart({ ringValue: ring, variant: 'sparkline', series: [{ index: 0, label: 'CPU', color: 'charts.blue', style: 'area' }] })
    env.flush()
    expect(canvas.context.texts).toEqual([])
    expect(canvas.context.strokes.filter(stroke => stroke.style === dark['charts.lines'])).toEqual([])
    expect(canvas.context.strokes.filter(stroke => stroke.width === 1.5)).toHaveLength(1)
    expect(canvas.context.arcs).toEqual([{ x: expect.any(Number), y: expect.any(Number), radius: 2 }])
    expect(canvas.listeners.size).toBe(0)
    expect(view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })).toBe(false)
  })
  it('reports the latest value of each series', () => {
    const ring = ringOf(5, 2, (index, series) => series === 1 && index === 4 ? null : index * (series + 1))
    const { view } = chart({ ringValue: ring, series: [{ index: 0, label: 'A', color: 'charts.blue' }, { index: 1, label: 'B', color: 'charts.orange' }] })
    expect(view.latest()).toEqual([4, 6])
  })
  it('lists the table and the latest values whatever size the canvas has', () => {
    // A chart whose table took its place (or a tile collapsed in a narrow layout) has no canvas size.
    const ring = ringOf(30, 1, index => index)
    const { view, canvas } = chart({ ringValue: ring, width: 0, height: 0 })
    expect(view.table().total).toBe(30)
    expect(view.table().rows[0]).toEqual({ time: 'now', values: ['29 %'], gapBefore: false })
    expect(view.latest()).toEqual([29])
    expect(view.key({ key: 'Home', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })).toBe(true)
    canvas.clientWidth = 400; canvas.clientHeight = 100
    expect(view.table().total).toBe(30)
  })
  it('leaves no tooltip behind when the canvas loses its size', () => {
    const ring = ringOf(30, 1, index => index)
    const { canvas, env, root } = chart({ ringValue: ring })
    env.flush()
    canvas.listeners.get('pointermove')!({ clientX: 200 })
    env.flush()
    const tip = root.children[0] as FakeElement
    expect(tip.hidden).toBe(false)
    canvas.clientWidth = 0; canvas.clientHeight = 0; env.size!(); env.flush()
    expect(tip.hidden).toBe(true)
  })
  it('scales to the series that have values when one has none in the window', () => {
    const ring = ringOf(296, 2, (index, series) => series === 0 ? 100 + index : null)
    const series: ChartSeries[] = [{ index: 0, label: 'Read', color: 'charts.blue' }, { index: 1, label: 'Write', color: 'charts.orange' }]
    const { canvas, env } = chart({ ringValue: ring, series, scale: { unit: 'count' }, window: { spanMs: 600_000, end: 'live' } })
    env.flush()
    expect(canvas.context.texts.map(text => text.text)).toEqual(['400'])
    const ys = seriesStrokes(canvas, dark['charts.blue'])[0].points.map(([, y]) => y)
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(40)
  })
  it('marks a table row after a gap that fell between two sampled rows', () => {
    const ring = ringOf(600, 1, index => index, index => index === 301 ? ringGap : 0)
    const { view } = chart({ ringValue: ring, window: { spanMs: 600_000, end: 'live' } })
    const { rows, total } = view.table(120)
    expect(total).toBe(600)
    expect(rows.filter(row => row.gapBefore)).toHaveLength(1)
    // The row that is marked is the oldest sampled one after the gap.
    const marked = rows.findIndex(row => row.gapBefore)
    expect(Number.parseInt(rows[marked].values[0])).toBeGreaterThanOrEqual(301)
    expect(Number.parseInt(rows[marked + 1].values[0])).toBeLessThan(301)
  })
  it('hides the keyboard crosshair, here and on linked charts, when focus leaves the canvas', () => {
    const ring = ringOf(10, 1, index => index)
    const link = new ChartLink()
    const one = chart({ ringValue: ring, link }), two = chart({ ringValue: ring, link })
    one.env.flush(); two.env.flush()
    one.view.key({ key: 'ArrowLeft', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    one.env.flush(); two.env.flush()
    const tip = one.root.children[0] as FakeElement
    expect(tip.hidden).toBe(false)
    two.canvas.context.reset()
    one.canvas.listeners.get('blur')!({})
    one.env.flush(); two.env.flush()
    expect(tip.hidden).toBe(true)
    expect(two.view.stats.draws).toBe(3)
    expect(two.canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')).toHaveLength(0)
    // A pointer's crosshair stays: the pointer is still over the chart.
    one.canvas.listeners.get('pointermove')!({ clientX: 200 })
    one.env.flush()
    one.canvas.listeners.get('blur')!({})
    one.env.flush()
    expect(tip.hidden).toBe(false)
  })
  it('clears the crosshair it drove on linked charts when disposed', () => {
    const ring = ringOf(10, 1, index => index)
    const link = new ChartLink()
    const one = chart({ ringValue: ring, link }), two = chart({ ringValue: ring, link })
    one.env.flush(); two.env.flush()
    one.view.key({ key: 'Home', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    two.env.flush()
    const crosshair = () => two.canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')
    expect(crosshair()).toHaveLength(1)
    one.view.dispose()
    two.canvas.context.reset(); two.view.setTitle('Other'); two.env.flush()
    expect(crosshair()).toHaveLength(0)
  })
  it('steps right, clamps at the newest sample, and keeps a keyboard crosshair on the oldest sample as the window moves', () => {
    const ring = ringOf(61, 1, index => index)
    const { view, env, root, canvas } = chart({ ringValue: ring })
    env.flush()
    const press = (key: string) => view.key({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    const status = () => (root.children.find(child => (child as FakeElement).attributes?.get('role') === 'status') as FakeElement).text
    press('Home')
    expect(status()).toBe('1:00 ago · 0 %')
    press('ArrowRight')
    expect(status()).toBe('0:59 ago · 1 %')
    press('End'); press('ArrowRight')
    expect(status()).toBe('now · 60 %')
    press('Home')
    env.flush()
    const tip = root.children[0] as FakeElement
    expect(tip.hidden).toBe(false)
    // A new sample moves the window on past the oldest sample, under the crosshair: the crosshair moves to the window's
    // new oldest sample rather than vanishing while the status still says where it is.
    env.time = start + 1000
    ring.push(start + 1000, [61])
    canvas.context.reset()
    view.invalidate(); env.flush()
    expect(tip.hidden).toBe(false)
    expect(tip.text).toBe(tipText('1:00 ago · 1 %'))
    expect(canvas.context.strokes.filter(stroke => stroke.dash.join() === '2,2')).toHaveLength(1)
    press('ArrowRight')
    expect(status()).toBe('0:59 ago · 2 %')
    // A pointer's crosshair stays under the pointer: as the window moves, it shows the sample now at that place.
    canvas.listeners.get('pointermove')!({ clientX: 1 })
    env.flush()
    expect(tip.text).toBe(tipText('1:00 ago · 1 %'))
    env.time = start + 2000
    ring.push(start + 2000, [62])
    view.invalidate(); env.flush()
    expect(tip.hidden).toBe(false)
    expect(tip.text).toBe(tipText('1:00 ago · 2 %'))
  })
  it('keeps a pointer\'s crosshair under the pointer while ticks move the window, here and on linked charts', () => {
    const ring = ringOf(61, 1, index => index)
    const link = new ChartLink()
    const one = chart({ ringValue: ring, width: 400, link }), two = chart({ ringValue: ring, width: 400, link })
    one.env.flush(); two.env.flush()
    const tip = one.root.children[0] as FakeElement
    const line = (fixture: Fixture) => fixture.canvas.context.strokes.find(stroke => stroke.dash.join() === '2,2')?.points[0][0]
    // Near the plot's right edge (1 px to 395 px): 5 s ago.
    one.canvas.listeners.get('pointermove')!({ clientX: 362 })
    one.env.flush(); two.env.flush()
    expect(tip.text).toBe(tipText('0:05 ago · 55 %'))
    const x = line(one)!
    for (let at = 1; at <= 8; at++) {
      one.env.time = two.env.time = start + at * 1000
      ring.push(start + at * 1000, [60 + at])
      one.canvas.context.reset(); two.canvas.context.reset()
      one.view.invalidate(); two.view.invalidate(); one.env.flush(); two.env.flush()
      expect(tip.hidden).toBe(false)
      expect(tip.text).toBe(tipText(`0:05 ago · ${55 + at} %`))
      expect(line(one)).toBeCloseTo(x, 6)
      expect(line(two)).toBeCloseTo(x, 6)
    }
  })
  it('maps the pointer to the plot inside the value axis\'s labels', () => {
    const ring = ringOf(61, 1, index => index)
    const { canvas, env, root } = chart({ ringValue: ring, width: 400, labels: 'axes' })
    env.flush()
    // "100 %" is the widest label: 30 px in the fake context, so the plot runs from 40 px to 395 px.
    canvas.listeners.get('pointermove')!({ clientX: 40 + (395 - 40) / 2 })
    env.flush()
    expect((root.children[0] as FakeElement).text).toBe(tipText('0:30 ago · 30 %'))
    // The widest label starts inside the canvas, or its first digit is cut.
    const drawn = canvas.context.texts.filter(text => text.align === 'right')
    expect(drawn.length).toBeGreaterThanOrEqual(3)
    expect(Math.min(...drawn.map(text => text.x - canvas.context.measureText(text.text).width))).toBeGreaterThanOrEqual(4)
  })
  it('places the tooltip inside the plot, beside the crosshair on the side with room', () => {
    const ring = ringOf(61, 1, index => index)
    const { canvas, env, root } = chart({ ringValue: ring, width: 400 })
    env.flush()
    const tip = root.children[0] as FakeElement
    canvas.listeners.get('pointermove')!({ clientX: 100 })
    env.flush()
    const crosshairX = () => canvas.context.strokes.find(stroke => stroke.dash.join() === '2,2')!.points[0][0]
    // The plot's top is the 'max' label's line (11 + 4 px); the tip sits 2 px below it.
    expect(tip.style.top).toBe('17px')
    expect(Number.parseFloat(tip.style.left)).toBeGreaterThan(crosshairX())
    canvas.context.reset()
    canvas.listeners.get('pointermove')!({ clientX: 390 })
    env.flush()
    expect(Number.parseFloat(tip.style.left) + tip.offsetWidth).toBeLessThan(crosshairX())
    expect(Number.parseFloat(tip.style.left)).toBeGreaterThanOrEqual(1)
  })
  it('puts the tooltip over the plot, or under it, where that shows, so it covers no point being read', () => {
    const { canvas, env, root } = chart({ ringValue: ringOf(61, 1, index => index), width: 400 })
    env.flush()
    const tip = root.children[0] as FakeElement
    const top = (around: { over: number; under: number }) => {
      env.around = around
      canvas.listeners.get('pointermove')!({ clientX: 100 + around.over + around.under })
      env.flush()
      return Number.parseFloat(tip.style.top)
    }
    // The plot starts at 15 px, and the tooltip is 18 px tall.
    expect(top({ over: 40, under: 40 }) + tip.offsetHeight).toBeLessThanOrEqual(15)
    expect(top({ over: 0, under: 40 })).toBeGreaterThan(canvas.clientHeight - 20)
    // Cut off on both sides, it stays inside.
    expect(top({ over: 0, under: 0 })).toBe(17)
  })
  it('keeps the newest readings above the plot and clear of the title row buttons', () => {
    const actions = { left: 280, top: -26, bottom: 0 }
    const { canvas, env, root, view } = chart({ ringValue: ringOf(61, 1, index => index), width: 400, labels: 'axes', headerActions: () => actions })
    env.around = { over: 80, under: 0 }
    env.flush()
    const tip = root.children[0] as FakeElement
    for (const clientX of [396, 370, 330]) {
      canvas.listeners.get('pointermove')!({ clientX })
      env.flush()
      expect(Number.parseFloat(tip.style.left) + tip.offsetWidth).toBeLessThan(actions.left)
      expect(Number.parseFloat(tip.style.top) + tip.offsetHeight).toBeLessThan(8)
    }
    // A narrow card has too little room beside its buttons. Keep the full reading above them.
    canvas.clientWidth = 200
    actions.left = 90
    env.size!()
    view.key({ key: 'End', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    env.flush()
    expect(Number.parseFloat(tip.style.top) + tip.offsetHeight).toBeLessThan(actions.top)
    expect(Number.parseFloat(tip.style.left) + tip.offsetWidth).toBeLessThanOrEqual(canvas.clientWidth)
  })
  it('uses the full width over a legend until a wrapped reading reaches the header controls', () => {
    const series: ChartSeries[] = [{ index: 0, label: 'Read', color: 'charts.blue' }, { index: 1, label: 'Write', color: 'charts.orange' }]
    const { canvas, env, root } = chart({ ringValue: ringOf(61, 2, index => index), series, labels: 'axes', headerActions: () => ({ left: 280, top: -48, bottom: -22 }) })
    env.around = { over: 80, under: 0 }
    env.flush()
    const tip = root.children[0] as FakeElement
    canvas.listeners.get('pointermove')!({ clientX: 396 })
    env.flush()
    expect(Number.parseFloat(tip.style.left)).toBeGreaterThan(280)
    tip.offsetHeight = 40
    canvas.listeners.get('pointermove')!({ clientX: 370 })
    env.flush()
    expect(Number.parseFloat(tip.style.left) + tip.offsetWidth).toBeLessThan(280)
    expect(Number.parseFloat(tip.style.top) + tip.offsetHeight).toBeLessThan(8)
  })
  it('keeps a tooltip wider than a narrow plot inside the plot, on both sides', () => {
    // The fake tooltip is 80 px wide; this plot runs from 1 px to 55 px.
    const ring = ringOf(61, 1, index => index)
    const { canvas, env, root } = chart({ ringValue: ring, width: 60 })
    env.flush()
    const tip = root.children[0] as FakeElement
    for (const clientX of [2, 28, 54]) {
      canvas.listeners.get('pointermove')!({ clientX })
      env.flush()
      expect(tip.hidden).toBe(false)
      expect(tip.style.maxWidth).toBe('54px')
      const left = Number.parseFloat(tip.style.left)
      expect(left, `at ${clientX}`).toBeGreaterThanOrEqual(1)
      expect(left + Math.min(tip.offsetWidth, Number.parseFloat(tip.style.maxWidth)), `at ${clientX}`).toBeLessThanOrEqual(55)
    }
  })
  it('reads clock times instead of "now" while its probe is not current, as its view says', () => {
    const ring = ringOf(30, 1, index => index)
    const changes: number[] = []
    const { view, canvas, env } = chart({ ringValue: ring, labels: 'axes', scale: { unit: 'count' }, window: { spanMs: 60_000, end: 'live' } })
    view.subscribe(() => changes.push(env.time))
    env.flush()
    expect(canvas.context.texts.slice(3).map(text => text.text)).toEqual(['1 min ago', 'now'])
    expect(view.table().rows[0].time).toBe('now')
    // The chart does not guess from the spacing of its samples: however long no sample comes, it waits for its view.
    env.advance(60_000)
    view.invalidate(); env.flush()
    expect(view.table().rows[0].time).toBe('now')
    expect(env.timers).toEqual([])
    // Collection stopped (a pause, a stale or failing probe, a lost backend): the view says so, and the chart's times
    // turn to clock times at once, its listeners told (no tick comes).
    canvas.context.reset()
    view.setCurrent(false)
    view.setCurrent(false)
    expect(changes).toEqual([env.time])
    env.flush()
    expect(canvas.context.texts.slice(3).map(text => text.text)).toEqual([formatClock(start - 60_000), formatClock(start)])
    expect(view.table().rows[0].time).toBe(formatClock(start))
    env.advance(5000)
    expect(view.ariaLabel).toBe(`Wave: 29, 0 to 29 from ${formatClock(start - 60_000)} to ${formatClock(start)}`)
    // Collecting again: "now" again.
    ring.push(env.time, [30])
    view.setCurrent(true)
    env.flush()
    expect(view.table().rows[0].time).toBe('now')
    expect(changes).toHaveLength(2)
    // Built not current (a chart of a paused view), it starts with clock times.
    expect(chart({ ringValue: ring, current: false }).view.table().rows[0].time).toBe(formatClock(env.time))
  })
  it('redraws and tells its listeners when its ring is resized without a tick', () => {
    const ring = ringOf(30, 1, index => index)
    const { view, env } = chart({ ringValue: ring })
    let told = 0
    view.subscribe(() => { told++ })
    env.flush()
    ring.resize(10)
    view.ringChanged()
    env.flush()
    expect([view.stats.draws, told, view.table().total]).toEqual([2, 1, 10])
  })
  it('names a fixed window by its clock times', () => {
    expect(chartLabel('SQL Server CPU', 'percent', { from: new Date(2026, 9, 22, 13, 5, 0).getTime(), to: new Date(2026, 9, 22, 13, 10, 0).getTime() }, [{ label: 'CPU', latest: 12, min: 3, max: 40 }]))
      .toBe('SQL Server CPU: 12 %, 3 % to 40 % from 13:05:00 to 13:10:00')
    const ring = ringOf(30, 1, index => index)
    const { view, env } = chart({ ringValue: ring, window: { spanMs: 20_000, end: start - 5000 } })
    env.flush()
    expect(view.ariaLabel).toBe(`Wave: 24 %, 4 % to 24 % from ${formatClock(start - 25_000)} to ${formatClock(start - 5000)}`)
  })
  it('redraws when the pixel ratio alone changes', () => {
    const ring = ringOf(10, 1, index => index)
    const { view, canvas, env } = chart({ ringValue: ring, width: 400 })
    env.flush()
    expect(canvas.width).toBe(400)
    env.ratio = 2
    env.ratioListener!()
    env.flush()
    expect(canvas.width).toBe(800)
    expect(view.stats.draws).toBe(2)
  })
  it('describes its keys to assistive technology', () => {
    const { canvas, root } = chart({ ringValue: ringOf(5, 1, index => index) })
    expect(canvas.getAttribute('aria-roledescription')).toBe('chart')
    const id = canvas.getAttribute('aria-describedby')!
    const described = root.children.find(child => (child as FakeElement).attributes?.get('id') === id) as FakeElement
    expect(described.text).toMatch(/Left and Right .*Home and End .*Escape/)
    const spark = chart({ ringValue: ringOf(5, 1, index => index), variant: 'sparkline' })
    expect(spark.canvas.getAttribute('aria-describedby')).toBeNull()
  })
  it('keeps status colors out of the series colors', () => {
    expect(chartSeriesColors).not.toContain('charts.red')
    // @ts-expect-error charts.red is a status color: charts never use it as a series.
    const red: ChartSeries = { index: 0, label: 'Failed', color: 'charts.red' }
    expect(red.color).toBe('charts.red')
  })
  it('lets go of everything when disposed', () => {
    const ring = ringOf(5, 1, index => index)
    const link = new ChartLink()
    const { view, canvas, env, root } = chart({ ringValue: ring, link })
    const other = chart({ ringValue: ring, link })
    other.env.flush()
    view.dispose()
    expect(env.frames).toHaveLength(0)
    expect(root.children).toHaveLength(0)
    expect(canvas.listeners.size).toBe(0)
    expect([env.visibility, env.size, env.forcedListener, env.ratioListener]).toEqual([undefined, undefined, undefined, undefined])
    expect(env.timers).toEqual([])
    other.view.key({ key: 'End', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    view.invalidate()
    expect(env.frames).toHaveLength(0)
  })
  it('P2-21: pauses and cancels rAF redraws when workspaceHidden() is true, then redraws when workspace returns', () => {
    let wsHidden = true
    const listeners = new Set<() => void>()
    const page: PageVisibility = {
      hidden: () => false,
      workspaceHidden: () => wsHidden,
      subscribe: fn => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }
    }
    const { view, env } = chart({ ringValue: ringOf(5, 1, index => index), page })
    expect(env.frames).toHaveLength(0)
    view.invalidate()
    expect(env.frames).toHaveLength(0)

    wsHidden = false
    for (const fn of listeners) fn()
    expect(env.frames).toHaveLength(1)

    // Switching back to SSIS Studio cancels any queued frame immediately.
    wsHidden = true
    for (const fn of listeners) fn()
    view.invalidate()
    expect(env.frames).toHaveLength(0)
    view.dispose()
  })
  it('draws variant "bars" with theme colors, dense-column reduction, overlays, hit-testing, and skips unchanged setBars()', () => {
    const ring = new MetricRing(1000, 1)
    for (let i = 0; i < 1000; i++) ring.push(i, [10 + (i % 50)], 0)
    const barsConfig = {
      band: [20, 40] as const,
      median: 30,
      medianLabel: 'median 00:00:30',
      selectedIndex: 999,
      xLabels: [{ index: 0, text: 'Nov 1' }, { index: 999, text: 'Nov 20' }],
      colorAt: (index: number) => (index === 500 ? 'charts.red' as const : 'charts.blue' as const),
      priorityAt: (index: number) => (index === 500 ? 5 : 0),
      revision: 'rev-1'
    }
    const { view, canvas, env } = chart({
      ringValue: ring,
      width: 300,
      height: 104,
      variant: 'bars',
      labels: 'axes',
      series: [{ index: 0, label: 'Duration', color: 'charts.blue' }],
      scale: { unit: 'seconds', min: 0, max: 60 },
      window: { spanMs: 999, end: 999 },
      bars: barsConfig
    })
    env.flush()
    expect(view.stats.draws).toBe(1)
    // Status red for failed bar + blue for succeeded bars both came strictly from theme colors
    expect(canvas.context.styles).toContain(dark['charts.red'])
    expect(canvas.context.styles).toContain(dark['charts.blue'])
    // The usual range is a tint of the succeeded color, whatever the bars' own.
    expect(canvas.context.fills.filter(fill => fill.alpha === 0.16).map(fill => fill.style)).toEqual([dark['charts.succeeded']])
    // Identical revision/selection/active skips redraws
    view.setBars({ ...barsConfig })
    env.flush()
    expect(view.stats.draws).toBe(1)
    // Changing activeIndex triggers redraw
    view.setBars({ ...barsConfig, activeIndex: 500 })
    env.flush()
    expect(view.stats.draws).toBe(2)
    // Hit testing resolves valid bar index and center
    const center = view.barCenter(500)
    expect(center).toBeDefined()
    expect(center!.x).toBeGreaterThan(0)
    const hit = view.barAtClientX(center!.x)
    expect(hit).toBeDefined()
    expect(hit!.index).toBeGreaterThanOrEqual(495)
    expect(hit!.index).toBeLessThanOrEqual(505)
    // M4: bars variant sets aria-roledescription and keyboard instructions aria-describedby
    expect(canvas.getAttribute('aria-roledescription')).toBe('chart')
    expect(canvas.getAttribute('aria-describedby')).toBe(view.keysId)
    view.dispose()
  })
  it('caps the width of a few bars, each in the middle of its slot with its label under it, and names the median beside the plot', () => {
    const drawn = (count: number, width: number) => {
      const ring = new MetricRing(count, 1)
      for (let i = 0; i < count; i++) ring.push(i, [30], 0)
      const { view, canvas, env } = chart({
        ringValue: ring, width, height: 104, variant: 'bars', labels: 'axes',
        series: [{ index: 0, label: 'Duration', color: 'charts.blue' }], scale: { unit: 'seconds', min: 0, max: 60 }, window: { spanMs: Math.max(1, count - 1), end: count - 1 },
        bars: { colorAt: () => 'charts.blue', median: 30, medianLabel: 'median 00:00:30', xLabels: [{ index: 0, text: 'Nov 1' }, { index: count - 1, text: 'Nov 20' }], revision: 'few' }
      })
      env.flush()
      const bars = canvas.context.fills.filter(fill => fill.style === dark['charts.blue']).map(fill => ({ x: fill.x!, width: fill.width! }))
      const text = (words: string) => canvas.context.texts.find(item => item.text === words)
      const centers = [0, count - 1].map(index => view.barCenter(index)!.x)
      view.dispose()
      return { bars, centers, median: text('median 00:00:30'), labels: [text('Nov 1')!.x, text('Nov 20')!.x] }
    }
    const few = drawn(2, 1000)
    expect(few.bars.map(bar => bar.width)).toEqual([40, 40])
    few.bars.forEach((bar, index) => expect(bar.x + bar.width / 2).toBeCloseTo(few.centers[index]!, 6))
    expect(few.labels).toEqual(few.centers)
    // The labels of narrow bars at the ends are wider than their bars: they stay inside the plot rather than run past it.
    const many = drawn(60, 1000), [first, end] = many.centers as [number, number], halfSlot = (end - first) / 59 / 2
    expect(halfSlot).toBeLessThan(15)
    expect(many.labels[0]).toBeCloseTo(first - halfSlot + 'Nov 1'.length * 3, 6)
    expect(many.labels[1]).toBeCloseTo(end + halfSlot - 'Nov 20'.length * 3, 6)
    // Past the last bar, however many there are.
    for (const shown of [few, many]) {
      const last = shown.bars.at(-1)!
      expect(shown.median!.x).toBeGreaterThan(last.x + last.width)
      expect(shown.median!.x + 'median 00:00:30'.length * 6).toBeLessThanOrEqual(1000)
    }
    // Too narrow for both, the bars have the room; the line stays.
    expect(drawn(2, 160).median).toBeUndefined()
  })
  it('draws a hollow bar as an outline, and as a broken column where the bars are too narrow for one', () => {
    const drawn = (count: number) => {
      const ring = new MetricRing(count, 1)
      for (let i = 0; i < count; i++) ring.push(i, [30], 0)
      const { view, canvas, env } = chart({
        ringValue: ring, width: 300, height: 104, variant: 'bars', labels: 'axes',
        series: [{ index: 0, label: 'Duration', color: 'charts.blue' }], scale: { unit: 'seconds', min: 0, max: 60 }, window: { spanMs: count - 1, end: count - 1 },
        bars: { colorAt: () => 'charts.gray', hollowAt: () => true, revision: 'hollow' }
      })
      env.flush()
      const filled = canvas.context.fills.filter(fill => fill.style === dark['charts.gray']).length
      const dashes = new Set(canvas.context.strokes.filter(stroke => stroke.style === dark['charts.gray']).map(stroke => stroke.dash.join()))
      view.dispose()
      return { filled, dashes: [...dashes] }
    }
    // The last count shares pixel columns between bars.
    expect([10, 200, 1000].map(drawn)).toEqual([{ filled: 0, dashes: [''] }, { filled: 0, dashes: ['2,2'] }, { filled: 0, dashes: ['2,2'] }])
  })
  it('gives each bar pattern a drawing of its own under forced colors', () => {
    const drawing = (pattern: ChartBarPattern) => {
      const ring = new MetricRing(1, 1)
      ring.push(0, [30], 0)
      const { view, canvas, env } = chart({
        ringValue: ring, width: 60, height: 104, variant: 'bars', labels: 'none',
        series: [{ index: 0, label: 'Duration', color: 'charts.blue' }], scale: { unit: 'seconds', min: 0, max: 60 }, window: { spanMs: 1, end: 0 },
        bars: { colorAt: () => 'charts.blue', patternAt: () => pattern, revision: pattern }
      })
      env.forced = true
      env.forcedListener?.()
      env.flush()
      const text = env.palette.text
      const drawn = JSON.stringify([canvas.context.fills.filter(fill => fill.style === text).length, canvas.context.strokes.filter(stroke => stroke.style === text)])
      view.dispose()
      return drawn
    }
    const patterns: ChartBarPattern[] = ['solid', 'hatched', 'lined', 'dotted', 'hollow', 'dashed']
    expect(new Set(patterns.map(drawing)).size).toBe(patterns.length)
  })
  it('M5: differentiates bar outcomes by pattern and draws surface backdrop halos under forced colors', () => {
    const ring = new MetricRing(3, 1)
    ring.push(0, [30], 0)
    ring.push(1, [45], 0)
    ring.push(2, [20], 0)
    const { view, canvas, env } = chart({
      ringValue: ring,
      width: 240,
      height: 104,
      variant: 'bars',
      labels: 'axes',
      series: [{ index: 0, label: 'Duration', color: 'charts.blue' }],
      scale: { unit: 'seconds', min: 0, max: 60 },
      window: { spanMs: 2, end: 2 },
      bars: {
        median: 30,
        medianLabel: 'median 00:00:30',
        selectedIndex: 0,
        colorAt: () => 'charts.blue',
        patternAt: index => index === 0 ? 'solid' : index === 1 ? 'hatched' : 'hollow',
        revision: 'fc-1'
      }
    })
    env.forced = true
    env.forcedListener?.()
    env.flush()
    // Surface ('Canvas') backdrop halo strokes drawn for selected bar & median line, plus diagonal hatch strokes for hatched bar
    expect(canvas.context.strokes.some(stroke => stroke.style === env.palette.canvas && stroke.width >= 3)).toBe(true)
    expect(canvas.context.strokes.some(stroke => stroke.style === env.palette.text && stroke.moves >= 2)).toBe(true)
    view.dispose()
  })
})

describe('chart smoke suite', () => {
  it('polls a chart\'s name for longer than the chart takes to rename itself', () => {
    const source = readFileSync('scripts/chart-smoke.mjs', 'utf8')
    const timeout = Number(/const labelSettles = \{ timeout: ([\d_]+) \}/.exec(source)?.[1].replaceAll('_', ''))
    expect(timeout).toBeGreaterThanOrEqual(chartLimits.labelMs + 5000)
    const polls = source.split('\n').filter(line => /expect\.poll\(.*\.label\b/.test(line))
    expect(polls.length).toBeGreaterThan(0)
    expect(polls.filter(line => !line.includes('labelSettles'))).toEqual([])
  })
})
