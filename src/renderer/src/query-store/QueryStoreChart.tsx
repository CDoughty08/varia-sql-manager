import { useEffect, useMemo, useRef } from 'react'
import type { LiveUnit } from '../../../shared/live/catalog'
import { queryStoreMetricSpecs, type QueryStoreMetric } from '../../../shared/query-store/catalog'
import type { QueryStoreIntervalPointDto, QueryStorePlanDto } from '../../../shared/query-store/schema'
import { chartCategorical } from '../../../shared/theme/charts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { ChartView, chartLimits, type ChartSeries } from '../live/ChartView'
import { ChartLineSwatch, useForcedColors } from '../live/LiveChart'
import { MetricRing } from '../live/ring'
import Icon from '../Icon'
import ScrollStrip from '../kit/ScrollStrip'

export interface QueryStoreChartProps {
  readonly plans: readonly QueryStorePlanDto[]
  readonly intervals: readonly QueryStoreIntervalPointDto[]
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

/** Builds a bounded MetricRing + ChartSeries[] for imperative ChartView rendering of Query Store plan intervals. */
export function buildQueryStoreChartData(
  plans: readonly QueryStorePlanDto[],
  intervals: readonly QueryStoreIntervalPointDto[],
  metric: QueryStoreMetric
): {
  readonly ring: MetricRing | undefined
  readonly series: readonly ChartSeries[]
  readonly spanMs: number
  readonly endTime: number
  readonly unit: LiveUnit
} {
  const unit = chartUnitOf(metric)
  const limitedPlans = plans.slice(0, chartLimits.series)
  if (limitedPlans.length === 0 || intervals.length === 0) {
    return { ring: undefined, series: [], spanMs: 60_000, endTime: Date.now(), unit }
  }

  const planIndex = new Map<number, number>(limitedPlans.map((p, i) => [p.planId, i]))
  const byTime = new Map<number, (number | null)[]>()

  for (const pt of intervals) {
    const idx = planIndex.get(pt.planId)
    if (idx === undefined) continue
    const parsed = Date.parse(pt.endTime || pt.startTime)
    if (!Number.isFinite(parsed)) continue
    let bucket = byTime.get(parsed)
    if (!bucket) {
      bucket = Array.from({ length: limitedPlans.length }, () => null)
      byTime.set(parsed, bucket)
    }
    bucket[idx] = pt.metricValue
  }

  const timestamps = [...byTime.keys()].sort((a, b) => a - b)
  if (timestamps.length === 0) {
    return { ring: undefined, series: [], spanMs: 60_000, endTime: Date.now(), unit }
  }

  // ChartView requires at least 2 timestamps to plot a span; pad a 1-interval anchor if only 1 bucket exists.
  const ring = new MetricRing(Math.max(2, timestamps.length + (timestamps.length === 1 ? 1 : 0)), limitedPlans.length)
  if (timestamps.length === 1) {
    const only = timestamps[0]
    const vals = byTime.get(only)!
    ring.push(only - 60_000, vals)
    ring.push(only, vals)
  } else {
    for (const ts of timestamps) ring.push(ts, byTime.get(ts)!)
  }

  const series: ChartSeries[] = limitedPlans.map((plan, index) => ({
    index,
    label: `Plan #${plan.planId}${plan.isForcedPlan ? ' (Forced)' : ''}`,
    color: chartCategorical[index % chartCategorical.length],
    style: limitedPlans.length === 1 ? 'area' : 'line'
  }))

  const first = ring.time(0)
  const last = ring.lastTime ?? Date.now()
  const spanMs = Math.max(60_000, last - first)
  return { ring, series, spanMs, endTime: last, unit }
}

/** Plan timeline / interval chart rendered exclusively through Varia's imperative ChartView. */
export default function QueryStoreChart({ plans, intervals, loading = false, unread = false, metric, selectedPlanId, onSelectPlan }: QueryStoreChartProps) {
  const { theme } = useWorkbench()
  const themeState = useServiceSnapshot(theme)
  const forced = useForcedColors()
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const chartRef = useRef<ChartView | undefined>(undefined)

  const chartData = useMemo(() => buildQueryStoreChartData(plans, intervals, metric), [plans, intervals, metric])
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
      window: { spanMs: chartData.spanMs, end: chartData.endTime },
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
    view.setWindow({ spanMs: chartData.spanMs, end: chartData.endTime })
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
