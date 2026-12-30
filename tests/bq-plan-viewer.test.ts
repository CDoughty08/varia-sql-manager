// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bigQueryJobPlanParamsSchema, bigQueryJobPlanResultSchema, stageBadges, stagePhaseShares,
  type BigQueryJobPlan, type BigQueryPlanStage
} from '../src/shared/bigquery/plan'
import { bigQueryCopyToTableParamsSchema, writeDispositionLabels } from '../src/shared/bigquery/copy'
import {
  bigQueryWindowedProfileParamsSchema, computeApprovedMaxBytesBilled, isBigQueryComplexStatsType
} from '../src/shared/bigquery/windowed-profile'
import {
  buildTimeTravelCloneSql, buildTimeTravelQuerySql, validateCloneDestination, validateTimeTravelTimestamp
} from '../src/shared/bigquery/time-travel'
import { cssVariable } from '../src/shared/theme/registry'
import type { VariaApi } from '../src/shared/contracts'
import { requestSchemas } from '../src/main/validation'
import { baselineRequestFor, ownedBigQueryResultFor } from '../src/main/backend/results-port'
import { cancellableRequests } from '../src/main/backend/renderer-requests'
import { bigQueryPlanCanvasColors } from '../src/renderer/src/bigquery/BigQueryPlanCanvas'
import { buildTimelineRing, layoutBigQueryPlan } from '../src/renderer/src/bigquery/BigQueryPlanLayout'
import BigQueryPlanViewer, {
  bigQueryPlanCacheLimits, clearBigQueryPlanCache, clearBigQueryPlanCacheForConnection,
  estimateBigQueryPlanBytes, getBigQueryPlanCacheBytes, getBigQueryPlanCacheCount, timelineSeries
} from '../src/renderer/src/bigquery/BigQueryPlanViewer'
import { bigQueryPlanCacheKey, writeBigQueryPlanCache } from '../src/renderer/src/bigquery/BigQueryPlanCache'
import BigQueryPlanDocument from '../src/renderer/src/bigquery/BigQueryPlanDocument'
import { BigQueryPlanService } from '../src/renderer/src/bigquery/BigQueryPlanService'
import { BigQuerySpendService } from '../src/renderer/src/bigquery/BigQuerySpendService'
import LoadSampleDialog from '../src/renderer/src/results/LoadSampleDialog'
import { SaveToTableDialogContent, isProductionEnvironment, saveToTableFieldError } from '../src/renderer/src/bigquery/SaveToTableDialog'
import { SaveToTableService } from '../src/renderer/src/bigquery/SaveToTableService'
import { TimeTravelDialogContent } from '../src/renderer/src/bigquery/TimeTravelDialog'
import WindowedProfileView, { clearWindowedProfileCache, releaseWindowedProfiles } from '../src/renderer/src/bigquery/WindowedProfileView'
import { clearInFlightWindowedProfile, setInFlightWindowedProfile } from '../src/renderer/src/bigquery/WindowedProfileCache'
import { outputContribution } from '../src/renderer/src/contributions/output'
import { explorerContribution } from '../src/renderer/src/contributions/explorer'
import { CommandService } from '../src/renderer/src/core/commands'
import { Emitter } from '../src/renderer/src/core/events'
import { ChartView } from '../src/renderer/src/live/ChartView'
import { chartLabel, formatElapsed } from '../src/renderer/src/live/chart-format'
import ColumnProfilePanel from '../src/renderer/src/results/ColumnProfilePanel'
import OutputPane from '../src/renderer/src/results/OutputPane'
import { availableViews, hasBigQueryPlan } from '../src/renderer/src/results/output-view'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { resolveBuiltin } from '../src/shared/theme/resolve'

const canvasMock = vi.hoisted(() => ({ fail: false, failAsync: false, activeClassAtAsyncFail: '', activeClassAfterAsyncFail: '' }))
vi.mock('../src/renderer/src/bigquery/BigQueryPlanCanvas', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/bigquery/BigQueryPlanCanvas')>()
  class MockBigQueryPlanCanvas {
    private disposed = false
    constructor(opts: { failed?: () => void }) {
      if (canvasMock.fail) opts.failed?.()
      else if (canvasMock.failAsync) {
        queueMicrotask(() => {
          if (this.disposed) return
          canvasMock.activeClassAtAsyncFail = document.activeElement?.className ?? ''
          opts.failed?.()
          canvasMock.activeClassAfterAsyncFail = document.activeElement === document.body
            ? 'BODY'
            : (document.activeElement?.className ?? '')
        })
      }
    }
    setLayout() {}
    setColors() {}
    select() {}
    zoom() {}
    actualSize() {}
    fit() {}
    handleKeyDown() {}
    dispose() { this.disposed = true }
  }
  return { ...actual, BigQueryPlanCanvas: MockBigQueryPlanCanvas }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  canvasMock.fail = false
  canvasMock.failAsync = false
  canvasMock.activeClassAtAsyncFail = ''
  canvasMock.activeClassAfterAsyncFail = ''
  clearWindowedProfileCache()
  clearBigQueryPlanCache()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function planDocuments() {
  let activeId = 'query', serial = 0
  const listeners = new Set<() => void>()
  const activate = vi.fn((id: string) => {
    activeId = id
    for (const f of listeners) f()
  })
  return {
    getSnapshot: () => ({ activeId }),
    subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f) } },
    registerProvider: () => ({ dispose: vi.fn() }),
    openCustom: vi.fn(() => {
      const id = 'tab-' + ++serial
      activate(id)
      return { id } as never
    }),
    activate
  }
}

async function mount(ui: ReactNode, overrides: Partial<Workbench> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wb = {
    api: {},
    notifications: { notify: vi.fn() },
    output: { subscribe: () => () => {}, getSnapshot: () => 0, get: () => ({}) },
    ...overrides
  } as unknown as Workbench
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench: wb, children: ui }))
  })
  return { host, wb, root }
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

const sampleStages: BigQueryPlanStage[] = [
  {
    id: '0',
    name: 'S00: Input',
    status: 'COMPLETE',
    slotMs: 4200,
    waitMsAvg: 10, waitMsMax: 20, waitRatioAvg: 0.05, waitRatioMax: 0.1,
    readMsAvg: 200, readMsMax: 300, readRatioAvg: 0.5, readRatioMax: 0.6,
    computeMsAvg: 100, computeMsMax: 150, computeRatioAvg: 0.35, computeRatioMax: 0.4,
    writeMsAvg: 30, writeMsMax: 50, writeRatioAvg: 0.1, writeRatioMax: 0.15,
    recordsRead: 500_000,
    recordsWritten: 120_000,
    shuffleOutputBytes: 4_194_304,
    shuffleOutputBytesSpilled: 0,
    parallelInputs: 16,
    completedParallelInputs: 16,
    inputStages: [],
    steps: [{ kind: 'READ', substeps: ['$1:order_id, $2:amount', 'FROM sales.orders'] }]
  },
  {
    id: '1',
    name: 'S01: Join+',
    status: 'COMPLETE',
    slotMs: 18_500,
    waitMsAvg: 400, waitMsMax: 850, waitRatioAvg: 0.42, waitRatioMax: 0.8,
    readMsAvg: 120, readMsMax: 180, readRatioAvg: 0.1, readRatioMax: 0.15,
    computeMsAvg: 100, computeMsMax: 620, computeRatioAvg: 0.38, computeRatioMax: 0.9,
    writeMsAvg: 80, writeMsMax: 120, writeRatioAvg: 0.1, writeRatioMax: 0.15,
    recordsRead: 120_000,
    recordsWritten: 25_000,
    shuffleOutputBytes: 16_777_216,
    shuffleOutputBytesSpilled: 2_097_152,
    parallelInputs: 32,
    completedParallelInputs: 32,
    inputStages: ['0'],
    steps: [
      { kind: 'JOIN', substeps: ['INNER HASH JOIN EACH WITH EACH ON $1 = $10'] },
      { kind: 'AGGREGATE', substeps: ['GROUP BY $1', '$20 := SUM($2)'] }
    ]
  }
]

const samplePlan: BigQueryJobPlan = {
  jobId: 'bq_job_1',
  project: 'varia-alpha',
  location: 'US',
  state: 'done',
  statementType: 'SELECT',
  totalSlotMs: 22_700,
  totalBytesProcessed: 52_428_800,
  totalBytesBilled: 52_428_800,
  cacheHit: false,
  stages: sampleStages,
  timeline: [
    { elapsedMs: 500, totalSlotMs: 3200, activeUnits: 16, pendingUnits: 4, completedUnits: 2 },
    { elapsedMs: 1500, totalSlotMs: 14_000, activeUnits: 24, pendingUnits: 1, completedUnits: 18 },
    { elapsedMs: 42_000, totalSlotMs: 22_700, activeUnits: 0, pendingUnits: 0, completedUnits: 48 }
  ]
}

describe('QOL-24 BigQuery Query Plan layout, badges, slot timeline & viewer', () => {
  it('lays out stage DAG topologically left-to-right with directed edges and deduplicates duplicate ids', () => {
    const layout = layoutBigQueryPlan([
      sampleStages[0],
      { ...sampleStages[0], name: 'Duplicate S00' },
      { ...sampleStages[1], inputStages: ['0', '0', '1'] }
    ])
    expect(layout.nodes).toHaveLength(2)
    expect(layout.edges).toHaveLength(1)
    const s0 = layout.nodes.find(n => n.id === '0')!
    const s1 = layout.nodes.find(n => n.id === '1')!
    expect(s0.stage.name).toBe('S00: Input')
    expect(s0.layer).toBe(0)
    expect(s1.layer).toBe(1)
    expect(s1.x).toBeGreaterThan(s0.x + s0.width)
    expect(layout.edges[0].fromId).toBe('0')
    expect(layout.edges[0].toId).toBe('1')
  })

  it('computes Skew (>4x), Shuffle Spill (>0), Wait Contention badges and consistent-unit phase shares', () => {
    expect(stageBadges(sampleStages[0])).toEqual([])
    const badges = stageBadges(sampleStages[1])
    expect(badges.map(b => b.kind)).toEqual(['skew', 'spill', 'wait'])
    expect(badges[0].label).toBe('Skew 6.2×')
    expect(badges[1].label).toBe('Shuffle Spill')
    // In the unit of the inspector's own Shuffle spilled figure.
    expect(badges[1].detail).toBe('Spilled 2.00 MiB of shuffle output to disk.')
    expect(badges[2].label).toBe('Wait Contention')

    const shares = stagePhaseShares(sampleStages[0])
    expect(shares.hasData).toBe(true)
    expect(shares.wait + shares.read + shares.compute + shares.write).toBeCloseTo(1, 5)

    // Never mix ratios with ms and ignore NaN
    const mixedShares = stagePhaseShares({
      id: '9', name: 'Mixed', inputStages: [], steps: [],
      waitRatioAvg: 0.25, readMsAvg: 5000, computeRatioAvg: 0.75, writeRatioAvg: Number.NaN
    })
    expect(mixedShares.hasData).toBe(true)
    expect(mixedShares.wait).toBeCloseTo(0.25, 5)
    expect(mixedShares.read).toBe(0)
    expect(mixedShares.compute).toBeCloseTo(0.75, 5)
    expect(mixedShares.write).toBe(0)
  })

  it('keeps the last sample distinct from the padded timeline domain and renders that time in the header', async () => {
    expect(buildTimelineRing([])).toMatchObject({ lastSampleMs: undefined, spanMs: 1000 })
    const short = [{ elapsedMs: 200 }, { elapsedMs: 50 }]
    expect(buildTimelineRing(short)).toMatchObject({ lastSampleMs: 200, spanMs: 1000, endMs: 1000 })
    expect(buildTimelineRing(samplePlan.timeline)).toMatchObject({ lastSampleMs: 42000, spanMs: 42000 })
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      jobId: samplePlan.jobId, initialPlan: { ...samplePlan, timeline: short }
    }))
    expect(host.textContent).toContain('Last sample: 200 ms')
    expect(host.querySelector('button[aria-label="Reset Zoom to 100%"]')?.classList.contains('graph-zoom')).toBe(true)
  })

  it('names each timeline line beside its statistic, in no color of the phases above', async () => {
    const { host } = await mount(createElement(BigQueryPlanViewer, { jobId: samplePlan.jobId, initialPlan: samplePlan }))
    // A short pane starts it collapsed, with no lines to name.
    expect(host.querySelector('.bq-timeline-key')).toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>('.bq-plan-timeline-toggle')!.click())
    const keys = [...host.querySelectorAll<HTMLElement>('.bq-timeline-key')]
    expect(keys.map(key => key.parentElement!.textContent!.split(':')[0])).toEqual(['Peak active', 'Peak pending', 'Completed'])
    expect(keys.map(key => key.style.background)).toEqual(timelineSeries.map(series => `var(${cssVariable(series.color)})`))
    const colors = resolveBuiltin('dark').colors, { phaseWait, phaseCompute, phaseWrite } = bigQueryPlanCanvasColors(colors)
    // Blue is Read's too, but the area under Active is unlike a phase bar; the two lines share no color with a phase.
    for (const series of timelineSeries.slice(1)) expect([phaseWait, phaseCompute, phaseWrite, bigQueryPlanCanvasColors(colors).phaseRead]).not.toContain(colors[series.color])
  })

  it('returns focus to the disclosure when resizing automatically hides a focused timeline', async () => {
    let measure: (() => void) | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly resized: () => void) {}
      observe(element: Element) {
        if (element.classList.contains('bq-plan-main')) measure = this.resized
      }
      disconnect() {}
    })
    cleanups.push(() => vi.unstubAllGlobals())
    const { host } = await mount(createElement(BigQueryPlanViewer, { jobId: samplePlan.jobId, initialPlan: samplePlan }))
    const pane = host.querySelector<HTMLElement>('.bq-plan-main')!
    const toggle = host.querySelector<HTMLButtonElement>('.bq-plan-timeline-toggle')!
    const resize = (height: number) => act(() => {
      Object.defineProperty(pane, 'clientHeight', { value: height, configurable: true })
      measure!()
    })
    await resize(420)
    const chart = host.querySelector<HTMLCanvasElement>('.bq-plan-timeline-canvas')!
    chart.focus()
    expect(document.activeElement).toBe(chart)
    await resize(300)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle)
    await act(async () => toggle.click())
    const reopened = host.querySelector<HTMLCanvasElement>('.bq-plan-timeline-canvas')!
    reopened.focus()
    await resize(260)
    expect(document.activeElement).toBe(reopened)
    // Wrapping the statistics above the chart can push it entirely out of a short output pane.
    expect(reopened.parentElement!.previousElementSibling).toBe(toggle.parentElement)
    expect(reopened.parentElement!.nextElementSibling?.className).toBe('bq-plan-timeline-stats')
    expect(reopened.parentElement!.nextElementSibling?.querySelectorAll('.bq-timeline-key')).toHaveLength(3)
    await resize(420)
    expect(toggle.parentElement!.querySelector('.bq-plan-timeline-stats')).not.toBeNull()
    expect(document.activeElement).toBe(reopened)
  })

  it.each(['light', 'dark'] as const)('shares four distinct stage colors with the legend and inspector in %s', async mode => {
    const colors = resolveBuiltin(mode).colors
    const { phaseWait, phaseRead, phaseCompute, phaseWrite } = bigQueryPlanCanvasColors(colors)
    const phases = [phaseWait, phaseRead, phaseCompute, phaseWrite]
    expect(new Set(phases).size).toBe(4)
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      jobId: samplePlan.jobId, initialPlan: samplePlan
    }), { theme: { getSnapshot: () => ({ active: { colors } }) } as never })
    const viewer = host.querySelector<HTMLElement>('.bq-plan-viewer')!
    expect(['wait', 'read', 'compute', 'write'].map(phase => viewer.style.getPropertyValue(`--bq-phase-${phase}`))).toEqual(phases)
  })

  it('builds a zero-anchored MetricRing and renders ChartView Slot Timeline with elapsed seconds (never wall-clock HH:MM:SS)', () => {
    const built = buildTimelineRing(samplePlan.timeline)
    expect(built.ring.length).toBe(4) // t=0 anchor + 3 samples
    expect(built.peakActive).toBe(24)
    expect(built.peakPending).toBe(4)
    expect(built.maxCompleted).toBe(48)
    expect(built.maxSlotMs).toBe(22_700)
    expect(built.spanMs).toBe(42_000)
    expect(built.endMs).toBe(42_000)

    expect(formatElapsed(0)).toBe('0s')
    expect(formatElapsed(42_000)).toBe('42s')
    expect(formatElapsed(65_000)).toBe('1m 05s')
    expect(chartLabel('BigQuery Slot Timeline', 'count', { elapsedMs: 42_000 }, [{ label: 'Active units', latest: 0, min: 0, max: 24 }]))
      .toContain('over 42s elapsed')

    const drawnText: string[] = []
    const root = document.createElement('div')
    const canvas = document.createElement('canvas')
    Object.defineProperties(canvas, { clientWidth: { value: 480 }, clientHeight: { value: 120 } })
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 480, height: 120, right: 480, bottom: 120, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), scale: vi.fn(), setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(),
      beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), closePath: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn((text: string) => { drawnText.push(text) }),
      measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
      font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: 'left', textBaseline: 'top', globalAlpha: 1
    }
    canvas.getContext = (() => fakeCtx) as unknown as typeof canvas.getContext
    root.appendChild(canvas)
    document.body.appendChild(root)
    cleanups.push(() => root.remove())

    let frameCb: (() => void) | undefined
    const view = new ChartView({
      canvas,
      root,
      ring: () => built.ring,
      title: 'BigQuery Slot Timeline',
      series: [{ index: 0, label: 'Active units', color: 'charts.blue', style: 'area' }],
      scale: { unit: 'count', min: 0, max: 'auto' },
      window: { spanMs: built.spanMs, end: built.endMs },
      colors: resolveBuiltin('dark').colors,
      current: false,
      elapsed: true,
      labels: 'axes',
      env: {
        requestFrame: cb => { frameCb = cb; return 1 },
        cancelFrame: () => {},
        observeVisibility: () => () => {},
        observeSize: () => () => {},
        forcedColors: () => false,
        systemColors: () => ({ text: '#fff', canvas: '#000', gray: '#888' }),
        observeForcedColors: () => () => {},
        observeDevicePixelRatio: () => () => {},
        devicePixelRatio: () => 1,
        now: () => 0,
        room: () => ({ over: 0, under: 0 }),
        setTimeout: () => 1,
        clearTimeout: () => {}
      }
    })
    cleanups.push(() => view.dispose())
    view.invalidate()
    frameCb?.()

    expect(drawnText).toContain('0s')
    expect(drawnText).toContain('42s')
    expect(drawnText.some(t => /\b\d{2}:\d{2}:\d{2}\b/.test(t))).toBe(false)
    expect(view.ariaLabel).toContain('42s elapsed')
    expect(view.ariaLabel).not.toMatch(/\b\d{2}:\d{2}:\d{2}\b/)
  })

  it('validates bigquery.jobs.plan schemas and renders SCRIPT child-job switcher', async () => {
    expect(bigQueryJobPlanParamsSchema.safeParse({ connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'job_1', location: 'US' }).success).toBe(true)
    expect(bigQueryJobPlanResultSchema.safeParse(samplePlan).success).toBe(true)

    const scriptPlan: BigQueryJobPlan = {
      jobId: 'script_root',
      project: 'varia-alpha',
      location: 'US',
      state: 'done',
      statementType: 'SCRIPT',
      numChildJobs: 2,
      stages: [],
      timeline: [],
      childJobs: [
        { jobId: 'child_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1' },
        { jobId: 'child_2', location: 'US', state: 'done', statement: 'SELECT', slotMs: 22_700, sql: 'SELECT * FROM sales.orders' }
      ]
    }
    const bigQueryJobPlan = vi.fn(async (params: { jobId: string }) => ({
      ok: true as const,
      value: params.jobId === 'child_2' ? { ...samplePlan, jobId: 'child_2' } : scriptPlan
    }))

    const { host } = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'script_root', location: 'US', api: { bigQueryJobPlan } })
    )
    await flush()
    expect(host.textContent).toContain('Multi-statement script (2 child jobs)')

    const childBtn = [...host.querySelectorAll<HTMLButtonElement>('button.bq-plan-child-btn')].find(b => b.textContent?.includes('sales.orders'))!
    await act(async () => { childBtn.focus() })
    expect(document.activeElement).toBe(childBtn)
    await act(async () => { childBtn.click() })
    await flush()

    expect(bigQueryJobPlan).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'child_2' }))
    expect(host.textContent).toContain('S00: Input')
    expect(host.textContent).toContain('FROM sales.orders')
    // SF2: Picking a script child transfers focus onto the interactive DAG target (never drops to <body>)
    const childCanvasHost = host.querySelector<HTMLElement>('.bq-plan-canvas-host')
    expect(childCanvasHost).toBeTruthy()
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(childCanvasHost)
    // Polite live region announces selected stage
    const liveRegion = host.querySelector('[data-testid="bq-plan-live-region"]')!
    expect(liveRegion.getAttribute('role')).toBe('status')
    expect(liveRegion.textContent).toContain('Selected stage S00: Input')
  })

  it('lists the stages while forced colors are on, and keeps the stage and the keyboard focus as the list and the graph take turns', async () => {
    const listeners = new Set<() => void>()
    let forced = true
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return query === '(forced-colors: active)' && forced },
      addEventListener: (_: string, listener: () => void) => { listeners.add(listener) }, removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) }
    }))
    cleanups.push(() => { vi.unstubAllGlobals() })
    const force = async (on: boolean) => { forced = on; await act(async () => { for (const listener of [...listeners]) listener() }); await flush() }
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'bq_job_1', location: 'US', api: { bigQueryJobPlan: vi.fn(async () => ({ ok: true as const, value: samplePlan })) }
    }))
    await flush()
    const graph = () => host.querySelector<HTMLElement>('.bq-plan-canvas-host')
    const cards = () => [...host.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="Query plan stages"] [role="option"]')]
    expect([graph(), cards().length]).toEqual([null, sampleStages.length])
    await act(async () => { cards()[1].focus(); cards()[1].click() })

    await force(false)
    expect(cards()).toEqual([])
    expect(document.activeElement).toBe(graph())
    await force(true)
    expect(graph()).toBeNull()
    expect(cards()[1].getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(cards()[1])

    // Focus that is elsewhere stays there.
    const elsewhere = document.body.appendChild(document.createElement('button'))
    cleanups.push(() => { elsewhere.remove() })
    elsewhere.focus()
    await force(false)
    expect(document.activeElement).toBe(elsewhere)
  })

  it('selects stages in the list with the graph\'s keys, from one tab stop, and brings the selected one into view', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(forced-colors: active)', addEventListener() {}, removeEventListener() {} }))
    cleanups.push(() => { vi.unstubAllGlobals() })
    const shown: (string | null)[] = []
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement, options) { shown.push(this.querySelector('strong')!.textContent); expect(options).toEqual({ block: 'nearest' }) })
    cleanups.push(() => { reveal.mockRestore() })
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'bq_job_1', location: 'US', api: { bigQueryJobPlan: vi.fn(async () => ({ ok: true as const, value: samplePlan })) }
    }))
    await flush()
    const cards = [...host.querySelectorAll<HTMLElement>('[role="option"]')], last = cards.length - 1
    const state = () => ({ stops: cards.flatMap((card, index) => card.tabIndex === 0 ? [index] : []), selected: cards.findIndex(card => card.getAttribute('aria-selected') === 'true'), focus: cards.indexOf(document.activeElement as HTMLElement) })
    const at = (index: number) => ({ stops: [index], selected: index, focus: index })
    expect(shown).toEqual([sampleStages[0].name])
    await act(async () => { cards[0].focus() })
    for (const [key, index] of [['ArrowRight', 1], ['ArrowDown', 2], ['ArrowLeft', 1], ['ArrowUp', 0], ['ArrowUp', last], ['ArrowRight', 0], ['End', last], ['Home', 0]] as const) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      await act(async () => { document.activeElement!.dispatchEvent(event) })
      expect([state(), event.defaultPrevented, shown.at(-1)], key).toEqual([at(index % cards.length), true, sampleStages[index % cards.length].name])
    }
    // A link of the inspector to an input stage.
    await act(async () => { cards[last].click() })
    shown.length = 0
    const input = host.querySelector<HTMLElement>('.bq-plan-input-chip')!
    await act(async () => { input.click() })
    expect(shown).toEqual([cards[state().selected].querySelector('strong')!.textContent])
    expect(state().selected).not.toBe(last)
  })

  it('caches completed BigQuery plans across unmount/remount so switching panes does not refetch', async () => {
    const bigQueryJobPlan = vi.fn(async () => ({ ok: true as const, value: samplePlan }))
    const first = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'bq_job_1', location: 'US', api: { bigQueryJobPlan } })
    )
    await flush()
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(1)
    expect(first.host.textContent).toContain('S00: Input')

    // Unmount and remount (switching away from Execution plan and back)
    cleanups.pop()!()
    const second = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'bq_job_1', location: 'US', api: { bigQueryJobPlan } })
    )
    await flush()
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(1)
    expect(second.host.textContent).toContain('S00: Input')
  })

  it('bypasses plan cache only once on Reload so subsequent SCRIPT child switches still hit cache (Low 9)', async () => {
    const scriptRootPlan: BigQueryJobPlan = {
      jobId: 'script_cache_root', project: 'varia-alpha', location: 'US', state: 'done', statementType: 'SCRIPT', numChildJobs: 2,
      stages: [], timeline: [],
      childJobs: [
        { jobId: 'child_a', location: 'US', state: 'done', statement: 'SELECT', sql: 'SELECT 1' },
        { jobId: 'child_b', location: 'US', state: 'done', statement: 'SELECT', sql: 'SELECT 2' }
      ]
    }
    const planApi = vi.fn(async (params: { jobId: string }) => ({
      ok: true as const,
      value: params.jobId === 'script_cache_root' ? scriptRootPlan : { ...samplePlan, jobId: params.jobId }
    }))
    const { host } = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'script_cache_root', location: 'US', api: { bigQueryJobPlan: planApi } })
    )
    await flush()
    // Load child_a, reload child_a once, switch to child_b, then back to child_a (should hit cache!)
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Select Script Child Statement"]')!
    await act(async () => { setInputValue(picker, 'child_a') })
    await flush()
    const reloadBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reload Query Plan"]')!
    await act(async () => { reloadBtn.click() })
    await flush()
    await act(async () => { setInputValue(picker, 'child_b') })
    await flush()
    const callsBeforeReturn = planApi.mock.calls.length
    await act(async () => { setInputValue(picker, 'child_a') })
    await flush()
    expect(planApi).toHaveBeenCalledTimes(callsBeforeReturn)
  })

  it('scopes toolbar metrics and zoom controls across 0-stage and pending script child jobs', async () => {
    let resolveChild3!: (v: unknown) => void
    const scriptRootPlan: BigQueryJobPlan = {
      jobId: 'script_root_2', project: 'varia-alpha', location: 'US', state: 'done', statementType: 'SCRIPT', numChildJobs: 3,
      stages: [], timeline: [],
      childJobs: [
        { jobId: 'child_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1' },
        { jobId: 'child_2', location: 'US', state: 'done', statement: 'SELECT', slotMs: 22_700, sql: 'SELECT * FROM sales.orders' },
        { jobId: 'child_3', location: 'US', state: 'done', statement: 'SELECT', slotMs: 9_000, sql: 'SELECT * FROM sales.customers' }
      ]
    }
    const planApi = vi.fn((params: { jobId: string }) => {
      if (params.jobId === 'child_1') {
        return Promise.resolve({
          ok: true as const,
          value: { jobId: 'child_1', project: 'varia-alpha', location: 'US', state: 'done' as const, statementType: 'DECLARE', stages: [], timeline: [] }
        })
      }
      if (params.jobId === 'child_2') {
        return Promise.resolve({ ok: true as const, value: { ...samplePlan, jobId: 'child_2' } })
      }
      if (params.jobId === 'child_3') {
        return new Promise(resolve => { resolveChild3 = resolve }) as never
      }
      return Promise.resolve({ ok: true as const, value: scriptRootPlan })
    })
    const { host: planHost } = await mount(
      createElement(BigQueryPlanViewer, { connectionId: '00000000-0000-4000-8000-000000000001', jobId: 'script_root_2', location: 'US', api: { bigQueryJobPlan: planApi } })
    )
    await flush()
    const child1Btn = [...planHost.querySelectorAll('button')].find(b => b.textContent?.includes('DECLARE x'))!
    await act(async () => { child1Btn.click() })
    await flush()
    expect(planHost.textContent).toContain('No query execution stages available')
    expect(planHost.textContent).not.toContain('Multi-statement script (3 child jobs)')
    const picker = planHost.querySelector<HTMLSelectElement>('select[aria-label="Select Script Child Statement"]')!
    expect(picker).toBeTruthy()
    const zoomInBtn = planHost.querySelector<HTMLButtonElement>('button[aria-label="Zoom In"]')!
    expect(zoomInBtn.disabled).toBe(true)

    // After clicking a 0-stage DECLARE child, focusTargetOnReadyRef must be cleared so focusing the dropdown
    // and picking a staged child keeps focus on the dropdown instead of hijacking it onto the canvas.
    await act(async () => { picker.focus() })
    expect(document.activeElement).toBe(picker)
    await act(async () => { setInputValue(picker, 'child_2') })
    await flush()
    expect(planHost.textContent).toContain('22.7 s')
    expect(document.activeElement).toBe(picker)
    await act(async () => { setInputValue(picker, 'child_3') })
    expect(planHost.textContent).not.toContain('22.7 s')
    expect(zoomInBtn.disabled).toBe(true)
    resolveChild3({ ok: false, error: 'Not found' })
    await flush()
    expect(planHost.textContent).not.toContain('22.7 s')
    expect(zoomInBtn.disabled).toBe(true)
  })

  it('opens an exact own statement plan only on click and resets a previously selected child without widening scope', async () => {
    const connectionId = crypto.randomUUID(), { project, jobId } = samplePlan
    const job = { connectionId, project, jobId, location: 'US' }
    const params = { connectionId, jobId, location: job.location, statement: 'SELECT', allUsers: false }
    expect(bigQueryJobPlanParamsSchema.safeParse(params).success).toBe(true)
    for (const patch of [{ allUsers: true }, { location: undefined }, { statement: 'SCRIPT' }]) {
      expect(bigQueryJobPlanParamsSchema.safeParse({ ...params, ...patch }).success).toBe(false)
    }
    const bigQueryJobPlan = vi.fn(async () => ({ ok: true as const, value: samplePlan }))
    const documents = planDocuments(), focus = vi.fn()
    const revealDocument = vi.fn((id: string) => expect(documents.getSnapshot().activeId).toBe(id))
    const bigQueryPlans = new BigQueryPlanService(documents, { targetIdOf: () => undefined, api: { bigQueryJobPlan }, focus, revealDocument })
    cleanups.push(() => bigQueryPlans.dispose())
    const all = bigQueryPlans.open({ ...job, allUsers: true })
    const own = bigQueryPlans.open(job)
    expect(all).not.toBe(own)
    expect(bigQueryPlans.open({ ...job, location: 'EU' })).not.toBe(own)
    expect(bigQueryPlans.open({ ...job, connectionId: crypto.randomUUID() })).not.toBe(own)
    expect(bigQueryPlans.open({ ...job, allUsers: false })).toBe(own)
    writeBigQueryPlanCache(bigQueryPlanCacheKey(connectionId, jobId, 'US'), connectionId, {
      ...samplePlan, statementType: 'SCRIPT', stages: [], childJobs: [{ jobId: 'child', location: 'US', state: 'done' }]
    })
    writeBigQueryPlanCache(bigQueryPlanCacheKey(connectionId, 'child', 'US'), connectionId, {
      ...samplePlan, jobId: 'child', stages: [{ ...sampleStages[0], name: 'Old child' }]
    })
    // Supply the regular viewer with an API so it can read its own (non-strict) script cache.
    vi.stubGlobal('varia', { bigQueryJobPlan })
    cleanups.push(() => vi.unstubAllGlobals())
    const ui = createElement(BigQueryPlanDocument, { documentId: own })
    const { host } = await mount(ui, { bigQueryPlans })
    await act(async () => { host.querySelector<HTMLButtonElement>('.bq-plan-child-btn')!.click() })
    expect(host.textContent).toContain('Old child')
    expect(bigQueryJobPlan).not.toHaveBeenCalled()
    documents.activate('query')
    await act(async () => { expect(await bigQueryPlans.openOwnPlan(job, 'SELECT', () => true)).toBe(true) })
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(1)
    expect(bigQueryJobPlan).toHaveBeenCalledWith(params)
    expect(documents.activate).toHaveBeenLastCalledWith(own)
    expect(revealDocument).toHaveBeenCalledExactlyOnceWith(own)
    expect(revealDocument).toHaveBeenCalledBefore(focus)
    expect(focus).toHaveBeenCalledWith(own, expect.any(Function))
    expect(bigQueryPlans.get(all)?.reveal).toBeUndefined()
    expect(host.querySelector('.bq-plan-child-picker')).toBeNull()
    expect(host.textContent).not.toContain('Old child')
    // A statement snapshot can only be refreshed through a new Check plan action.
    const reload = host.querySelector<HTMLButtonElement>('button[aria-label="Reload Query Plan"]')!
    expect(reload.disabled).toBe(true)
    expect(reload.title).toContain('BigQuery plan link on the original query')
    await act(async () => { reload.click() })
    expect(host.textContent).toContain('S00: Input')
    expect((await mount(ui, { bigQueryPlans })).host.textContent).toContain('S00: Input')
    // Clearing/evicting the shared LRU cache must not break an open statement plan tab; disconnecting its connection does.
    clearBigQueryPlanCacheForConnection(connectionId)
    expect((await mount(ui, { bigQueryPlans })).host.textContent).toContain('S00: Input')
    bigQueryPlans.disconnected(connectionId)
    const expired = await mount(ui, { bigQueryPlans })
    expect(expired.host.textContent).toContain('Plan no longer cached')
    expect(expired.host.textContent).toContain(reload.title)
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(1)
  })

  it('rejects absent, mismatched, child, stale and superseded plans without opening tabs or populating the cache', async () => {
    const job = { connectionId: crypto.randomUUID(), project: samplePlan.project, jobId: samplePlan.jobId, location: 'US' }
    const documents = planDocuments()
    const { openCustom } = documents
    const bigQueryJobPlan = vi.fn<VariaApi['bigQueryJobPlan']>(async () => ({ ok: true, value: samplePlan }))
    const unavailable = vi.fn()
    const service = new BigQueryPlanService(documents, { targetIdOf: () => undefined, api: { bigQueryJobPlan }, unavailable })
    expect(await service.openOwnPlan(job, 'SELECT', () => false)).toBe(false)
    expect(unavailable).not.toHaveBeenCalled()
    expect(bigQueryJobPlan).not.toHaveBeenCalled()
    bigQueryJobPlan.mockResolvedValueOnce({ ok: false, error: 'private provider error' })
    expect(await service.openOwnPlan(job, 'SELECT', () => true)).toBe(false)
    expect(unavailable).toHaveBeenCalledExactlyOnceWith()
    bigQueryJobPlan.mockRejectedValueOnce(new Error('private provider error'))
    expect(await service.openOwnPlan(job, 'SELECT', () => true)).toBe(false)
    expect(unavailable).toHaveBeenCalledTimes(2)
    const bad: Partial<BigQueryJobPlan>[] = [
      { project: 'other' }, { jobId: 'another' }, { location: 'EU' }, { location: undefined },
      { statementType: 'INSERT' }, { statementType: 'SCRIPT' }, { statementType: undefined },
      { state: 'running' }, { error: { message: 'private' } }, { stages: [] }, { cacheHit: true },
      { numChildJobs: 1 }, { childJobs: [{ jobId: 'child', state: 'done' }] }, { childJobsTruncated: true }
    ]
    for (const patch of bad) {
      bigQueryJobPlan.mockResolvedValueOnce({ ok: true, value: { ...samplePlan, ...patch } })
      expect(await service.openOwnPlan(job, 'SELECT', () => true)).toBe(false)
    }
    expect(unavailable).toHaveBeenCalledTimes(bad.length + 2)
    unavailable.mockClear()
    let valid = true
    const stale = service.openOwnPlan(job, 'SELECT', () => valid)
    valid = false
    expect(await stale).toBe(false)
    expect(openCustom).not.toHaveBeenCalled()
    expect(getBigQueryPlanCacheCount()).toBe(0)
    bigQueryJobPlan.mockClear()
    const first = service.openOwnPlan(job, 'SELECT', () => true)
    const second = service.openOwnPlan(job, 'SELECT', () => true)
    expect(bigQueryJobPlan).toHaveBeenCalledOnce()
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect(openCustom).toHaveBeenCalledTimes(1)
    const reveal = service.get('tab-1')!.reveal!
    expect(service.statementPlan(reveal)).toBe(samplePlan)
    service.disconnected(job.connectionId)
    expect(service.statementPlan(reveal)).toBeUndefined()
    const closed = service.openOwnPlan(job, 'SELECT', () => true)
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(2)
    service.dispose()
    expect(await closed).toBe(false)
    expect(unavailable).not.toHaveBeenCalled()
    expect(openCustom).toHaveBeenCalledTimes(1)
    expect(getBigQueryPlanCacheCount()).toBe(0)
  })

  it('never coalesces plan reads across different run receipts or statement types', async () => {
    const job = { connectionId: crypto.randomUUID(), project: samplePlan.project, jobId: samplePlan.jobId, location: 'US' }
    const documents = planDocuments()
    const bigQueryJobPlan = vi.fn(async () => ({ ok: true as const, value: samplePlan }))
    const service = new BigQueryPlanService(documents, { targetIdOf: () => undefined, api: { bigQueryJobPlan } })
    cleanups.push(() => service.dispose())
    const first = service.openOwnPlan({ ...job }, 'SELECT', () => true)
    const second = service.openOwnPlan(job, 'SELECT', () => true)
    const wrong = service.openOwnPlan(job, 'UPDATE', () => true)
    expect(bigQueryJobPlan).toHaveBeenCalledTimes(3)
    expect(await Promise.all([first, second, wrong])).toEqual([false, false, false])
    expect(documents.openCustom).not.toHaveBeenCalled()
  })

  it.each(['switch back', 'closed', 'disconnected'])('drops a pending own-plan click on dismissal (%s)', async change => {
    const documents = planDocuments(), focus = vi.fn()
    const job = { connectionId: crypto.randomUUID(), project: samplePlan.project, jobId: samplePlan.jobId, location: 'US' }
    const bigQueryJobPlan = vi.fn(async () => ({ ok: true as const, value: samplePlan }))
    const unavailable = vi.fn()
    const revealDocument = vi.fn()
    const service = new BigQueryPlanService(documents, { targetIdOf: () => undefined, api: { bigQueryJobPlan }, focus, unavailable, revealDocument })
    cleanups.push(() => service.dispose())
    const own = service.open(job)
    documents.activate('query')
    const pending = service.openOwnPlan(job, 'SELECT', () => true)
    if (change === 'switch back') {
      documents.activate('another query')
      documents.activate('query')
    }
    if (change === 'closed') service.closed(own)
    if (change === 'disconnected') service.disconnected(job.connectionId)
    expect(await pending).toBe(false)
    expect(unavailable).not.toHaveBeenCalled()
    expect(documents.getSnapshot().activeId).toBe('query')
    expect(documents.openCustom).toHaveBeenCalledOnce()
    expect(revealDocument).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect(getBigQueryPlanCacheCount()).toBe(0)
    expect(bigQueryJobPlan).toHaveBeenCalledOnce()
  })

  it('follows its project to a new connection, so its tab reloads there and opens again', () => {
    const documents = planDocuments(), moved: Record<string, string> = {}
    const targets: Record<string, string> = { old: 'target-1', next: 'target-1', other: 'target-2' }
    const service = new BigQueryPlanService({ ...documents, get: id => ({ id, connectionId: moved[id] ?? 'old' }) as never }, { targetIdOf: id => targets[id] })
    cleanups.push(() => service.dispose())
    const tab = service.open({ connectionId: 'old', jobId: 'job_1', location: 'US' })
    expect([service.canFollowTarget(tab, 'target-1'), service.canFollowTarget(tab, 'target-2')]).toEqual([true, false])
    const move = (connectionId: string) => { moved[tab] = connectionId; documents.activate(tab) }
    move('other')
    expect(service.get(tab)?.connectionId).toBe('old')
    move('next')
    expect(service.get(tab)?.connectionId).toBe('next')
    expect(service.open({ connectionId: 'next', jobId: 'job_1', location: 'US' })).toBe(tab)
    // Its project turned out to be one that is open already: the tab is that target's now.
    expect([service.coalesceTarget(tab, 'target-2', 'target-3'), service.coalesceTarget(tab, 'target-1', 'target-3')]).toEqual([false, true])
    expect([service.canFollowTarget(tab, 'target-1'), service.canFollowTarget(tab, 'target-3')]).toEqual([false, true])
    service.closed(tab)
    expect(service.canFollowTarget(tab, 'target-3')).toBe(false)
  })

  it('delegates BigQueryPlanService.focus to its focus handler and exposes availableViews / hasBigQueryPlan accurately', () => {
    const focusSpy = vi.fn()
    const documents = planDocuments()
    const service = new BigQueryPlanService(documents, { targetIdOf: () => undefined, focus: focusSpy })
    const docId = service.open({ connectionId: 'c1', jobId: 'job_1', location: 'US' })
    service.focus(docId)
    expect(focusSpy).toHaveBeenCalledWith(docId, expect.any(Function))
    const canFocus = focusSpy.mock.calls[0][1]
    expect(canFocus()).toBe(true)
    documents.activate('query')
    documents.activate(docId)
    expect(canFocus()).toBe(false)
    service.dispose()

    const completedBq = { status: 'completed', sets: [], planSets: [], summary: { job: { jobId: 'bq_1' } } } as never
    const runningBq = { status: 'running', sets: [], planSets: [], summary: { job: { jobId: 'bq_2' } } } as never
    const completedSqlServer = { status: 'completed', sets: [], planSets: [], summary: {} } as never
    expect(hasBigQueryPlan(completedBq)).toBe(true)
    expect(availableViews(completedBq)).toContain('plan')
    expect(hasBigQueryPlan(runningBq)).toBe(false)
    expect(availableViews(runningBq)).not.toContain('plan')
    expect(hasBigQueryPlan(completedSqlServer)).toBe(false)
    expect(availableViews(completedSqlServer)).not.toContain('plan')
  })

  it('enforces the plan cache 8 MiB byte budget, skips >1 MiB plans, and evicts on disconnect', () => {
    clearBigQueryPlanCache()
    const makeBigPlan = (jobId: string, substepChars: number): BigQueryJobPlan => ({
      jobId,
      project: 'varia-alpha',
      location: 'US',
      state: 'done',
      statementType: 'SELECT',
      stages: Array.from({ length: 10 }, (_, idx) => ({
        id: String(idx),
        name: `S${idx}: Stage`,
        status: 'COMPLETE',
        inputStages: [],
        steps: [{ kind: 'COMPUTE', substeps: ['x'.repeat(substepChars)] }]
      })),
      timeline: []
    })

    // Single plan > 1 MiB (~1.2 MiB) is skipped (not cached)
    const oversized = makeBigPlan('oversized_job', 65_000)
    writeBigQueryPlanCache(bigQueryPlanCacheKey('conn-a', oversized.jobId, 'US'), 'conn-a', oversized)
    expect(getBigQueryPlanCacheCount()).toBe(0)
    expect(getBigQueryPlanCacheBytes()).toBe(0)

    // 24 large (~600 KiB each) plans across two connections stay strictly under 8 MiB total
    for (let i = 0; i < 24; i++) {
      const conn = i % 2 === 0 ? 'conn-a' : 'conn-b'
      const plan = makeBigPlan(`job_${i}`, 30_000)
      writeBigQueryPlanCache(bigQueryPlanCacheKey(conn, plan.jobId, 'US'), conn, plan)
      expect(getBigQueryPlanCacheBytes()).toBeLessThanOrEqual(bigQueryPlanCacheLimits.maxBytes)
    }
    expect(getBigQueryPlanCacheBytes()).toBeGreaterThan(0)
    expect(getBigQueryPlanCacheBytes()).toBeLessThanOrEqual(bigQueryPlanCacheLimits.maxBytes)
    const countBeforeDisconnect = getBigQueryPlanCacheCount()
    expect(countBeforeDisconnect).toBeLessThan(24)

    // Disconnecting conn-a drops only conn-a's cached plans
    clearBigQueryPlanCacheForConnection('conn-a')
    expect(getBigQueryPlanCacheCount()).toBeLessThan(countBeforeDisconnect)
    expect(getBigQueryPlanCacheCount()).toBeGreaterThan(0)
    clearBigQueryPlanCacheForConnection('conn-b')
    expect(getBigQueryPlanCacheCount()).toBe(0)
    expect(getBigQueryPlanCacheBytes()).toBe(0)

    // Performance check: compare estimateBigQueryPlanBytes against a realistic footprint (JSON.stringify * 2)
    // on a 1,000-stage no-substep fixture with all numeric timing/metric fields populated.
    const thousandStagePlan: BigQueryJobPlan = {
      jobId: 'job_1000_stages',
      project: 'varia-alpha',
      location: 'US',
      state: 'done',
      statementType: 'SELECT',
      totalSlotMs: 420_000,
      totalBytesProcessed: 512_000_000,
      totalBytesBilled: 512_000_000,
      stages: Array.from({ length: 1000 }, (_, idx) => ({
        id: String(idx),
        name: `S${String(idx).padStart(3, '0')}: Stage`,
        status: 'COMPLETE',
        slotMs: 420,
        waitMsAvg: 12,
        waitMsMax: 48,
        waitRatioAvg: 0.05,
        waitRatioMax: 0.2,
        readMsAvg: 80,
        readMsMax: 160,
        readRatioAvg: 0.25,
        readRatioMax: 0.5,
        computeMsAvg: 150,
        computeMsMax: 300,
        computeRatioAvg: 0.5,
        computeRatioMax: 0.85,
        writeMsAvg: 30,
        writeMsMax: 60,
        writeRatioAvg: 0.1,
        writeRatioMax: 0.2,
        recordsRead: 10_000,
        recordsWritten: 5_000,
        shuffleOutputBytes: 1_048_576,
        shuffleOutputBytesSpilled: 0,
        parallelInputs: 16,
        completedParallelInputs: 16,
        inputStages: idx > 0 ? [String(idx - 1)] : [],
        steps: []
      })),
      timeline: []
    }
    const estimatedBytes = estimateBigQueryPlanBytes(thousandStagePlan)
    const jsonUtf16Bytes = JSON.stringify(thousandStagePlan).length * 2
    expect(estimatedBytes).toBeGreaterThanOrEqual(600_000)
    expect(estimatedBytes).toBeGreaterThanOrEqual(Math.floor(jsonUtf16Bytes * 0.5))
    expect(estimatedBytes).toBeLessThanOrEqual(jsonUtf16Bytes * 2)
    for (let i = 0; i < 40; i++) {
      writeBigQueryPlanCache(bigQueryPlanCacheKey('conn-perf', `perf_${i}`, 'US'), 'conn-perf', { ...thousandStagePlan, jobId: `perf_${i}` })
    }
    expect(getBigQueryPlanCacheCount()).toBeLessThanOrEqual(13)
    expect(getBigQueryPlanCacheBytes()).toBeLessThanOrEqual(bigQueryPlanCacheLimits.maxBytes)
  })

  it('transfers focus from loading viewer root to canvas host on first open and sets aria-description unconditionally (SF5, Nit)', async () => {
    let resolvePlan!: (res: { ok: true; value: BigQueryJobPlan }) => void
    const bigQueryJobPlan = vi.fn(() => new Promise<{ ok: true; value: BigQueryJobPlan }>(resolve => { resolvePlan = resolve }))
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_focus_1',
      location: 'US',
      api: { bigQueryJobPlan }
    }))
    const viewerRoot = host.querySelector<HTMLElement>('.bq-plan-viewer')!
    expect(viewerRoot.tabIndex).toBe(-1)
    await act(async () => { viewerRoot.focus() })
    expect(document.activeElement).toBe(viewerRoot)

    resolvePlan({
      ok: true,
      value: {
        jobId: 'job_focus_1',
        project: 'varia-alpha',
        location: 'US',
        state: 'done',
        statementType: 'SELECT',
        stages: sampleStages,
        timeline: []
      }
    })
    await flush()
    // Unconditional canvas assertions (mocked BigQueryPlanCanvas does not fail WebGL)
    const canvasHost = host.querySelector<HTMLElement>('.bq-plan-canvas-host')
    expect(canvasHost).toBeTruthy()
    expect(canvasHost!.getAttribute('aria-description')).toBe('Arrow keys select stages; + and - zoom; 0 resets; F fits.')
    expect(document.activeElement).toBe(canvasHost)

    // Also explicitly verify the WebGL-failure fallback focus transfer
    canvasMock.fail = true
    let resolveFallback!: (res: { ok: true; value: BigQueryJobPlan }) => void
    const fallbackApi = vi.fn(() => new Promise<{ ok: true; value: BigQueryJobPlan }>(resolve => { resolveFallback = resolve }))
    const fallbackMount = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_focus_fallback',
      location: 'US',
      api: { bigQueryJobPlan: fallbackApi }
    }))
    const fbRoot = fallbackMount.host.querySelector<HTMLElement>('.bq-plan-viewer')!
    await act(async () => { fbRoot.focus() })
    resolveFallback({
      ok: true,
      value: {
        jobId: 'job_focus_fallback',
        project: 'varia-alpha',
        location: 'US',
        state: 'done',
        statementType: 'SELECT',
        stages: sampleStages,
        timeline: []
      }
    })
    await flush()
    const fallbackCard = fallbackMount.host.querySelector<HTMLElement>('.bq-plan-fallback-card')
    expect(fallbackMount.host.querySelector('.bq-plan-canvas-host')).toBeNull()
    expect(fallbackCard).toBeTruthy()
    expect(document.activeElement).toBe(fallbackCard)
  })

  it('hands focus from canvas host to fallback card on async WebGL failure and never lands on BODY (Nit)', async () => {
    canvasMock.failAsync = true
    let resolveAsyncFb!: (res: { ok: true; value: BigQueryJobPlan }) => void
    const asyncFbApi = vi.fn(() => new Promise<{ ok: true; value: BigQueryJobPlan }>(resolve => { resolveAsyncFb = resolve }))
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_focus_async_fb',
      location: 'US',
      api: { bigQueryJobPlan: asyncFbApi }
    }))
    const viewerRoot = host.querySelector<HTMLElement>('.bq-plan-viewer')!
    await act(async () => { viewerRoot.focus() })
    expect(document.activeElement).toBe(viewerRoot)

    resolveAsyncFb({
      ok: true,
      value: {
        jobId: 'job_focus_async_fb',
        project: 'varia-alpha',
        location: 'US',
        state: 'done',
        statementType: 'SELECT',
        stages: sampleStages,
        timeline: []
      }
    })
    await flush()

    expect(canvasMock.activeClassAtAsyncFail).toBe('bq-plan-canvas-host')
    expect(canvasMock.activeClassAfterAsyncFail).toBe('bq-plan-viewer')
    expect(canvasMock.activeClassAfterAsyncFail).not.toBe('BODY')
    const fallbackCard = host.querySelector<HTMLElement>('.bq-plan-fallback-card')
    expect(host.querySelector('.bq-plan-canvas-host')).toBeNull()
    expect(fallbackCard).toBeTruthy()
    expect(document.activeElement).toBe(fallbackCard)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('preserves focus onto canvas host after a successful Retry and does not steal focus if user moves away mid-load (SF1, SF2)', async () => {
    let resolveRetry!: (res: { ok: true; value: BigQueryJobPlan }) => void
    let callCount = 0
    const retryApi = vi.fn(() => {
      callCount++
      if (callCount === 1) return Promise.resolve({ ok: false as const, error: 'Temporary BigQuery error' })
      return new Promise<{ ok: true; value: BigQueryJobPlan }>(resolve => { resolveRetry = resolve })
    })
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_retry_focus',
      location: 'US',
      api: { bigQueryJobPlan: retryApi }
    }))
    await flush()
    const viewerRoot = host.querySelector<HTMLElement>('.bq-plan-viewer')!
    const retryBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Retry')!
    expect(retryBtn).toBeTruthy()
    await act(async () => { retryBtn.focus() })
    expect(document.activeElement).toBe(retryBtn)

    await act(async () => { retryBtn.click() })
    expect(document.activeElement).toBe(viewerRoot)
    expect(document.activeElement).not.toBe(document.body)

    resolveRetry({
      ok: true,
      value: {
        jobId: 'job_retry_focus',
        project: 'varia-alpha',
        location: 'US',
        state: 'done',
        statementType: 'SELECT',
        stages: sampleStages,
        timeline: []
      }
    })
    await flush()
    const canvasHost = host.querySelector<HTMLElement>('.bq-plan-canvas-host')
    expect(canvasHost).toBeTruthy()
    expect(document.activeElement).toBe(canvasHost)
    expect(document.activeElement).not.toBe(document.body)

    // SF2: Picking a child statement and then focusing an outside textarea mid-load must NOT steal focus when the child resolves.
    let resolveChild!: (res: { ok: true; value: BigQueryJobPlan }) => void
    const scriptPlan: BigQueryJobPlan = {
      jobId: 'script_no_steal',
      project: 'varia-alpha',
      location: 'US',
      state: 'done',
      statementType: 'SCRIPT',
      numChildJobs: 2,
      stages: [],
      timeline: [],
      childJobs: [
        { jobId: 'child_ns_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64' },
        { jobId: 'child_ns_2', location: 'US', state: 'done', statement: 'SELECT', sql: 'SELECT * FROM sales.orders' }
      ]
    }
    const childApi = vi.fn((params: { jobId: string }) => {
      if (params.jobId === 'child_ns_2') {
        return new Promise<{ ok: true; value: BigQueryJobPlan }>(resolve => { resolveChild = resolve })
      }
      return Promise.resolve({ ok: true as const, value: scriptPlan })
    })
    const scriptMount = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'script_no_steal',
      location: 'US',
      api: { bigQueryJobPlan: childApi }
    }))
    await flush()
    const childBtn = [...scriptMount.host.querySelectorAll<HTMLButtonElement>('button.bq-plan-child-btn')].find(b => b.textContent?.includes('sales.orders'))!
    const outsideTextarea = document.createElement('textarea')
    document.body.appendChild(outsideTextarea)
    cleanups.push(() => outsideTextarea.remove())

    await act(async () => { childBtn.focus() })
    await act(async () => { childBtn.click() })
    const scriptRoot = scriptMount.host.querySelector<HTMLElement>('.bq-plan-viewer')!
    expect(document.activeElement).toBe(scriptRoot)

    await act(async () => { outsideTextarea.focus() })
    expect(document.activeElement).toBe(outsideTextarea)

    resolveChild({ ok: true, value: { ...samplePlan, jobId: 'child_ns_2' } })
    await flush()
    expect(scriptMount.host.textContent).toContain('S00: Input')
    expect(scriptMount.host.querySelector('.bq-plan-canvas-host')).toBeTruthy()
    expect(document.activeElement).toBe(outsideTextarea)
  })

  it('mounts BigQueryPlanViewer inside OutputPane Execution plan branch when plans.length === 0 (SF6)', async () => {
    const bigQueryJobPlan = vi.fn(async () => ({
      ok: true as const,
      value: {
        jobId: 'job_output_pane_1',
        project: 'varia-alpha',
        location: 'US',
        state: 'done',
        statementType: 'SELECT',
        stages: sampleStages,
        timeline: []
      }
    }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: unknown }).varia = { bigQueryJobPlan }
    try {
      const store = <T>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value })
      const tabState = {
        queryId: 'q_bq_1',
        status: 'completed',
        sets: [],
        groups: [],
        planSets: [],
        messages: [],
        jobs: [],
        summary: { job: { jobId: 'job_output_pane_1', location: 'US', statementType: 'SELECT' } }
      }
      const outputState = { shown: true, available: ['messages', 'plan'], visible: true, position: 'below', view: 'plan' }
      const { host } = await mount(
        createElement(OutputPane, { tabId: 't_bq', name: 'Query1.sql', axis: 'below', cross: false, activate: () => {} }),
        {
          settings: Object.assign(store({ values: { 'queryResults.grid.layout': 'tabs' } }), { choose: vi.fn(async () => {}) }) as never,
          panes: {} as never,
          queries: Object.assign(store({}), { statistics: store({}) }) as never,
          output: Object.assign(store(0), { get: () => outputState, register: () => () => {} }) as never,
          connections: Object.assign(store([]), { isLive: () => true }) as never,
          resultVisibility: { outputChanged: vi.fn() } as never,
          results: Object.assign(store({ t_bq: tabState }), {
            operations: store({}),
            panelRequests: new Emitter(),
            viewState: () => ({})
          }) as never,
          queryPlans: store({}) as never,
          retainedPlans: store({ entries: [] }) as never,
          pivot: store({ tabs: {} }) as never,
          compare: Object.assign(store({ pickers: {}, actionable: {} }), { actionableReason: () => undefined }) as never,
          menus: { openContext: vi.fn(), menuFor: store(null) } as never,
          menuTargets: { register: () => () => {} } as never,
          commands: { execute: vi.fn(async () => true), canExecute: () => true, subscribe: () => () => {} } as never,
          documents: Object.assign(store({ documents: [{ id: 't_bq', connectionId: '00000000-0000-4000-8000-000000000001' }] }), {
            get: () => ({ id: 't_bq', connectionId: '00000000-0000-4000-8000-000000000001' }),
            focusActive: vi.fn()
          }) as never
        }
      )
      await flush()
      expect(host.querySelector('[aria-label="BigQuery query plan toolbar"]')).toBeTruthy()
      expect(bigQueryJobPlan).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job_output_pane_1', location: 'US' }))
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }
  })
})

describe('QOL-24 Save Results to BigQuery Table dialog, service & command guards', () => {
  it('validates copyToTable params (including generation >= 1) and WRITE_EMPTY label', () => {
    expect(writeDispositionLabels.WRITE_EMPTY.label).toBe('Write only if the table is empty or missing')
    expect(bigQueryCopyToTableParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_1',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'orders_copy' },
      writeDisposition: 'WRITE_TRUNCATE',
      readOnly: false
    }).success).toBe(true)
    expect(bigQueryCopyToTableParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1,
      generation: 0,
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'orders_copy' },
      writeDisposition: 'WRITE_EMPTY'
    }).success).toBe(false)
    expect(bigQueryCopyToTableParamsSchema.safeParse({
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1,
      generation: 1,
      jobId: 'job_1',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'orders_copy' },
      writeDisposition: 'WRITE_EMPTY'
    }).success).toBe(false)
    expect(isProductionEnvironment('Production')).toBe(true)
    expect(isProductionEnvironment('Staging')).toBe(false)
    expect(isProductionEnvironment('prod-custom')).toBe(false)
  })

  it('binds non-Production overwrite confirmation strictly to the destination (changing table resets checkbox & disables OK)', async () => {
    await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Q1 — Result 1',
        environment: 'Development',
        jobId: 'job_1',
        location: 'US'
      },
      onClose: vi.fn(),
      api: { bigQueryCopyToTable: vi.fn() }
    }))
    await flush()
    const dialog = document.body.querySelector('.bq-save-table-dialog')!
    const tblInput = dialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    const modeSelect = dialog.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      setInputValue(tblInput, 'orders_a')
      setInputValue(modeSelect, 'WRITE_TRUNCATE')
    })
    const overwriteBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Overwrite Table') as HTMLButtonElement
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(overwriteBtn.disabled).toBe(true)
    await act(async () => { checkbox.click() })
    expect(overwriteBtn.disabled).toBe(false)

    // Changing table after ticking checkbox immediately clears confirmation & disables OK
    await act(async () => { setInputValue(tblInput, 'orders_b') })
    expect(checkbox.checked).toBe(false)
    expect(overwriteBtn.disabled).toBe(true)
  })

  it('requires qualified project.dataset.table on Production and resets confirmation when dataset or project changes', async () => {
    const bigQueryCopyToTable = vi.fn(async () => ({
      ok: true as const,
      value: {
        jobId: 'copy_99',
        location: 'US',
        destination: { project: 'varia-alpha', dataset: 'analytics', table: 'prod_orders' },
        writeDisposition: 'WRITE_TRUNCATE' as const,
        rowsCopied: 1200,
        bytesCopied: 65536,
        elapsedMs: 420
      }
    }))
    const onClose = vi.fn()
    await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Query1.sql — Result 1',
        environment: 'Production',
        jobId: 'job_1',
        location: 'US'
      },
      onClose,
      api: { bigQueryCopyToTable }
    }))
    await flush()

    const dialog = document.body.querySelector('.bq-save-table-dialog')!
    const projInput = dialog.querySelector<HTMLInputElement>('input[maxlength="128"]')!
    const dsInput = dialog.querySelector<HTMLInputElement>('input[placeholder="analytics"]')!
    const tableInput = dialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    const select = dialog.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      setInputValue(tableInput, 'prod_orders')
      setInputValue(select, 'WRITE_TRUNCATE')
    })

    const submitBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Overwrite Table') as HTMLButtonElement
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { checkbox.click() })
    expect(submitBtn.disabled).toBe(true)

    const typedDestination = () => dialog.querySelector<HTMLInputElement>('.bq-truncate-prod-confirm input')!
    const prodInput = typedDestination()
    // Its label names the destination; shown in the empty field too, it would look typed already.
    expect([prodInput.labels?.[0]?.textContent, prodInput.placeholder]).toEqual(['Type the qualified destination varia-alpha.analytics.prod_orders to confirm:', ''])
    // Bare table name is NOT enough on Production
    await act(async () => { setInputValue(prodInput, 'prod_orders') })
    expect(submitBtn.disabled).toBe(true)

    // Qualified destination unlocks Overwrite Table
    await act(async () => { setInputValue(prodInput, 'varia-alpha.analytics.prod_orders') })
    expect(submitBtn.disabled).toBe(false)

    // Changing dataset after typing immediately clears confirmation & disables OK
    await act(async () => { setInputValue(dsInput, 'other_ds') })
    expect(submitBtn.disabled).toBe(true)
    expect(checkbox.checked).toBe(false)

    // Restore dataset, confirm again, then change project -> clears & disables OK
    await act(async () => { setInputValue(dsInput, 'analytics') })
    await act(async () => { checkbox.click() })
    const prodInputAgain = typedDestination()
    await act(async () => { setInputValue(prodInputAgain, 'varia-alpha.analytics.prod_orders') })
    expect(submitBtn.disabled).toBe(false)
    await act(async () => { setInputValue(projInput, 'other-proj') })
    expect(submitBtn.disabled).toBe(true)

    // Restore project, re-confirm qualified destination, and submit
    await act(async () => { setInputValue(projInput, 'varia-alpha') })
    await act(async () => { checkbox.click() })
    const prodInputFinal = typedDestination()
    await act(async () => { setInputValue(prodInputFinal, 'varia-alpha.analytics.prod_orders') })
    expect(submitBtn.disabled).toBe(false)

    await act(async () => { submitBtn.click() })
    await flush()
    expect(bigQueryCopyToTable).toHaveBeenCalledWith({
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'job_1',
      location: 'US',
      destination: { project: 'varia-alpha', dataset: 'analytics', table: 'prod_orders' },
      writeDisposition: 'WRITE_TRUNCATE'
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('reports final copy outcome (including confirmed WRITE_TRUNCATE overwrite) via NotificationService even when closed mid-copy', async () => {
    let resolveCopy!: (v: unknown) => void
    const pendingCopy = new Promise(resolve => { resolveCopy = resolve })
    const bigQueryCopyToTable = vi.fn(() => pendingCopy as never)
    const notify = vi.fn()
    const service = new SaveToTableService({ api: { bigQueryCopyToTable }, notifications: { notify } })
    const onClose = vi.fn()
    const request = {
      connectionId: '00000000-0000-4000-8000-000000000001',
      defaultProject: 'varia-alpha',
      defaultDataset: 'analytics',
      sourceLabel: 'Q1 — Result 1',
      fullTableNote: 'grid shows 50 of 500 total rows',
      jobId: 'job_1',
      location: 'US'
    }
    service.open(request)
    await mount(createElement(SaveToTableDialogContent, {
      request,
      service,
      onClose: () => { onClose(); service.close() },
      api: {
        bigQueryCopyToTable,
        databases: async () => ({ ok: true as const, value: [{ name: 'analytics', isSystem: false, isSnapshot: false }] })
      }
    }), { notifications: { notify } as never })
    await flush()

    const saveDialog = document.body.querySelector('.bq-save-table-dialog')!
    expect(saveDialog.textContent).toContain('copies the whole result')
    expect(saveDialog.textContent).toContain('grid shows 50 of 500 total rows')
    // The footer says what it costs in words that fit, with its tooltip in case they do not.
    const footer = saveDialog.querySelector('.sub-dialog-status')!
    expect([footer.textContent, footer.getAttribute('title')]).toEqual(Array(2).fill('Free: BigQuery copies the result, no query runs.'))
    expect(saveDialog.textContent).not.toMatch(/WRITE_|requery|destination table/)

    const projInput = saveDialog.querySelector<HTMLInputElement>('input[maxlength="128"]')!
    const dsInput = saveDialog.querySelector<HTMLInputElement>('input[placeholder="analytics"]')!
    const tblInput = saveDialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    const modeSelect = saveDialog.querySelector<HTMLSelectElement>('select')!
    expect(dsInput.getAttribute('list')).toBeTruthy()
    await act(async () => { setInputValue(projInput, 'other-project') })
    expect(dsInput.getAttribute('list')).toBeNull()
    await act(async () => { setInputValue(projInput, 'varia-alpha') })
    expect(dsInput.getAttribute('list')).toBeTruthy()

    await act(async () => {
      setInputValue(tblInput, 't_out')
      setInputValue(modeSelect, 'WRITE_TRUNCATE')
    })
    const overwriteBtn = [...saveDialog.querySelectorAll('button')].find(b => b.textContent === 'Overwrite Table') as HTMLButtonElement
    expect(overwriteBtn.className).toContain('danger')
    const confirmBox = saveDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { confirmBox.click() })
    // Enter on input must NOT submit WRITE_TRUNCATE
    await act(async () => { tblInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(bigQueryCopyToTable).not.toHaveBeenCalled()

    await act(async () => { overwriteBtn.click() })
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(1)
    expect(projInput.disabled).toBe(true)
    expect(dsInput.disabled).toBe(true)
    expect(tblInput.disabled).toBe(true)
    expect(modeSelect.disabled).toBe(true)

    // User presses Cancel / Escape mid-copy -> dialog unmounts while copy is still in flight
    const cancelBtn = [...saveDialog.querySelectorAll('button')].find(b => b.textContent === 'Cancel') as HTMLButtonElement
    await act(async () => { cancelBtn.click() })
    cleanups.pop()!()
    expect(onClose).toHaveBeenCalledTimes(1)

    // Copy finishes after dialog closed -> NotificationService MUST STILL fire!
    resolveCopy({
      ok: true,
      value: {
        jobId: 'c1',
        destination: { project: 'varia-alpha', dataset: 'analytics', table: 't_out' },
        writeDisposition: 'WRITE_TRUNCATE',
        rowsCopied: 500,
        elapsedMs: 10
      }
    })
    await flush()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('Overwrote BigQuery table varia-alpha.analytics.t_out')
    }))
  })

  it('keeps focus on Write mode select when toggling WRITE_TRUNCATE', async () => {
    await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Q1 — Result 1',
        jobId: 'job_1',
        location: 'US'
      },
      onClose: vi.fn(),
      api: { bigQueryCopyToTable: vi.fn() }
    }))
    await flush()
    const focusDialog = document.body.querySelector('.bq-save-table-dialog')!
    const writeModeSelect = focusDialog.querySelector<HTMLSelectElement>('select')!
    await act(async () => { writeModeSelect.focus() })
    expect(document.activeElement).toBe(writeModeSelect)
    await act(async () => { setInputValue(writeModeSelect, 'WRITE_TRUNCATE') })
    expect(document.activeElement).toBe(writeModeSelect)
    await act(async () => { setInputValue(writeModeSelect, 'WRITE_EMPTY') })
    expect(document.activeElement).toBe(writeModeSelect)
  })

  it('prevents duplicate copy jobs on rapid double-click before React re-renders (Medium 6)', async () => {
    let resolveCopy!: (v: unknown) => void
    const bigQueryCopyToTable = vi.fn(() => new Promise(resolve => { resolveCopy = resolve }) as never)
    await mount(createElement(SaveToTableDialogContent, {
      request: {
        connectionId: '00000000-0000-4000-8000-000000000001',
        defaultProject: 'varia-alpha',
        defaultDataset: 'analytics',
        sourceLabel: 'Q1 — Result 1',
        jobId: 'job_1',
        location: 'US'
      },
      onClose: vi.fn(),
      api: { bigQueryCopyToTable }
    }))
    await flush()
    const dialog = document.body.querySelector('.bq-save-table-dialog')!
    const tblInput = dialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    await act(async () => { setInputValue(tblInput, 'once_only') })
    const saveBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Save to Table') as HTMLButtonElement
    // Fire two synchronous clicks before state updates flush
    await act(async () => {
      saveBtn.click()
      saveBtn.click()
    })
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(1)
    resolveCopy({ ok: false, error: 'Retryable error' })
    await flush()
    // After error settlement, submittingRef resets so retry works
    await act(async () => { saveBtn.click() })
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(2)
  })

  it('refuses a second submit to the same destination across reopened SaveToTableDialog instances while a copy is in flight (SF1)', async () => {
    let resolveCopy!: (v: unknown) => void
    const bigQueryCopyToTable = vi.fn(() => new Promise(resolve => { resolveCopy = resolve }) as never)
    const notify = vi.fn()
    const service = new SaveToTableService({ api: { bigQueryCopyToTable }, notifications: { notify } })
    const request = {
      connectionId: '00000000-0000-4000-8000-000000000001',
      defaultProject: 'varia-alpha',
      defaultDataset: 'analytics',
      sourceLabel: 'Q1 — Result 1',
      resultId: 12,
      generation: 1
    }

    // First dialog instance: WRITE_APPEND, submit, then close mid-copy (Escape)
    service.open(request)
    await mount(createElement(SaveToTableDialogContent, {
      request,
      service,
      onClose: () => service.close(),
      api: { bigQueryCopyToTable }
    }), { notifications: { notify } as never })
    await flush()
    const firstDialog = document.body.querySelector('.bq-save-table-dialog')!
    await act(async () => {
      setInputValue(firstDialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!, 'dup_guard')
      setInputValue(firstDialog.querySelector<HTMLSelectElement>('select')!, 'WRITE_APPEND')
    })
    const saveBtn1 = [...firstDialog.querySelectorAll('button')].find(b => b.textContent === 'Save to Table') as HTMLButtonElement
    await act(async () => { saveBtn1.click() })
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(1)
    cleanups.pop()!()
    service.close()

    // Second dialog instance on the same result & destination while the first copy is still in flight
    service.open(request)
    await mount(createElement(SaveToTableDialogContent, {
      request,
      service,
      onClose: () => service.close(),
      api: { bigQueryCopyToTable }
    }), { notifications: { notify } as never })
    await flush()
    const secondDialog = document.body.querySelector('.bq-save-table-dialog')!
    await act(async () => {
      setInputValue(secondDialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!, 'dup_guard')
      setInputValue(secondDialog.querySelector<HTMLSelectElement>('select')!, 'WRITE_APPEND')
    })
    const saveBtn2 = [...secondDialog.querySelectorAll('button')].find(b => b.textContent === 'Save to Table') as HTMLButtonElement
    await act(async () => { saveBtn2.click() })
    await flush()
    expect(bigQueryCopyToTable).toHaveBeenCalledTimes(1)
    expect(secondDialog.textContent).toContain('A copy to varia-alpha.analytics.dup_guard is still running; its outcome will appear in notifications.')

    // Once first copy finishes, notification fires and a subsequent submit is allowed again
    resolveCopy({
      ok: true,
      value: {
        jobId: 'copy_append_1',
        destination: { project: 'varia-alpha', dataset: 'analytics', table: 'dup_guard' },
        writeDisposition: 'WRITE_APPEND',
        rowsCopied: 10,
        elapsedMs: 5
      }
    })
    await flush()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info', message: expect.stringContaining('dup_guard') }))
  })

  it('enforces readOnlyLock (not conn.readOnly), resolves multi-target base connections, and saves multi-target SCRIPT child results (High 1, High 2)', async () => {
    const makeSaveCmd = (opts: {
      readOnlyLock?: boolean
      connReadOnly?: boolean
      multiMode?: boolean
      status?: string
      kind?: string
      sample?: boolean
      state?: string
      bare?: boolean
      emptySets?: boolean
      residence?: 'remote' | 'memory'
      drawnResidence?: 'remote' | 'memory'
      statementType?: string
      childTables?: readonly { resultIndex: number; jobId: string; location?: string; destination: { project: string; dataset: string; table: string; temporary: boolean } }[]
      resultConnectionId?: string
      entryNumber?: number
      descriptorIndex?: number
      targetKey?: string
    }) => {
      const cmds = new CommandService()
      const openSpy = vi.fn()
      const connLookupSpy = vi.fn((_tab: string, id: number) => id === 10 ? opts.resultConnectionId : undefined)
      const baseHandle = {
        key: { resultId: 10, generation: 3 },
        getSnapshot: () => ({ state: opts.state ?? 'complete', residence: opts.residence ?? 'memory', rowsAvailable: 50, rowsTotal: 500 })
      }
      const derivedHandle = opts.drawnResidence
        ? { key: { resultId: 42, generation: 3 }, getSnapshot: () => ({ state: 'complete', residence: opts.drawnResidence, rowsAvailable: 20, rowsTotal: 20 }) }
        : undefined
      const entry = {
        key: 'e1', ordinal: 1, number: opts.entryNumber ?? 1,
        sample: opts.sample ?? false,
        descriptor: {
          resultId: 10, generation: 3, index: opts.descriptorIndex ?? 0, kind: opts.kind ?? 'rows', columns: [],
          ...opts.targetKey ? { targetKey: opts.targetKey } : {}
        },
        handle: baseHandle
      }
      const doc = { id: 't1', kind: 'sql', name: 'Q1.sql', connectionId: 'c1', database: 'sales', readOnlyLock: opts.readOnlyLock ?? false, multiMode: opts.multiMode ?? false }
      const jobObj = { jobId: 'j1', location: 'US', statementType: opts.statementType ?? 'SELECT', ...opts.childTables ? { childTables: opts.childTables } : {} }
      const tab = {
        queryId: 'q1',
        bare: opts.bare ?? false,
        status: 'completed',
        ...opts.status ? { status: opts.status } : {},
        sets: opts.emptySets ? [] : [entry],
        summary: opts.targetKey ? undefined : { job: jobObj },
        multiSummary: opts.targetKey ? { targets: [{ targetKey: opts.targetKey, job: jobObj }] } : undefined
      }
      outputContribution({
        commands: cmds,
        documents: { get: (id: string) => id === 't1' ? doc : undefined, getSnapshot: () => ({ activeId: 't1' }) } as never,
        connections: {
          isLiveBigQuery: (id: string) => id === 'c1' || id === 'c2',
          get: (id: string) => id === 'c2'
            ? { id: 'c2', server: 'proj-target-2', environment: 'Staging', options: { provider: 'bigquery', project: 'proj-target-2', readOnly: false } }
            : { id: 'c1', server: 'proj', options: { provider: 'bigquery', project: 'proj', readOnly: opts.connReadOnly ?? false } }
        } as never,
        results: {
          getSnapshot: () => ({ t1: tab }),
          focusedEntry: () => opts.emptySets ? undefined : entry,
          drawnViewOf: () => derivedHandle,
          connectionForResult: connLookupSpy,
          panelRequests: { subscribe: () => () => {} },
          context: { getSnapshot: () => ({}) }
        } as never,
        output: {} as never, queries: {} as never, settings: { get: () => ({}) } as never,
        resultsSearch: {} as never, menuTargets: {} as never,
        bigQuerySaveTable: { open: openSpy } as never
      } as never, { writeClipboardText: vi.fn() } as never)
      return { cmds, openSpy, connLookupSpy }
    }

    const runArgs = { state: { activeWorkspace: 'sql' as const, documentProvider: 'bigquery' as const, backendReady: true, hasResults: true } }

    // Locked tab blocked; unlocked tab on default-Read-Only connection ALLOWED (Should Fix 5)
    expect(makeSaveCmd({ readOnlyLock: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ readOnlyLock: false, connReadOnly: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(true)

    // Invalid states blocked
    expect(makeSaveCmd({ status: 'error' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ kind: 'diff' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ kind: 'pivot' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ kind: 'combined' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ sample: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ state: 'released' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ state: 'lost' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ emptySets: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ bare: true }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    expect(makeSaveCmd({ residence: 'memory', drawnResidence: 'memory' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    // Derived remote view copies resultId 42 while looking up connection via BASE entry.descriptor.resultId (10) (High 2)
    const derivedRemote = makeSaveCmd({ residence: 'remote', drawnResidence: 'remote', multiMode: true, resultConnectionId: 'c2' })
    await derivedRemote.cmds.execute('bigquery.saveResultsToTable', runArgs, 'toolbar')
    expect(derivedRemote.connLookupSpy).toHaveBeenCalledWith('t1', 10)
    expect(derivedRemote.openSpy).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'c2', defaultProject: 'proj-target-2', resultId: 42, generation: 3 }))

    // Multi-mode tab with unresolved connectionForResult MUST NOT fall back to doc.connectionId (High 2)
    expect(makeSaveCmd({ residence: 'remote', multiMode: true, resultConnectionId: undefined }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)

    // Multi-target tab uses results.connectionForResult (c2, proj-target-2) instead of tab's default c1
    const multiTarget = makeSaveCmd({ residence: 'remote', resultConnectionId: 'c2' })
    await multiTarget.cmds.execute('bigquery.saveResultsToTable', runArgs, 'toolbar')
    expect(multiTarget.openSpy).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'c2',
      defaultProject: 'proj-target-2',
      fullTableNote: 'grid shows 50 of 500 total rows'
    }))

    // In-memory multi-target SCRIPT resolves childTables by entry.descriptor.index + 1 (not tab-wide entry.number!) (High 1)
    expect(makeSaveCmd({ residence: 'memory', statementType: 'SCRIPT' }).cmds.canRun('bigquery.saveResultsToTable')).toBe(false)
    const scriptChild = makeSaveCmd({
      residence: 'memory',
      multiMode: true,
      resultConnectionId: 'c2',
      targetKey: 'target_2',
      statementType: 'SCRIPT',
      entryNumber: 4, // Tab-wide number 4 (e.g. second target's first result)
      descriptorIndex: 0, // Target-local 0-based index -> resultIndex 1
      childTables: [
        { resultIndex: 1, jobId: 'script_target2_child_1', location: 'EU', destination: { project: 'proj-target-2', dataset: '_anon', table: 't1', temporary: true } }
      ]
    })
    expect(scriptChild.cmds.canRun('bigquery.saveResultsToTable')).toBe(true)
    await scriptChild.cmds.execute('bigquery.saveResultsToTable', runArgs, 'toolbar')
    expect(scriptChild.openSpy).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'c2',
      jobId: 'script_target2_child_1',
      location: 'EU'
    }))
  })
})

describe('QOL-24 Time Travel helper SQL generation, case sensitivity & live clock refresh', () => {
  it('validates timestamps strictly, preserves dataset/table case-sensitivity on clone, and adds LIMIT cost comment', () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    expect(validateTimeTravelTimestamp(now - 60 * 60 * 1000, now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp('2026-12-14 11:00:00 UTC', now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp('2026-12-14T13:00:00+02:00', now, 168).valid).toBe(true)
    expect(validateTimeTravelTimestamp(now + 60_000, now, 168)).toMatchObject({ valid: false, error: expect.stringContaining('future') })
    expect(validateTimeTravelTimestamp(now - 169 * 60 * 60 * 1000, now, 168)).toMatchObject({ valid: false, error: expect.stringContaining('7-day') })
    expect(validateTimeTravelTimestamp('Dec 14 2026 11:00', now, 168).valid).toBe(false)
    expect(validateTimeTravelTimestamp('2026-02-31 11:00:00', now, 168).valid).toBe(false)
    expect(validateTimeTravelTimestamp("2026-12-14 11:00:00'\n--", now, 168).valid).toBe(false)

    // Nit 1: dataset & table preserve BigQuery case-sensitivity so orders -> Orders or sales -> Sales is allowed
    expect(validateCloneDestination(
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' },
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    )).toContain('different')
    expect(validateCloneDestination(
      { project: 'varia-alpha', dataset: 'sales', table: 'Orders' },
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    )).toBeUndefined()
    expect(validateCloneDestination(
      { project: 'varia-alpha', dataset: 'Sales', table: 'orders' },
      { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    )).toBeUndefined()

    const src = { project: 'my-proj', dataset: 'sales_us', table: 'odd`table\\name' }
    const dst = { project: 'my-proj', dataset: 'sales_us', table: 'restored`tbl' }
    const ts = '2026-12-14T11:00:00.000Z'

    const selectSql = buildTimeTravelQuerySql(src, ts)
    expect(selectSql).toContain('LIMIT does not reduce bytes billed')
    expect(selectSql).toContain('FROM `my-proj`.`sales_us`.`odd\\`table\\\\name`')
    expect(selectSql).toContain("FOR SYSTEM_TIME AS OF TIMESTAMP '2026-12-14T11:00:00.000Z'")

    const cloneSql = buildTimeTravelCloneSql(src, dst, ts)
    expect(cloneSql).toContain('CREATE TABLE `my-proj`.`sales_us`.`restored\\`tbl`')
    expect(cloneSql).toContain('CLONE `my-proj`.`sales_us`.`odd\\`table\\\\name`')
    expect(() => buildTimeTravelQuerySql(src, "2026-12-14T11:00:00.000Z'; DROP TABLE x;--")).toThrow(RangeError)
    expect(() => buildTimeTravelCloneSql(src, dst, '2026-12-14T11:00:00.000Z\n--')).toThrow(RangeError)
  })

  it('freezes clicked preset timestamp so opened SQL matches preview verbatim, while re-validating against live clock on Open (Nit 3)', async () => {
    vi.useFakeTimers()
    const openedAt = Date.UTC(2026, 11, 14, 12, 0, 0)
    vi.setSystemTime(openedAt)

    const onOpenSql = vi.fn()
    const onClose = vi.fn()
    await mount(
      createElement(TimeTravelDialogContent, {
        request: { connectionId: '00000000-0000-4000-8000-000000000001', project: 'varia-alpha', dataset: 'sales', table: 'orders', initialMode: 'query', maxTimeTravelHours: 168 },
        onOpenSql,
        onClose
      })
    )
    const dialog = document.body.querySelector('.bq-time-travel-dialog')!
    const preset15 = [...dialog.querySelectorAll('button')].find(b => b.textContent === '15 min ago')!
    await act(async () => { preset15.click() })
    const previewText = dialog.querySelector('.bq-tt-preview')!.textContent!
    expect(previewText).toContain("FOR SYSTEM_TIME AS OF TIMESTAMP '2026-12-14T11:45:00.000Z'")

    // Advance the clock by 20 minutes: within the 7-day window, Open MUST open the exact previewed SQL (11:45:00Z)!
    vi.setSystemTime(openedAt + 20 * 60 * 1000)
    const okBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Open SQL in New Tab')!
    await act(async () => { okBtn.click() })
    expect(onOpenSql).toHaveBeenCalledTimes(1)
    expect(onOpenSql.mock.calls[0][0]).toBe(previewText)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Advance past the 7-day time-travel window (169 hours): re-validating against live clock on Open rejects stale timestamp!
    onOpenSql.mockClear()
    onClose.mockClear()
    vi.setSystemTime(openedAt + 169 * 60 * 60 * 1000)
    await act(async () => { okBtn.click() })
    expect(onOpenSql).not.toHaveBeenCalled()
    expect(dialog.textContent).toContain('7-day')
  })

  it('keeps the timestamp field and the preview in place while the time is typed', async () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    await mount(createElement(TimeTravelDialogContent, {
      request: { connectionId: '00000000-0000-4000-8000-000000000001', project: 'varia-alpha', dataset: 'sales', table: 'orders', initialMode: 'clone', maxTimeTravelHours: 168 }, nowMs: now, onOpenSql: vi.fn(), onClose: vi.fn()
    }))
    const dialog = document.body.querySelector('.bq-time-travel-dialog')!
    await act(async () => { [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Custom UTC…')!.click() })
    const layout = () => [...dialog.querySelector('.property-grid')!.children].map(child => child.className)
    const input = dialog.querySelector<HTMLInputElement>('input[placeholder="YYYY-MM-DD HH:MM:SS"]')!, valid = layout()
    const error = document.getElementById(input.getAttribute('aria-describedby')!)!
    expect(error.textContent).toBe('')
    await act(async () => { setInputValue(input, '2026-12-1') })
    expect(error.textContent).toContain('Enter a valid UTC date and time')
    expect(layout()).toEqual(valid)
    await act(async () => { setInputValue(input, '2026-12-14 11:00:00'); setInputValue([...dialog.querySelectorAll<HTMLInputElement>('input')].at(-1)!, '') })
    expect(dialog.textContent).toContain('Enter a valid destination table name.')
    expect(layout()).toEqual(valid)
    // The keyboard scrolls the preview, which no longer grows with its text.
    expect(dialog.querySelector<HTMLElement>('.bq-tt-preview')!.tabIndex).toBe(0)
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.bq-tt-preview \{[^}]*[; ]height: \d+px;[^}]*overflow: auto;/m)
    expect(css).toMatch(/^\.bq-tt-error \{ min-height: /m)
    expect(css).toMatch(/\.bq-time-travel-dialog \{[^}]*align-self: start;/)
  })

  it('enables BigQuery time-travel commands in explorerContribution without requiring queries', async () => {
    const expCmds = new CommandService()
    const openTt = vi.fn()
    const tableNode = {
      id: 'n1', connectionId: 'c1', kind: 'table', lost: false, provider: 'bigquery' as const,
      ref: { type: 'object', object: { kind: 'bqTable', project: 'proj', dataset: 'sales', name: 'orders' } }
    }
    explorerContribution({
      commands: expCmds,
      documents: {} as never,
      connections: { isLive: () => true, get: () => ({ id: 'c1' }) } as never,
      explorer: { getSnapshot: () => ({ selected: 'n1' }), menuNode: () => tableNode } as never,
      windows: {} as never,
      bigQueryTimeTravel: { open: openTt }
    } as never, { writeClipboardText: vi.fn() })
    const explorerArgs = {
      target: { kind: 'explorer' as const, node: tableNode as never },
      state: {
        backendReady: true,
        documentBusy: false,
        explorerSelectionKind: 'bqTable' as const,
        explorerSelectionProvider: 'bigquery' as const,
        activeWorkspace: 'sql' as const
      }
    }
    expect(expCmds.canRun('explorer.bigQueryTimeTravelQuery', explorerArgs)).toBe(true)
    expect(expCmds.canRun('explorer.bigQueryTimeTravelClone', explorerArgs)).toBe(true)
    await expCmds.execute('explorer.bigQueryTimeTravelClone', explorerArgs, 'menu')
    expect(openTt).toHaveBeenCalledWith({ connectionId: 'c1', project: 'proj', dataset: 'sales', table: 'orders', initialMode: 'clone' })
  })
})

describe('QOL-24 Opt-in Windowed Push-Down Quick Profiling', () => {
  it('validates schema bounds (maxColumns 32, generation >= 1, approvedMaxBytesBilled) and routes cancellableRequests', () => {
    const uuid = '00000000-0000-4000-8000-000000000001'
    const reqId = '00000000-0000-4000-8000-000000000002'
    expect(bigQueryWindowedProfileParamsSchema.safeParse({
      connectionId: uuid, requestId: reqId, resultId: 1, generation: 1,
      columns: Array.from({ length: 33 }, (_, i) => i), dryRun: true
    }).success).toBe(false)
    expect(bigQueryWindowedProfileParamsSchema.safeParse({
      connectionId: uuid, requestId: reqId, resultId: 1, generation: 0, dryRun: true
    }).success).toBe(false)
    expect(bigQueryWindowedProfileParamsSchema.safeParse({
      connectionId: uuid, requestId: reqId, resultId: 1, generation: 1, dryRun: false
    }).success).toBe(false)
    expect(bigQueryWindowedProfileParamsSchema.safeParse({
      connectionId: uuid, requestId: reqId, resultId: 1, generation: 1, dryRun: false, approvedMaxBytesBilled: 10_485_760, timeoutSeconds: 60
    }).success).toBe(true)

    expect(computeApprovedMaxBytesBilled(0)).toBe(10 * 1024 * 1024)
    expect(computeApprovedMaxBytesBilled(100_000_000)).toBe(105_000_000)

    expect(cancellableRequests('bigquery.windowedProfile', {
      explorer: 'e', scripting: 's', actions: 'a', ssis: 'ss', activity: 'ac', connections: 'c', bigQueryProfile: 'bqp'
    })).toBe('bqp')

    for (const complex of ['ARRAY<STRING>', 'STRUCT<a INT64>', 'JSON', 'GEOGRAPHY', 'RANGE', 'RANGE<DATE>', 'INTERVAL']) {
      expect(isBigQueryComplexStatsType(complex)).toBe(true)
    }
    expect(isBigQueryComplexStatsType('INT64')).toBe(false)
  })

  it('runs dryRun estimate, executes with pinned approvedMaxBytesBilled, records Today\'s Spend, and re-estimates on Re-run', async () => {
    const spend = new BigQuerySpendService({ enableTimers: false })
    const bigQueryWindowedProfile = vi.fn(async (params: { dryRun: boolean; approvedMaxBytesBilled?: number }) => ({
      ok: true as const,
      value: params.dryRun
        ? {
            dryRun: true,
            bytesProcessed: 20_000_000,
            totalRows: 5000,
            profiledColumns: 2,
            skippedColumns: 0,
            skippedStatsColumns: ['payload_json']
          }
        : {
            dryRun: false,
            jobId: 'varia_prof_1',
            location: 'US',
            bytesProcessed: 20_000_000,
            bytesBilled: 20_971_520,
            totalRows: 5000,
            profiledColumns: 2,
            skippedColumns: 0,
            skippedStatsColumns: ['payload_json'],
            columns: [
              { column: 0, name: 'order_id', type: 'INT64', nullCount: 0, nonNullCount: 5000, distinctApprox: 4990, min: '1', max: '5000' },
              { column: 1, name: 'payload_json', type: 'JSON', nullCount: 25, nonNullCount: 4975, statsSkippedReason: 'Complex type (JSON): null count only' }
            ]
          }
    }))

    const { host } = await mount(
      createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        project: 'varia-alpha',
        resultId: 1,
        generation: 1,
        columns: [0, 1],
        totalRows: 5000,
        keptRows: 100,
        timeoutSeconds: 45,
        prices: true,
        dryRunDebounceMs: 0,
        onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile }
      }),
      { bigQuerySpend: spend }
    )
    await flush()

    expect(bigQueryWindowedProfile).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }))
    expect(host.textContent).toContain('It covers all 5,000 rows (the grid shows 100)')
    expect(host.textContent).toContain('payload_json')

    const runBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile')!
    await act(async () => { runBtn.click() })
    await flush()

    expect(bigQueryWindowedProfile).toHaveBeenCalledWith(expect.objectContaining({
      dryRun: false,
      approvedMaxBytesBilled: computeApprovedMaxBytesBilled(20_000_000),
      timeoutSeconds: 45
    }))
    expect(host.textContent).toContain('order_id')
    expect(host.textContent).toContain('Complex type (JSON): null count only')
    // A STRUCT's type can be far longer than its card: it is cut there, with the whole of it in its tooltip.
    expect([...host.querySelectorAll('.profile-type')].map(type => type.getAttribute('title'))).toEqual(['INT64', 'JSON'])
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/^\.profile-card-title > \.profile-type \{[^}]*max-width: 60%; overflow: hidden; text-overflow: ellipsis;/m)
    expect(host.textContent).toContain('Scanned 19.07 MiB · Billed 20.00 MiB (')
    // Today's Spend incremented by billed profile job!
    expect(spend.getSnapshot().totalBytesBilled).toBe(20_971_520)
    expect(spend.getSnapshot().jobCount).toBe(1)

    // Roving tab stop, arrow-key navigation & screen-reader hint on profile cards (Nit 8 / Low 8)
    const cards = [...host.querySelectorAll<HTMLElement>('.profile-card')]
    expect(cards.map(c => c.tabIndex)).toEqual([0, -1])
    const hintId = cards[0].getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(host.querySelector(`#${CSS.escape(hintId!)}`)?.textContent).toBe('Enter selects this column in the grid.')
    await act(async () => {
      cards[0].focus()
      cards[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(cards.map(c => c.tabIndex)).toEqual([-1, 0])

    // Re-run re-estimates first (dryRun: true) instead of running billed query unconfirmed (Should Fix 2)
    const rerunBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Re-run')!
    await act(async () => { rerunBtn.click() })
    await flush()
    expect(bigQueryWindowedProfile.mock.calls.filter(c => c[0].dryRun === false)).toHaveLength(1)
    expect(bigQueryWindowedProfile.mock.calls.filter(c => c[0].dryRun === true)).toHaveLength(2)
    spend.dispose()
  })

  it('reuses paid cache after Re-run -> execute -> narrow columns and ignores identical-index array re-renders (High 3)', async () => {
    vi.useFakeTimers()
    const profileRpc = vi.fn(async (params: { dryRun: boolean; columns?: number[] }) => ({
      ok: true as const,
      value: params.dryRun
        ? { dryRun: true, bytesProcessed: 4096, totalRows: 100, profiledColumns: params.columns?.length ?? 2, skippedColumns: 0, skippedStatsColumns: [] }
        : {
            dryRun: false, jobId: `prof_rr_${Math.random()}`, location: 'US', bytesProcessed: 4096,
            totalRows: 100, profiledColumns: 2, skippedColumns: 0, skippedStatsColumns: [],
            columns: [
              { column: 0, name: 'id', type: 'INT64', nullCount: 0, nonNullCount: 100, distinctApprox: 100, min: '1', max: '100' },
              { column: 1, name: 'region', type: 'STRING', nullCount: 1, nonNullCount: 99, distinctApprox: 4, min: 'APAC', max: 'US' }
            ]
          }
    }))

    const mounted = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 21, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 350, onPickColumn: vi.fn(),
      api: { bigQueryWindowedProfile: profileRpc }
    }))

    // Parent re-renders at 200ms with a NEW array reference containing the SAME indices [0, 1]: debounce must NOT restart!
    await act(async () => {
      vi.advanceTimersByTime(200)
      mounted.root.render(createElement(WorkbenchProvider, {
        workbench: mounted.wb,
        children: createElement(WindowedProfileView, {
          connectionId: '00000000-0000-4000-8000-000000000001',
          resultId: 21, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 350, onPickColumn: vi.fn(),
          api: { bigQueryWindowedProfile: profileRpc }
        })
      }))
      vi.advanceTimersByTime(160) // total 360ms from mount, only 160ms since re-render
    })
    expect(profileRpc).toHaveBeenCalledTimes(1)

    // Execute, click Re-run, re-execute, then narrow to [1] -> MUST reuse paid cache with 0 extra calls!
    const runBtn1 = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile')!
    await act(async () => { runBtn1.click() })
    expect(mounted.host.textContent).toContain('Scanned 4.00 KiB · 2 columns')
    expect(mounted.host.textContent).not.toContain('Billed')
    const rerunBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Re-run')!
    await act(async () => { rerunBtn.click() })
    await act(async () => { vi.advanceTimersByTime(360); await Promise.resolve() })
    const runBtn2 = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile')!
    await act(async () => { runBtn2.click(); await Promise.resolve() })
    const callsAfterSecondRun = profileRpc.mock.calls.length

    await act(async () => {
      mounted.root.render(createElement(WorkbenchProvider, {
        workbench: mounted.wb,
        children: createElement(WindowedProfileView, {
          connectionId: '00000000-0000-4000-8000-000000000001',
          resultId: 21, generation: 1, columns: [1], prices: false, dryRunDebounceMs: 350, onPickColumn: vi.fn(),
          api: { bigQueryWindowedProfile: profileRpc }
        })
      }))
      vi.advanceTimersByTime(400)
    })
    expect(profileRpc).toHaveBeenCalledTimes(callsAfterSecondRun)
    expect(mounted.host.textContent).toContain('region')
    expect(mounted.host.textContent).not.toContain('Non-null100')
  })

  it('keeps Stop visible and prevents uncovered late-settling billed runs from overwriting the view (High 4, Medium 5)', async () => {
    let resolveBilled!: (v: unknown) => void
    const spend = new BigQuerySpendService({ enableTimers: false })
    const cancelSpy = vi.fn<(requestIds: readonly string[]) => Promise<{ ok: true; value: { cancelled: number } }>>(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    const api = {
      bigQueryWindowedProfile: vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
        if (params.dryRun) {
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 4096, totalRows: 100, profiledColumns: params.columns?.length ?? 1, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveBilled = resolve }) as never
      }),
      cancelBigQueryWindowedProfile: cancelSpy
    }

    const mounted = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      project: 'varia-alpha',
      resultId: 22, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(), api
    }), { bigQuerySpend: spend })
    await flush()
    const runBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile')!
    await act(async () => { runBtn.click() })

    // Change selection to uncovered [0, 1] while billed run for [0] is in flight: Stop MUST stay visible & cancel!
    await act(async () => {
      mounted.root.render(createElement(WorkbenchProvider, {
        workbench: mounted.wb,
        children: createElement(WindowedProfileView, {
          connectionId: '00000000-0000-4000-8000-000000000001',
          project: 'varia-alpha',
          resultId: 22, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(), api
        })
      }))
    })
    const stopBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Stop') as HTMLButtonElement
    expect(stopBtn).toBeTruthy()
    await act(async () => { stopBtn.click() })
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    // Even if the billed run for [0] settles successfully after selection changed to [0, 1], it records spend
    // and caches [0], but MUST NOT overwrite the view for [0, 1] with only [0]'s cards!
    resolveBilled({
      ok: true,
      value: {
        dryRun: false, jobId: 'late_prof_1', location: 'US', bytesProcessed: 4096, bytesBilled: 10_485_760,
        totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [],
        columns: [{ column: 0, name: 'late_col_0', type: 'INT64', nullCount: 0, nonNullCount: 100 }]
      }
    })
    await flush()
    expect(spend.getSnapshot().totalBytesBilled).toBe(10_485_760)
    expect(mounted.host.textContent).not.toContain('late_col_0')
    spend.dispose()
  })

  it('keeps billed profile running across pane hide/re-show in ColumnProfilePanel, renders cards once settled, notifies errors when hidden, and cancels only on Stop or release (MF1)', async () => {
    let resolveBilled!: (v: unknown) => void
    const cancelSpy = vi.fn<(requestIds: readonly string[]) => Promise<{ ok: true; value: { cancelled: number } }>>(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    const profileRpc = vi.fn((params: { dryRun: boolean }) => {
      if (params.dryRun) {
        return Promise.resolve({
          ok: true as const,
          value: { dryRun: true, bytesProcessed: 1024, totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [] }
        })
      }
      return new Promise(resolve => { resolveBilled = resolve }) as never
    })
    const notify = vi.fn()
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: unknown }).varia = {
      bigQueryWindowedProfile: profileRpc,
      cancelBigQueryWindowedProfile: cancelSpy
    }
    try {
      const snap = { state: 'complete', residence: 'remote', rowsAvailable: 100, rowsTotal: 100, revision: 1 }
      const handle = { key: { resultId: 7, generation: 1 }, subscribe: () => () => {}, getSnapshot: () => snap }
      const entry = {
        key: 'r1', ordinal: 1, number: 1,
        descriptor: { resultId: 7, generation: 1, kind: 'rows', columns: [{ name: 'amount', type: 'INT64' }] },
        handle
      }
      const tab = { queryId: 'q7', status: 'completed', sets: [entry], focused: 'r1' }
      const resultsSnap = { t1: tab }
      const settingsSnap = {
        values: {
          'queryResults.grid.columnProfilePosition': 'right',
          'queryResults.grid.columnProfileWidth': 300,
          'queryResults.grid.columnProfileSelectedOnly': false,
          'queryExecution.bigQuery.showCost': 'both',
          'queryExecution.executionTimeout': 120
        }
      }
      const compareSnap = { info: new Map() }
      const docRef = { id: 't1', connectionId: '00000000-0000-4000-8000-000000000001' }
      const emptyStore = { subscribe: () => () => {}, getSnapshot: () => 0 }
      const wbOverrides: Partial<Workbench> = {
        notifications: { notify } as never,
        results: {
          subscribe: () => () => {},
          getSnapshot: () => resultsSnap,
          selections: emptyStore,
          columnLayouts: emptyStore,
          focusedEntry: () => entry,
          gridState: () => undefined,
          sortOf: () => undefined,
          connectionForResult: () => '00000000-0000-4000-8000-000000000001',
          selection: () => undefined,
          columnLayout: () => undefined,
          selectColumn: vi.fn(),
          currentEntry: () => entry
        } as never,
        commands: { execute: vi.fn() } as never,
        settings: {
          subscribe: () => () => {},
          getSnapshot: () => settingsSnap,
          choose: vi.fn(async () => {})
        } as never,
        profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() } as never,
        menuTargets: { register: () => () => {} } as never,
        gestures: { subscribe: () => () => {}, getSnapshot: () => 0, phrase: () => 'off', matches: () => false } as never,
        compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap } as never,
        documents: { subscribe: () => () => {}, get: () => docRef } as never
      }

      vi.useFakeTimers()
      const mounted = await mount(
        createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true }),
        wbOverrides
      )
      await act(async () => { vi.advanceTimersByTime(400); await Promise.resolve() })
      vi.useRealTimers()
      await flush()

      const runBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement
      expect(runBtn).toBeTruthy()
      await act(async () => { runBtn.click() })
      expect(profileRpc.mock.calls.filter(c => c[0].dryRun === false)).toHaveLength(1)

      // Hide results pane mid-run (e.g. user clicked Messages): MUST NOT cancel billed run!
      await act(async () => {
        mounted.root.render(createElement(WorkbenchProvider, {
          workbench: mounted.wb,
          children: createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: false })
        }))
      })
      expect(cancelSpy).toHaveBeenCalledTimes(0)

      // Settle billed run while pane is hidden, then show pane again -> cards render immediately with 0 cancels & 1 billed call!
      await act(async () => {
        resolveBilled({
          ok: true,
          value: {
            dryRun: false, jobId: 'prof_bg_1', location: 'US', bytesProcessed: 1024, bytesBilled: 10_485_760,
            totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [],
            columns: [{ column: 0, name: 'amount', type: 'INT64', nullCount: 2, nonNullCount: 98, distinctApprox: 50, min: '1', max: '999' }]
          }
        })
      })
      await flush()
      await act(async () => {
        mounted.root.render(createElement(WorkbenchProvider, {
          workbench: mounted.wb,
          children: createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true })
        }))
      })
      await flush()
      expect(cancelSpy).toHaveBeenCalledTimes(0)
      expect(profileRpc.mock.calls.filter(c => c[0].dryRun === false)).toHaveLength(1)
      expect(mounted.host.querySelectorAll('.profile-card')).toHaveLength(1)
      expect(mounted.host.textContent).toContain('amount')
      expect(mounted.host.textContent).toContain('999')

      // Part 2: Error settling while hidden notifies via NotificationService; explicit Stop & result release DO cancel!
      await act(async () => { clearWindowedProfileCache() })
      profileRpc.mockClear()
      cancelSpy.mockClear()
      notify.mockClear()
      let resolveSecond!: (v: unknown) => void
      profileRpc.mockImplementation((params: { dryRun: boolean }) => {
        if (params.dryRun) {
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024, totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveSecond = resolve }) as never
      })
      const view2 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 8, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }), { notifications: { notify } as never })
      await flush()
      const run2 = [...view2.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement
      await act(async () => { run2.click() })
      // Unmount mid-run (0 cancels), then settle with error while unmounted -> NotificationService fires!
      cleanups.pop()!()
      expect(cancelSpy).toHaveBeenCalledTimes(0)
      resolveSecond({ ok: false, error: 'Query exceeded limit for bytes billed.' })
      await flush()
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Query exceeded limit for bytes billed.')
      }))

      // Part 3: Remount mid-run picks up cards immediately via syncInFlight when settled; explicit Stop & releaseWindowedProfiles cancel!
      await act(async () => { clearWindowedProfileCache() })
      cancelSpy.mockClear()
      let resolveThird!: (v: unknown) => void
      profileRpc.mockImplementation((params: { dryRun: boolean }) => {
        if (params.dryRun) {
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024, totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveThird = resolve }) as never
      })
      const view3 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 9, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      await act(async () => { ([...view3.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      // Unmount and remount STILL mid-run
      cleanups.pop()!()
      const view3Remounted = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 9, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      const stopBtn = [...view3Remounted.host.querySelectorAll('button')].find(b => b.textContent === 'Stop') as HTMLButtonElement
      expect(stopBtn).toBeTruthy()
      await act(async () => { stopBtn.click() })
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      await act(async () => {
        resolveThird({
          ok: true,
          value: {
            dryRun: false, jobId: 'prof_sync_1', location: 'US', bytesProcessed: 1024, bytesBilled: 10_485_760,
            totalRows: 100, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [],
            columns: [{ column: 0, name: 'synced_col', type: 'INT64', nullCount: 0, nonNullCount: 100 }]
          }
        })
      })
      await flush()
      expect(view3Remounted.host.textContent).toContain('synced_col')

      // Part 4: Result release cancels an in-flight billed profile even when unmounted
      await act(async () => { clearWindowedProfileCache() })
      cancelSpy.mockClear()
      const view4 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 10, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      await act(async () => { ([...view4.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      cleanups.pop()!()
      expect(cancelSpy).toHaveBeenCalledTimes(0)
      releaseWindowedProfiles([{ generation: 1, resultId: 10 }])
      expect(cancelSpy).toHaveBeenCalledTimes(1)

      // Part 5: Stopping state survives pane unmount/remount, and immediate syncInFlight closes cacheKey-change / render-to-effect tears
      await act(async () => { clearWindowedProfileCache() })
      cancelSpy.mockClear()
      const view5 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 11, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      await act(async () => { ([...view5.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      const stop5 = [...view5.host.querySelectorAll('button')].find(b => b.textContent === 'Stop') as HTMLButtonElement
      await act(async () => { stop5.click() })
      expect(stop5.textContent).toBe('Stopping…')
      expect(stop5.disabled).toBe(true)

      // Unmount (pane hide) and remount while cancel is still settling -> Stopping… stays disabled
      cleanups.pop()!()
      const view5Remounted = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 11, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      const stoppingAfterRemount = [...view5Remounted.host.querySelectorAll('button')].find(b => b.textContent === 'Stopping…') as HTMLButtonElement
      expect(stoppingAfterRemount).toBeTruthy()
      expect(stoppingAfterRemount.disabled).toBe(true)

      // Re-rendering the same mounted instance onto another resultId syncs immediately via syncInFlight()
      await act(async () => {
        view5Remounted.root.render(createElement(WorkbenchProvider, {
          workbench: view5Remounted.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            resultId: 12, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      expect([...view5Remounted.host.querySelectorAll('button')].find(b => b.textContent === 'Stopping…')).toBeUndefined()
      await act(async () => {
        view5Remounted.root.render(createElement(WorkbenchProvider, {
          workbench: view5Remounted.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            resultId: 11, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      const resyncedStopping = [...view5Remounted.host.querySelectorAll('button')].find(b => b.textContent === 'Stopping…') as HTMLButtonElement
      expect(resyncedStopping).toBeTruthy()
      expect(resyncedStopping.disabled).toBe(true)

      // Part 6 (SF1): Failed billed run on [0] must NOT reappear next to a later [0, 1] estimate after another key
      // toggles in-flight or after hide/re-show!
      await act(async () => { clearWindowedProfileCache() })
      const sf1ProfileRpc = vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
        if (params.dryRun) {
          const count = params.columns?.length ?? 1
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024 * count, totalRows: 100, profiledColumns: count, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return Promise.resolve({ ok: false as const, error: 'Query exceeded limit for bytes billed.' })
      })
      const view6 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 15, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: sf1ProfileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      // 1. Run on [0] and let it fail
      await act(async () => { ([...view6.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      await flush()
      expect(view6.host.querySelector('[role="alert"]')?.textContent).toContain('Query exceeded limit for bytes billed.')
      // 2. Widen to [0, 1] -> alert clears and [0, 1] estimate renders
      await act(async () => {
        view6.root.render(createElement(WorkbenchProvider, {
          workbench: view6.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            resultId: 15, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            api: { bigQueryWindowedProfile: sf1ProfileRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      expect(view6.host.querySelector('[role="alert"]')).toBeNull()
      expect(view6.host.textContent).toContain('Columns: 2')
      // 3. Toggle another key in-flight -> global listener runs syncInFlight, alert MUST NOT reappear
      await act(async () => {
        setInFlightWindowedProfile('1:999', { requestId: 'other-key-req' })
        clearInFlightWindowedProfile('1:999', 'other-key-req')
      })
      await flush()
      expect(view6.host.querySelector('[role="alert"]')).toBeNull()
      // 4. Hide and show the pane (unmount and remount on [0, 1]) -> NO alert next to the [0, 1] estimate
      cleanups.pop()!()
      const view6Remounted = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 15, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: sf1ProfileRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }))
      await flush()
      expect(view6Remounted.host.textContent).toContain('Columns: 2')
      expect(view6Remounted.host.querySelector('[role="alert"]')).toBeNull()

      // Part 7 (Low #2): Billed run failure when columns changed mid-run (mounted OR remounted on different columns)
      // must NOT show inline on the new columns and MUST notify via NotificationService instead of swallowing silently.
      await act(async () => { clearWindowedProfileCache() })
      notify.mockClear()
      let resolveChanged!: (v: unknown) => void
      const changedColsRpc = vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
        if (params.dryRun) {
          const count = params.columns?.length ?? 1
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024 * count, totalRows: 100, profiledColumns: count, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveChanged = resolve }) as never
      })
      const view7 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 16, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: changedColsRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }), { notifications: { notify } as never })
      await flush()
      await act(async () => { ([...view7.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      // Widen columns mid-run on the same mounted view, then fail the [0] run
      await act(async () => {
        view7.root.render(createElement(WorkbenchProvider, {
          workbench: view7.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            resultId: 16, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            api: { bigQueryWindowedProfile: changedColsRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      resolveChanged({ ok: false, error: 'Backend 503 on column 0' })
      await flush()
      expect(view7.host.querySelector('[role="alert"]')).toBeNull()
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Backend 503 on column 0')
      }))

      // Same check when unmounted and remounted on different columns [0, 1] mid-run
      notify.mockClear()
      let resolveRemountDiff!: (v: unknown) => void
      const remountDiffRpc = vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
        if (params.dryRun) {
          const count = params.columns?.length ?? 1
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024 * count, totalRows: 100, profiledColumns: count, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveRemountDiff = resolve }) as never
      })
      const view8 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 17, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: remountDiffRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }), { notifications: { notify } as never })
      await flush()
      await act(async () => { ([...view8.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      cleanups.pop()!()
      const view8Remounted = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        resultId: 17, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        api: { bigQueryWindowedProfile: remountDiffRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }), { notifications: { notify } as never })
      await flush()
      resolveRemountDiff({ ok: false, error: 'Remounted diff columns failure' })
      await flush()
      expect(view8Remounted.host.querySelector('[role="alert"]')).toBeNull()
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('Remounted diff columns failure')
      }))

      // Part 8 (Nit): Billed profile that SUCCEEDS after columns were widened mid-run caches the result, records spend,
      // and emits a short info notification telling the user to narrow their selection to view it (so they don't pay twice).
      await act(async () => { clearWindowedProfileCache() })
      notify.mockClear()
      const spendWidened = vi.fn()
      let resolveWidened!: (v: unknown) => void
      const widenedSuccessRpc = vi.fn((params: { dryRun: boolean; columns?: number[] }) => {
        if (params.dryRun) {
          const count = params.columns?.length ?? 1
          return Promise.resolve({
            ok: true as const,
            value: { dryRun: true, bytesProcessed: 1024 * count, totalRows: 100, profiledColumns: count, skippedColumns: 0, skippedStatsColumns: [] }
          })
        }
        return new Promise(resolve => { resolveWidened = resolve }) as never
      })
      const view9 = await mount(createElement(WindowedProfileView, {
        connectionId: '00000000-0000-4000-8000-000000000001',
        project: 'varia-alpha',
        resultId: 18, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
        onBilledJob: spendWidened,
        api: { bigQueryWindowedProfile: widenedSuccessRpc, cancelBigQueryWindowedProfile: cancelSpy }
      }), { notifications: { notify } as never })
      await flush()
      await act(async () => { ([...view9.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile') as HTMLButtonElement).click() })
      // Widen columns mid-run to [0, 1] before the [0] billed run finishes
      await act(async () => {
        view9.root.render(createElement(WorkbenchProvider, {
          workbench: view9.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            project: 'varia-alpha',
            resultId: 18, generation: 1, columns: [0, 1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            onBilledJob: spendWidened,
            api: { bigQueryWindowedProfile: widenedSuccessRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      resolveWidened({
        ok: true,
        value: {
          dryRun: false, jobId: 'prof_widened_1', location: 'US', bytesProcessed: 2048, bytesBilled: 10_485_760,
          totalRows: 100, profiledColumns: 1, skippedColumns: 1, skippedStatsColumns: [],
          columns: [{ column: 0, name: 'order_id', type: 'INT64', nullCount: 0, nonNullCount: 100, distinctApprox: 100, min: '1', max: '100' }]
        }
      })
      await flush()
      expect(spendWidened).toHaveBeenCalledTimes(1)
      expect(view9.host.querySelectorAll('.profile-card')).toHaveLength(0)
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({
        severity: 'info',
        message: expect.stringMatching(/1 column finished.*re-select those columns/i)
      }))
      // Narrowing back to [0] surfaces the cached card with zero additional billed runs
      const billedCallsBeforeNarrow = widenedSuccessRpc.mock.calls.filter(c => !c[0].dryRun).length
      await act(async () => {
        view9.root.render(createElement(WorkbenchProvider, {
          workbench: view9.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            project: 'varia-alpha',
            resultId: 18, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
            onBilledJob: spendWidened,
            api: { bigQueryWindowedProfile: widenedSuccessRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
      await flush()
      expect(view9.host.querySelectorAll('.profile-card')).toHaveLength(1)
      expect(view9.host.textContent).toContain('order_id')
      expect(widenedSuccessRpc.mock.calls.filter(c => !c[0].dryRun)).toHaveLength(billedCallsBeforeNarrow)
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }
  })

  it('shows Select cells or columns prompt and sends zero dry runs when Selected Columns Only is ON with nothing selected on a windowed result (SF4)', async () => {
    vi.useFakeTimers()
    const profileRpc = vi.fn(async () => ({
      ok: true as const,
      value: { dryRun: true, bytesProcessed: 4096, totalRows: 50, profiledColumns: 2, skippedColumns: 0, skippedStatsColumns: [] }
    }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: unknown }).varia = { bigQueryWindowedProfile: profileRpc }
    try {
      const snap = { state: 'complete', residence: 'remote', rowsAvailable: 50, rowsTotal: 500, revision: 1 }
      const handle = { key: { resultId: 33, generation: 1 }, subscribe: () => () => {}, getSnapshot: () => snap }
      const entry = {
        key: 'r1', ordinal: 1, number: 1,
        descriptor: { resultId: 33, generation: 1, kind: 'rows', columns: [{ name: 'a', type: 'INT64' }, { name: 'b', type: 'STRING' }] },
        handle
      }
      const tab = { queryId: 'q33', status: 'completed', sets: [entry], focused: 'r1' }
      const resultsSnap = { t1: tab }
      const settingsSnap = {
        values: {
          'queryResults.grid.columnProfilePosition': 'right',
          'queryResults.grid.columnProfileWidth': 300,
          'queryResults.grid.columnProfileSelectedOnly': true,
          'queryExecution.bigQuery.showCost': 'both',
          'queryExecution.executionTimeout': 120
        }
      }
      const compareSnap = { info: new Map() }
      const docRef = { id: 't1', connectionId: '00000000-0000-4000-8000-000000000001' }
      const emptyStore = { subscribe: () => () => {}, getSnapshot: () => 0 }
      const { host } = await mount(
        createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true }),
        {
          results: {
            subscribe: () => () => {},
            getSnapshot: () => resultsSnap,
            selections: emptyStore,
            columnLayouts: emptyStore,
            focusedEntry: () => entry,
            gridState: () => undefined,
            sortOf: () => undefined,
            connectionForResult: () => '00000000-0000-4000-8000-000000000001',
            selection: () => undefined,
            columnLayout: () => undefined,
            selectColumn: vi.fn(),
            currentEntry: () => entry
          } as never,
          commands: { execute: vi.fn() } as never,
          settings: {
            subscribe: () => () => {},
            getSnapshot: () => settingsSnap,
            choose: vi.fn(async () => {})
          } as never,
          profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() } as never,
          menuTargets: { register: () => () => {} } as never,
          gestures: { subscribe: () => () => {}, getSnapshot: () => 0, phrase: () => 'off', matches: () => false } as never,
          compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap } as never,
          documents: { subscribe: () => () => {}, get: () => docRef } as never
        }
      )
      await act(async () => { vi.advanceTimersByTime(500) })
      expect(host.textContent).toContain('Select cells or columns in the grid to see their profiles here.')
      expect(host.querySelector('[data-testid="bq-windowed-profile"]')).toBeNull()
      expect(profileRpc).not.toHaveBeenCalled()
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }
  })

  it('preserves paid profile cards across hide/re-show and narrowing column selections without running a second billed query', async () => {
    const profileRpc = vi.fn(async (params: { dryRun: boolean; columns?: number[] }) => ({
      ok: true as const,
      value: params.dryRun
        ? { dryRun: true, bytesProcessed: 4096, totalRows: 100, profiledColumns: params.columns?.length ?? 3, skippedColumns: 0, skippedStatsColumns: [] }
        : {
            dryRun: false, jobId: 'prof_cached_1', location: 'US', bytesProcessed: 4096, bytesBilled: 10_485_760,
            totalRows: 100, profiledColumns: 3, skippedColumns: 0, skippedStatsColumns: [],
            columns: [
              { column: 0, name: 'id', type: 'INT64', nullCount: 0, nonNullCount: 100, distinctApprox: 100, min: '1', max: '100' },
              { column: 1, name: 'region', type: 'STRING', nullCount: 1, nonNullCount: 99, distinctApprox: 4, min: 'APAC', max: 'US' },
              { column: 2, name: 'amount', type: 'NUMERIC', nullCount: 0, nonNullCount: 100, distinctApprox: 80, min: '10', max: '999' }
            ]
          }
    }))

    const mounted = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 9, generation: 2, columns: [0, 1, 2], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
      api: { bigQueryWindowedProfile: profileRpc }
    }))
    await flush()
    const runBtn = [...mounted.host.querySelectorAll('button')].find(b => b.textContent === 'Run Profile')!
    await act(async () => { runBtn.click() })
    await flush()
    expect(mounted.host.textContent).toContain('region')
    expect(mounted.host.textContent).toContain('amount')
    expect(profileRpc).toHaveBeenCalledTimes(2)

    // Narrow selection (Selected Columns Only / clicking a card -> [1]) filters client-side with ZERO new RPC calls
    await act(async () => {
      mounted.root.render(createElement(WorkbenchProvider, {
        workbench: mounted.wb,
        children: createElement(WindowedProfileView, {
          connectionId: '00000000-0000-4000-8000-000000000001',
          resultId: 9, generation: 2, columns: [1], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
          api: { bigQueryWindowedProfile: profileRpc }
        })
      }))
    })
    await flush()
    expect(mounted.host.textContent).toContain('region')
    expect(mounted.host.textContent).not.toContain('amount')
    expect(profileRpc).toHaveBeenCalledTimes(2)

    // Hide (unmount) and re-show (remount) -> cards persist, ZERO new dryRun or billed calls!
    cleanups.pop()!()
    const remounted = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 9, generation: 2, columns: [0, 1, 2], prices: false, dryRunDebounceMs: 0, onPickColumn: vi.fn(),
      api: { bigQueryWindowedProfile: profileRpc }
    }))
    await flush()
    expect(remounted.host.textContent).toContain('id')
    expect(remounted.host.textContent).toContain('region')
    expect(remounted.host.textContent).toContain('amount')
    expect(profileRpc).toHaveBeenCalledTimes(2)
  })

  it('debounces 20 rapid column selection moves into at most 1 in-flight dry run (Should Fix 7 / Perf 3)', async () => {
    vi.useFakeTimers()
    let inFlight = 0
    let peakInFlight = 0
    const profileRpc = vi.fn(async (params: { columns?: number[] }) => {
      inFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      return {
        ok: true as const,
        value: { dryRun: true, bytesProcessed: 1024, totalRows: 50, profiledColumns: params.columns?.length ?? 1, skippedColumns: 0, skippedStatsColumns: [] }
      }
    })
    const cancelSpy = vi.fn<(requestIds: readonly string[]) => Promise<{ ok: true; value: { cancelled: number } }>>(async () => ({ ok: true as const, value: { cancelled: 1 } }))

    const mounted = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 12, generation: 1, columns: [0], prices: false, dryRunDebounceMs: 350, onPickColumn: vi.fn(),
      api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
    }))

    // Rapidly move selection across 20 columns within 200 ms (< 350 ms debounce)
    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        vi.advanceTimersByTime(10)
        mounted.root.render(createElement(WorkbenchProvider, {
          workbench: mounted.wb,
          children: createElement(WindowedProfileView, {
            connectionId: '00000000-0000-4000-8000-000000000001',
            resultId: 12, generation: 1, columns: [i], prices: false, dryRunDebounceMs: 350, onPickColumn: vi.fn(),
            api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
          })
        }))
      })
    }
    expect(profileRpc).toHaveBeenCalledTimes(0)

    await act(async () => { vi.advanceTimersByTime(360) })
    expect(profileRpc).toHaveBeenCalledTimes(1)
    expect(peakInFlight).toBeLessThanOrEqual(1)
    expect(profileRpc).toHaveBeenCalledWith(expect.objectContaining({ columns: [20], dryRun: true }))
  })

  it('resolves active derived view handle and multi-target connectionId inside ColumnProfilePanel (Should Fix 3)', async () => {
    vi.useFakeTimers()
    const profileRpc = vi.fn(async () => ({
      ok: true as const,
      value: { dryRun: true, bytesProcessed: 4096, totalRows: 50, profiledColumns: 1, skippedColumns: 0, skippedStatsColumns: [] }
    }))
    const prevVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia: unknown }).varia = { bigQueryWindowedProfile: profileRpc }
    try {
      const baseSnap = { state: 'complete', residence: 'remote', rowsAvailable: 1000, rowsTotal: 5000, revision: 1 }
      const derivedSnap = { state: 'complete', residence: 'remote', rowsAvailable: 50, rowsTotal: 500, revision: 1 }
      const baseHandle = { key: { resultId: 10, generation: 2 }, subscribe: () => () => {}, getSnapshot: () => baseSnap }
      const derivedView = {
        key: { resultId: 25, generation: 2 },
        viewId: 1, base: baseHandle, filters: [{ column: 0, op: 'in', nulls: false, rows: [1] }], complete: true, baseRows: 1000,
        subscribe: () => () => {}, getSnapshot: () => derivedSnap
      }
      const entry = {
        key: 'r1', ordinal: 1, number: 1,
        descriptor: { resultId: 10, generation: 2, kind: 'rows', columns: [{ name: 'region', type: 'STRING' }] },
        handle: baseHandle
      }
      const tab = { queryId: 'q1', status: 'completed', sets: [entry], focused: 'r1' }
      const resultsSnap = { t1: tab }
      const settingsSnap = {
        values: {
          'queryResults.grid.columnProfilePosition': 'right',
          'queryResults.grid.columnProfileWidth': 300,
          'queryResults.grid.columnProfileSelectedOnly': false,
          'queryExecution.bigQuery.showCost': 'both',
          'queryExecution.executionTimeout': 120
        }
      }
      const compareSnap = { info: new Map() }
      const docRef = { id: 't1', connectionId: '00000000-0000-4000-8000-000000000001', multiMode: true }
      const multiConnId = '00000000-0000-4000-8000-000000000099'
      const emptyStore = { subscribe: () => () => {}, getSnapshot: () => 0 }
      const connLookupSpy = vi.fn((_tab: string, id: number) => id === 10 ? multiConnId : undefined)
      await mount(
        createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true }),
        {
          results: {
            subscribe: () => () => {},
            getSnapshot: () => resultsSnap,
            selections: emptyStore,
            columnLayouts: emptyStore,
            focusedEntry: () => entry,
            gridState: () => undefined,
            sortOf: () => ({ view: derivedView }),
            connectionForResult: connLookupSpy,
            selection: () => undefined,
            columnLayout: () => undefined,
            selectColumn: vi.fn(),
            currentEntry: () => entry
          } as never,
          commands: { execute: vi.fn() } as never,
          settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap, choose: vi.fn(async () => {}) } as never,
          profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() } as never,
          menuTargets: { register: () => () => {} } as never,
          gestures: { subscribe: () => () => {}, getSnapshot: () => 0, phrase: () => 'off', matches: () => false } as never,
          compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap } as never,
          documents: { subscribe: () => () => {}, get: (id: string) => id === 't1' ? docRef : undefined } as never
        }
      )
      await act(async () => { vi.advanceTimersByTime(400) })
      // Looks up multi-target connection by BASE entry.descriptor.resultId (10), while profiling derived view (25)!
      expect(connLookupSpy).toHaveBeenCalledWith('t1', 10)
      expect(profileRpc).toHaveBeenCalledWith(expect.objectContaining({
        connectionId: multiConnId,
        resultId: 25,
        generation: 2,
        dryRun: true
      }))

      // When multiMode is true and connectionForResult returns undefined, MUST NOT fall back to doc.connectionId (High 2)
      profileRpc.mockClear()
      await act(async () => { clearWindowedProfileCache() })
      const { host: unresolvedHost } = await mount(
        createElement(ColumnProfilePanel, { tabId: 't1', tab: tab as never, shown: 'r1', paneVisible: true }),
        {
          results: {
            subscribe: () => () => {},
            getSnapshot: () => resultsSnap,
            selections: emptyStore,
            columnLayouts: emptyStore,
            focusedEntry: () => entry,
            gridState: () => undefined,
            sortOf: () => ({ view: derivedView }),
            connectionForResult: () => undefined,
            selection: () => undefined,
            columnLayout: () => undefined,
            selectColumn: vi.fn(),
            currentEntry: () => entry
          } as never,
          commands: { execute: vi.fn() } as never,
          settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnap, choose: vi.fn(async () => {}) } as never,
          profilePeek: { subscribe: () => () => {}, getSnapshot: () => undefined, pointer: vi.fn(), leave: vi.fn() } as never,
          menuTargets: { register: () => () => {} } as never,
          gestures: { subscribe: () => () => {}, getSnapshot: () => 0, phrase: () => 'off', matches: () => false } as never,
          compare: { subscribe: () => () => {}, getSnapshot: () => compareSnap } as never,
          documents: { subscribe: () => () => {}, get: (id: string) => id === 't1' ? docRef : undefined } as never
        }
      )
      await act(async () => { vi.advanceTimersByTime(400) })
      expect(profileRpc).not.toHaveBeenCalled()
      expect(unresolvedHost.textContent).toContain('Reconnect this tab to BigQuery')
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = prevVaria
    }
  })

  it('uses omittedPastCap copy and disables Re-run when disconnected', async () => {
    const { host: capHost } = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 1, generation: 1, columns: [0, 1], prices: false, onPickColumn: vi.fn(),
      initialEstimate: { dryRun: true, bytesProcessed: 1024, profiledColumns: 2, skippedColumns: 8, skippedStatsColumns: [] }
    }))
    expect(capHost.textContent).not.toContain('beyond cap')

    const { host: overCapHost } = await mount(createElement(WindowedProfileView, {
      connectionId: undefined,
      resultId: 1, generation: 1, columns: Array.from({ length: 34 }, (_, i) => i), prices: false, onPickColumn: vi.fn(),
      initialResult: { dryRun: false, bytesProcessed: 2048, totalRows: 100, profiledColumns: 32, skippedColumns: 2, skippedStatsColumns: [], columns: [] }
    }))
    expect(overCapHost.textContent).toContain('(2 omitted past cap)')
    expect(overCapHost.textContent).toContain('Reconnect this tab to BigQuery')
    const rerunBtn = [...overCapHost.querySelectorAll('button')].find(b => b.textContent === 'Re-run') as HTMLButtonElement
    expect(rerunBtn.disabled).toBe(true)
  })

  it('marks failed script child statements and keeps Slot Timeline overflow clipped (UI-153, UI-205)', async () => {
    const scriptPlan: BigQueryJobPlan = {
      jobId: 'script_fail_1',
      project: 'p',
      location: 'US',
      state: 'failed',
      statementType: 'SCRIPT',
      stages: [],
      timeline: [],
      childJobs: [
        { jobId: 'child_1', location: 'US', state: 'done', statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1', slotMs: 0 },
        { jobId: 'child_2', location: 'US', state: 'done', statement: 'SELECT', sql: 'SELECT x', slotMs: 12 },
        { jobId: 'child_3', location: 'US', state: 'failed', statement: 'SELECT', sql: 'SELECT x + 1', slotMs: 0 }
      ]
    }
    const { host } = await mount(createElement(BigQueryPlanViewer, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      jobId: 'script_fail_1',
      location: 'US',
      initialPlan: scriptPlan
    }))
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.bq-plan-child-btn')]
    expect(buttons).toHaveLength(3)
    expect(buttons[0].querySelector('.bq-plan-child-state')).toBeNull()
    expect(buttons[1].querySelector('.bq-plan-child-state')).toBeNull()
    const failedState = buttons[2].querySelector<HTMLElement>('.bq-plan-child-state')!
    expect(failedState).not.toBeNull()
    expect(failedState.textContent).toBe('Failed')
    expect(failedState.getAttribute('data-state')).toBe('failed')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.bq-plan-child-state\[data-state="failed"\] \{ color: var\(--varia-errorForeground\); \}/m)
    expect(css).toMatch(/^\.bq-plan-timeline \{[^}]*position: relative;[^}]*overflow: hidden;/m)
  })

  it('turns Run Profile into Stop in place without inserting a running bar above it (UI-236)', async () => {
    let settleProfile!: (v: Awaited<ReturnType<NonNullable<VariaApi['bigQueryWindowedProfile']>>>) => void
    const cancelSpy = vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    const profileRpc = vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<VariaApi['bigQueryWindowedProfile']>>>>(resolve => { settleProfile = resolve }))
    const { host } = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: 91, generation: 1, columns: [0, 1], prices: true, onPickColumn: vi.fn(),
      initialEstimate: { dryRun: true, bytesProcessed: 4096, profiledColumns: 2, skippedColumns: 0, skippedStatsColumns: [] },
      api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
    }))
    const bannerChildrenBefore = [...host.querySelector('.bq-windowed-profile-banner')!.children].map(c => c.className)
    const actionBtn = host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!
    expect(actionBtn.textContent).toBe('Run Profile')
    await act(async () => { actionBtn.click() })
    expect(host.querySelector('.bq-profile-running-bar')).toBeNull()
    expect([...host.querySelector('.bq-windowed-profile-banner')!.children].map(c => c.className)).toEqual(bannerChildrenBefore)
    expect(host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!.textContent).toBe('Stop')
    // The second press of the double-click that started it does not stop it.
    await act(async () => { host.querySelector('.bq-profile-run-btn')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })) })
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(host.querySelector('.bq-profile-run-btn')!.textContent).toBe('Stop')
    expect(host.querySelector('.visually-hidden[role="status"]')?.textContent).toBe('Running the profile query…')
    await act(async () => { host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!.click() })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!.textContent).toBe('Stopping…')
    expect(host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!.disabled).toBe(true)
    await act(async () => { settleProfile({ ok: true, value: { dryRun: false, bytesProcessed: 4096, profiledColumns: 2, skippedColumns: 0, skippedStatsColumns: [], columns: [] } }) })
  })

  it.each([['Enter', 'Enter'], ['Space', ' ']])('runs the profile once while %s is held, and a later press of it stops the run', async (_name, key) => {
    const profileRpc = vi.fn(() => new Promise<never>(() => {})), cancelSpy = vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    const { host } = await mount(createElement(WindowedProfileView, {
      connectionId: '00000000-0000-4000-8000-000000000001',
      resultId: key === ' ' ? 93 : 92, generation: 1, columns: [0, 1], prices: true, onPickColumn: vi.fn(),
      initialEstimate: { dryRun: true, bytesProcessed: 4096, profiledColumns: 2, skippedColumns: 0, skippedStatsColumns: [] },
      api: { bigQueryWindowedProfile: profileRpc, cancelBigQueryWindowedProfile: cancelSpy }
    }))
    const button = () => host.querySelector<HTMLButtonElement>('.bq-profile-run-btn')!
    // What Chromium does with a button's keys: Enter clicks at every keydown not prevented, Space once, as it is let go.
    const down = (repeat: boolean) => act(async () => {
      const kept = button().dispatchEvent(new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }))
      if (kept && key === 'Enter') button().click()
    })
    const up = () => act(async () => { button().dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true })); if (key === ' ') button().click() })
    await down(false); await down(true); await down(true); await up()
    expect(profileRpc).toHaveBeenCalledTimes(1)
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(button().textContent).toBe('Stop')
    await down(false); await up()
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(button().textContent).toBe('Stopping…')
  })

  it('explains invalid fields consistently with red borders and reserved red reasons across Load Sample, Save to Table, and Time Travel (UI-235, UI-310)', async () => {
    // 1. Save to Table explains invalid project, dataset, and table names in reserved red error lines.
    expect(saveToTableFieldError('table', '')).toBeUndefined()
    expect(saveToTableFieldError('table', 'good name-1')).toBeUndefined()
    expect(saveToTableFieldError('table', '  ')).toBe('Enter a table name.')
    expect(saveToTableFieldError('table', 'bad name!')).toBe('Use only letters, digits, underscores, hyphens and spaces.')
    expect(saveToTableFieldError('table', 'é'.repeat(600))).toBe('This name is too long (at most 1,024 UTF-8 bytes).')
    expect(saveToTableFieldError('dataset', 'bad-dataset')).toBe('Use only letters, digits and underscores.')
    expect(saveToTableFieldError('project', 'BAD')).toBe('Use 6 to 30 lowercase letters, digits and hyphens.')
    expect(saveToTableFieldError('project', '6abcdef')).toBe('Start with a letter, and do not end with a hyphen.')
    await mount(createElement(SaveToTableDialogContent, {
      request: { connectionId: '00000000-0000-4000-8000-000000000001', defaultProject: 'varia-alpha', defaultDataset: 'sales', sourceLabel: 'Result 1', resultId: 1, generation: 1 },
      onClose: vi.fn(),
      api: { bigQueryCopyToTable: vi.fn(), bigQueryConnectionProjects: vi.fn(async () => ({ ok: true as const, value: { projects: [] } })), databases: vi.fn(async () => ({ ok: true as const, value: [] })) }
    }))
    const saveDialog = document.body.querySelector('.bq-save-table-dialog')!
    const saveLayoutBefore = [...saveDialog.querySelector('.property-grid')!.children].map(c => c.className)
    const tableInput = saveDialog.querySelector<HTMLInputElement>('input[placeholder="saved_results_2026"]')!
    await act(async () => { setInputValue(tableInput, 'bad name!') })
    expect(tableInput.getAttribute('aria-invalid')).toBe('true')
    const tableErrorEl = document.getElementById(tableInput.getAttribute('aria-describedby')!)!
    expect(tableErrorEl.getAttribute('data-tone')).toBe('error')
    expect(tableErrorEl.textContent).toContain('letters, digits')
    expect([...saveDialog.querySelector('.property-grid')!.children].map(c => c.className)).toEqual(saveLayoutBefore)

    // 2. Load Sample uses a reserved red error line under Rows and a 3-line reserved note so switching method or invalid input moves nothing.
    const sampleRequest = { tabId: 't1', key: 'k1', resultId: 1, generation: 1, name: 'Result 1', total: 5000, rowBytes: 100, freeBytes: 10_000_000 }
    const sampleSnap = { request: sampleRequest }
    const sampleDialog = { subscribe: () => () => {}, getSnapshot: () => sampleSnap, close: vi.fn(), accept: vi.fn(() => true) }
    const fakeWb = {
      sampleDialog,
      results: { currentEntry: () => undefined, loadSample: vi.fn(async () => undefined), announce: vi.fn() },
      bigQueryCost: { estimateRemote: vi.fn(async () => ({ bytesProcessed: 1024 * 1024 })) },
      settings: { get: () => 'both' }
    } as unknown as Workbench
    await mount(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(LoadSampleDialog) }))
    const lsDialog = document.body.querySelector('.load-sample-dialog')!
    const lsLayoutBefore = [...lsDialog.querySelector('.property-grid')!.children].map(c => c.className)
    const rowsInput = lsDialog.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!
    await act(async () => { setInputValue(rowsInput, '0') })
    expect(rowsInput.getAttribute('aria-invalid')).toBe('true')
    const rowsErrorEl = document.getElementById(rowsInput.getAttribute('aria-describedby')!)!
    expect(rowsErrorEl.getAttribute('data-tone')).toBe('error')
    expect(rowsErrorEl.textContent).toContain('Enter a number from 1 to 5,000.')
    expect([...lsDialog.querySelector('.property-grid')!.children].map(c => c.className)).toEqual(lsLayoutBefore)
    // More rows than the free memory holds: said in the same reserved line, and still allowed.
    sampleRequest.freeBytes = 1000
    await act(async () => { setInputValue(rowsInput, '4000') })
    expect(rowsInput.getAttribute('aria-invalid')).toBeNull()
    const tooLarge = document.getElementById(rowsInput.getAttribute('aria-describedby')!)!
    expect(tooLarge.textContent).toBe('Larger than the free memory, so it would stop early. Ask for fewer rows.')
    expect(tooLarge.parentElement).toBe(rowsErrorEl.parentElement)
    expect(rowsErrorEl.textContent).toBe('')
    expect([...lsDialog.querySelector('.property-grid')!.children].map(c => c.className)).toEqual(lsLayoutBefore)

    // 3. Time Travel's clone fields: the field at fault is red and points at the reason, the others are not.
    await mount(createElement(TimeTravelDialogContent, {
      request: { connectionId: '00000000-0000-4000-8000-000000000001', project: 'varia-alpha', dataset: 'sales', table: 'orders', initialMode: 'clone', maxTimeTravelHours: 168 },
      onClose: vi.fn()
    }))
    const ttDialog = document.body.querySelector('.bq-time-travel-dialog')!
    const cloneField = (label: string) => ttDialog.querySelector<HTMLInputElement>(`[id="${[...ttDialog.querySelectorAll('label')].find(l => l.textContent === label)!.htmlFor}"]`)!
    const cloneFields = ['Clone Project', 'Clone Dataset', 'Clone Table'].map(cloneField)
    const marks = () => cloneFields.map(field => field.getAttribute('aria-invalid'))
    const ttLayoutBefore = [...ttDialog.querySelector('.property-grid')!.children].map(c => c.className)
    expect(marks()).toEqual([null, null, null])
    for (const [index, bad, reason] of [[0, 'BAD', 'project ID'], [1, 'bad-set', 'dataset name'], [2, 'bad!', 'table name'], [2, 'orders', 'different from the source']] as const) {
      const good = cloneFields[index].value
      await act(async () => { setInputValue(cloneFields[index], bad) })
      expect(marks()).toEqual([0, 1, 2].map(at => at === index ? 'true' : null))
      const why = document.getElementById(cloneFields[index].getAttribute('aria-describedby')!)!
      expect(why.getAttribute('data-tone')).toBe('error')
      expect(why.textContent).toContain(reason)
      await act(async () => { setInputValue(cloneFields[index], good) })
      expect(marks()).toEqual([null, null, null])
      expect(cloneFields[index].getAttribute('aria-describedby')).toBeNull()
    }
    expect([...ttDialog.querySelector('.property-grid')!.children].map(c => c.className)).toEqual(ttLayoutBefore)
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/^\.bq-field-error \{ min-height: /m)
    expect(css).toMatch(/^\.load-sample-note \{ min-height: calc\(var\(--varia-size-xs\) \* 1\.6 \* 3\); \}/m)
  })
})

describe('Main-side ownership invariant for (resultId, generation) schemas (Should Fix 10)', () => {
  function objectKeysOf(schema: unknown): string[] {
    if (!schema || typeof schema !== 'object') return []
    const s = schema as { shape?: Record<string, unknown>; _def?: { innerType?: unknown; schema?: unknown; options?: unknown[] }; def?: { innerType?: unknown; schema?: unknown; options?: unknown[] } }
    if (s.shape && typeof s.shape === 'object') return Object.keys(s.shape)
    const def = s.def ?? s._def
    if (def?.innerType) return objectKeysOf(def.innerType)
    if (def?.schema) return objectKeysOf(def.schema)
    if (Array.isArray(def?.options)) return [...new Set(def.options.flatMap(objectKeysOf))]
    return []
  }

  it('ownership-checks EVERY IPC request schema carrying both resultId and generation', () => {
    const sample = { resultId: 7, generation: 2 }
    // Methods handled by remoteResultIds (results.remoteQuery / bigquery.dryRun), baselineRequestFor, or ownedBigQueryResultFor
    const coveredByRemote = new Set(['results.remoteQuery', 'bigquery.dryRun'])
    const carryingBoth: string[] = []
    for (const [method, schema] of Object.entries(requestSchemas)) {
      const keys = objectKeysOf(schema)
      if (keys.includes('resultId') && keys.includes('generation')) {
        carryingBoth.push(method)
        const checked = coveredByRemote.has(method)
          || baselineRequestFor(method, sample) !== undefined
          || ownedBigQueryResultFor(method, sample) !== undefined
        expect(checked, `${method} carries resultId + generation and must be ownership-checked in main`).toBe(true)
      }
    }
    expect(carryingBoth).toContain('bigquery.windowedProfile')
    expect(carryingBoth).toContain('bigquery.copyToTable')
    expect(ownedBigQueryResultFor('bigquery.windowedProfile', sample)).toEqual({ generation: 2, resultId: 7 })
    expect(ownedBigQueryResultFor('bigquery.copyToTable', sample)).toEqual({ generation: 2, resultId: 7 })
    expect(ownedBigQueryResultFor('bigquery.copyToTable', { jobId: 'j1' })).toBeUndefined()
  })
})
