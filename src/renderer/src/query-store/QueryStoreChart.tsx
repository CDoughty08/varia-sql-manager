import { useEffect, useMemo, useRef } from 'react'
import type { LiveUnit } from '../../../shared/live/catalog'
import { queryStoreMetricSpecs, type QueryStoreMetric } from '../../../shared/query-store/catalog'
import type { QueryStoreIntervalPointDto, QueryStorePlanDto } from '../../../shared/query-store/schema'
import { chartCategorical } from '../../../shared/theme/charts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { ChartView, chartLimits, type ChartSeries, type ChartWindow } from '../live/ChartView'
import { formatClock } from '../live/chart-format'
import { ChartLineSwatch, useForcedColors } from '../live/LiveChart'
import { MetricRing } from '../live/ring'
import Icon from '../Icon'
import ScrollStrip from '../kit/ScrollStrip'

export interface QueryStoreChartProps {
  readonly plans: readonly QueryStorePlanDto[]
  readonly intervals: readonly QueryStoreIntervalPointDto[]
  readonly asOf?: string
  readonly showDates?: boolean
  /** The query's answer is on its way: `plans` and `intervals` are the query's before it, dimmed and out of reach, or none yet. */
  readonly loading?: boolean
  /** The query's answer was never read and is not on its way, so nothing is known about its statistics. */
  readonly unread?: boolean
  readonly metric: QueryStoreMetric
  readonly selectedPlanId?: number
  readonly onSelectPlan: (planId: number) => void
}

/** Maps Query Store metric units onto ChartView's LiveUnit catalog.
 *  ChartView does not define a standalone KB/pages/DOP unit, so non-ms metrics use plain grouped 'count'
 *  numbers on the axis while the chart title carries the explicit unit (e.g. "Memory (KB)", "Logical Reads (pages)"). */
function chartUnitOf(metric: QueryStoreMetric): LiveUnit {
  switch (queryStoreMetricSpecs[metric].unit) {
    case 'ms': return 'ms'
    case 'kb':
    case 'pages':
    case 'dop':
    case 'count':
      return 'count'
  }
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const clockMinutes = (time: number) => formatClock(time).slice(0, 5)
function datedTime(time: number): string {
  const date = new Date(time)
  return `${months[date.getMonth()]} ${date.getDate()} ${clockMinutes(time)}`
}
const differentDates = (a: number, b: number) => new Date(a).toDateString() !== new Date(b).toDateString()
const differentOffsets = (a: number, b: number) => new Date(a).getTimezoneOffset() !== new Date(b).getTimezoneOffset()
function offset(time: number): string {
  const minutes = -new Date(time).getTimezoneOffset()
  return ` UTC${minutes < 0 ? '-' : '+'}${Math.floor(Math.abs(minutes) / 60)}${minutes % 60 ? ':' + String(Math.abs(minutes % 60)).padStart(2, '0') : ''}`
}

/** Builds a bounded MetricRing + ChartSeries[] for imperative ChartView rendering of Query Store plan intervals. */
export function buildQueryStoreChartData(
  plans: readonly QueryStorePlanDto[],
  intervals: readonly QueryStoreIntervalPointDto[],
  metric: QueryStoreMetric,
  asOf?: string,
  showDates = false
): {
  readonly ring: MetricRing | undefined
  readonly series: readonly ChartSeries[]
  readonly spanMs: number
  readonly endTime: number
  readonly formatAxis?: (time: number) => string
  readonly formatSample?: (time: number) => string
  readonly unit: LiveUnit
} {
  const unit = chartUnitOf(metric)
  const limitedPlans = plans.slice(0, chartLimits.series)
  if (limitedPlans.length === 0 || intervals.length === 0) {
    return { ring: undefined, series: [], spanMs: 60_000, endTime: Date.now(), unit }
  }

  const planIndex = new Map<number, number>(limitedPlans.map((p, i) => [p.planId, i]))
  const byTime = new Map<number, (number | null)[]>()
  const intervalEnds = new Map<number, number>()
  const serverTime = asOf ? Date.parse(asOf) : NaN
  const observed = Number.isFinite(serverTime) ? serverTime : Date.now()

  for (const pt of intervals) {
    const idx = planIndex.get(pt.planId)
    if (idx === undefined) continue
    const parsed = Date.parse(pt.startTime), end = Date.parse(pt.endTime)
    if (!Number.isFinite(parsed) || !Number.isFinite(end) || end <= parsed || parsed > observed) continue
    let bucket = byTime.get(parsed)
    if (!bucket) {
      bucket = Array.from({ length: limitedPlans.length }, () => null)
      byTime.set(parsed, bucket)
      intervalEnds.set(parsed, end)
    }
    bucket[idx] = pt.metricValue
  }

  const timestamps = [...byTime.keys()].sort((a, b) => a - b)
  if (timestamps.length === 0) {
    return { ring: undefined, series: [], spanMs: 60_000, endTime: Date.now(), unit }
  }

  const ring = new MetricRing(Math.max(2, timestamps.length), limitedPlans.length)
  for (const ts of timestamps) ring.push(ts, byTime.get(ts)!)
  // Draw one interval across its actual duration, stopping at the server's sample time while it is open.
  if (timestamps.length === 1) {
    const only = timestamps[0]
    const until = Math.min(intervalEnds.get(only)!, observed)
    if (until > only) ring.push(until, byTime.get(only)!)
  }

  const series: ChartSeries[] = limitedPlans.map((plan, index) => ({
    index,
    label: `Plan #${plan.planId}${plan.isForcedPlan ? ' (Forced)' : ''}`,
    color: chartCategorical[index % chartCategorical.length],
    style: limitedPlans.length === 1 ? 'area' : 'line'
  }))

  const first = ring.time(0)
  const last = ring.lastTime!
  // The local 01:00 can occur twice when daylight saving time ends.
  const offsetChange = differentOffsets(first, last)
  const formatAxis = offsetChange ? (time: number) => datedTime(time) + offset(time)
    : showDates || differentDates(first, last) ? datedTime : undefined
  const formatSample = (time: number) => {
    const start = timestamps.length === 1 ? first : time
    const end = intervalEnds.get(start)
    if (end === undefined) return datedTime(start)
    const showOffset = offsetChange || differentOffsets(start, end)
    const until = differentDates(start, end) ? datedTime(end) : clockMinutes(end)
    return showOffset ? `${datedTime(start)}${offset(start)}–${until}${offset(end)}` : `${datedTime(start)}–${until}`
  }
  return { ring, series, spanMs: Math.max(1, last - first), endTime: last, unit, formatAxis, formatSample }
}

/** Plan timeline / interval chart rendered exclusively through Varia's imperative ChartView. */
export default function QueryStoreChart({ plans, intervals, asOf, showDates, loading = false, unread = false, metric, selectedPlanId, onSelectPlan }: QueryStoreChartProps) {
  const { theme } = useWorkbench()
  const themeState = useServiceSnapshot(theme)
  const forced = useForcedColors()
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const chartRef = useRef<ChartView | undefined>(undefined)

  const chartData = useMemo(() => buildQueryStoreChartData(plans, intervals, metric, asOf, showDates), [plans, intervals, metric, asOf, showDates])
  const chartWindow: ChartWindow = { spanMs: chartData.spanMs, end: chartData.endTime, formatAxis: chartData.formatAxis, formatSample: chartData.formatSample }
  const ringRef = useRef<MetricRing | undefined>(chartData.ring)
  ringRef.current = chartData.ring

  const title = `${queryStoreMetricSpecs[metric].label} by Plan over Time`

  useEffect(() => {
    const canvas = canvasRef.current
    const root = rootRef.current
    if (!canvas || !root) return
    const view = new ChartView({
      canvas,
      root,
      ring: () => ringRef.current,
      title,
      series: chartData.series,
      scale: { unit: chartData.unit },
      window: chartWindow,
      colors: themeState.active.colors,
      current: false,
      labels: 'axes',
      surface: 'panel.background'
    })
    chartRef.current = view
    return () => {
      view.dispose()
      chartRef.current = undefined
    }
  }, [])

  useEffect(() => {
    const view = chartRef.current
    if (!view) return
    view.setTheme(themeState.active.colors)
  }, [themeState.active.colors])

  useEffect(() => {
    const view = chartRef.current
    if (!view) return
    view.setTitle(title)
    view.setSeries(chartData.series, { unit: chartData.unit })
    view.setWindow(chartWindow)
    view.ringChanged()
  }, [chartData, title])

  return (
    <div className="qs-chart-panel" data-qs-chart="" data-previous={loading && plans.length > 0 ? '' : undefined} inert={loading}>
      <ScrollStrip className="qs-chart-header" label="Plan timeline" role="group">
        <span className="qs-chart-title">{title}</span>
        <div className="qs-chart-legend" role="group" aria-label="Query Store plans">
          {plans.slice(0, chartLimits.series).map((plan, index) => {
            const colorKey = chartCategorical[index % chartCategorical.length]
            const swatch = themeState.active.colors[colorKey]
            const active = plan.planId === selectedPlanId
            return (
              <button
                key={plan.planId}
                type="button"
                className={`qs-plan-legend-pill${active ? ' is-selected' : ''}${plan.isForcedPlan ? ' is-forced' : ''}`}
                aria-pressed={active}
                onClick={() => onSelectPlan(plan.planId)}
                title={`Plan #${plan.planId}${plan.isForcedPlan ? ' (Forced)' : ''} · ${plan.executions.toLocaleString()} executions · Avg ${plan.avgDurationMs.toFixed(2)} ms`}
              >
                {/* The chart tells its lines apart by dashes under forced colours, so the key shows the dash. */}
                {forced
                  ? <ChartLineSwatch at={index} />
                  : <span className="qs-legend-swatch" style={{ backgroundColor: swatch }} aria-hidden="true" />}
                <span>Plan #{plan.planId}</span>
                {plan.isForcedPlan && <Icon name="pass" />}
                {plan.isForcedPlan && <span className="qs-forced-tag">Forced</span>}
              </button>
            )
          })}
        </div>
      </ScrollStrip>
      <div className="qs-chart-stage" ref={rootRef}>
        <canvas
          ref={canvasRef}
          className="qs-chart-canvas"
          tabIndex={0}
          aria-label={title}
          onKeyDown={event => {
            if (chartRef.current?.key(event.nativeEvent)) event.preventDefault()
          }}
        />
        {!chartData.ring && (
          <div className="qs-chart-empty" aria-live="polite">
            {loading ? 'Loading the plan timeline…' : unread ? 'The plan timeline was not loaded. Refresh to try again.' : 'No interval statistics recorded for this query in the selected time window.'}
          </div>
        )}
      </div>
    </div>
  )
}
