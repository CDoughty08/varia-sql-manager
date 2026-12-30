// Interactive BigQuery Query Plan viewer: Pixi Stage DAG canvas + docked ChartView Slot Timeline + right-hand steps[]
// inspector + multi-statement SCRIPT child-job switcher. Used in both Query Output ("Execution plan" tab) and Job History.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { formatBytes, formatSlotTime } from '../../../shared/bigquery/cost'
import { jobHistoryStateLabels } from '../../../shared/bigquery/history'
import {
  formatPlanCount, formatPlanMs, stageBadges, stagePhaseShares,
  type BigQueryJobPlan, type BigQueryPlanStage, type BigQueryTimelineSample
} from '../../../shared/bigquery/plan'
import type { VariaApi } from '../../../shared/contracts'
import { cssVariable } from '../../../shared/theme/registry'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import Icon from '../Icon'
import { ZoomControls, ZoomStore } from '../kit/GraphZoom'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { ChartView, type ChartSeries } from '../live/ChartView'
import { useForcedColors } from '../live/LiveChart'
import { BigQueryPlanCanvas, bigQueryPlanCanvasColors, type BigQueryPlanCanvasColors } from './BigQueryPlanCanvas'
import {
  bigQueryPlanCacheKey, bigQueryPlanCacheLimits, clearBigQueryPlanCache, clearBigQueryPlanCacheForConnection,
  estimateBigQueryPlanBytes, getBigQueryPlanCacheBytes, getBigQueryPlanCacheCount, readBigQueryPlanCache, writeBigQueryPlanCache
} from './BigQueryPlanCache'
import { buildTimelineRing, layoutBigQueryPlan } from './BigQueryPlanLayout'

export {
  bigQueryPlanCacheLimits, clearBigQueryPlanCache, clearBigQueryPlanCacheForConnection,
  estimateBigQueryPlanBytes, getBigQueryPlanCacheBytes, getBigQueryPlanCacheCount
}

export const statementPlanHelp = 'Use the BigQuery plan link on the original query to look for stages again.'

export interface BigQueryPlanViewerProps {
  readonly connectionId?: string
  readonly jobId: string
  readonly location?: string
  readonly allUsers?: boolean
  /** Optional preloaded plan (used by tests/snapshots or cached callers). */
  readonly initialPlan?: BigQueryJobPlan
  /** Optional API override for tests; defaults to window.varia. */
  readonly api?: Pick<VariaApi, 'bigQueryJobPlan'>
}

const fallbackColors: BigQueryPlanCanvasColors = bigQueryPlanCanvasColors(resolveBuiltin('dark').colors)
const fallbackPalette = resolveBuiltin('dark').colors

// Pending and completed units take the two series colors the phases above the chart leave free (theme/charts.ts).
const [activeColor, pendingColor, completedColor] = ['charts.blue', 'charts.yellow', 'charts.gray'] as const
export const timelineSeries: readonly ChartSeries[] = [
  { index: 0, label: 'Active units', color: activeColor, style: 'area' },
  { index: 1, label: 'Pending units', color: pendingColor, style: 'line' },
  { index: 2, label: 'Completed units', color: completedColor, style: 'line' }
]
/** The statistics double as the chart's key while the chart shows. */
const LineKey = ({ index }: { readonly index: number }) => <i className="bq-timeline-key" style={{ background: `var(${cssVariable(timelineSeries[index].color)})` }} aria-hidden="true" />

/** Docked ChartView Slot Timeline rendering BigQuery's timeline[] samples over elapsed time. */
function SlotTimelineDock({ timeline, totalSlotMs }: { readonly timeline: readonly BigQueryTimelineSample[]; readonly totalSlotMs?: number }) {
  const workbench = useOptionalWorkbench()
  const themeService = workbench?.theme
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const chartRef = useRef<ChartView | null>(null)
  const dockRef = useRef<HTMLElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [compact, setCompact] = useState(false)
  const [override, setOverride] = useState<boolean>()
  const collapsed = override ?? compact

  useLayoutEffect(() => {
    const pane = dockRef.current?.parentElement
    if (!pane) return
    // Leave space for the stage graph, the 132 px chart and up to two lines of statistics.
    const measure = () => {
      const short = pane.clientHeight < 360
      const canvas = canvasRef.current
      // Automatic collapse removes the canvas. Keep keyboard focus on its disclosure button.
      if (short && override === undefined && canvas && canvas.ownerDocument.activeElement === canvas) {
        toggleRef.current?.focus({ preventScroll: true })
      }
      setCompact(short)
    }
    measure()
    const observer = observeResize([pane], measure)
    return () => observer.dispose()
  }, [timeline.length > 0, override])

  useLayoutEffect(() => {
    const dock = dockRef.current, pane = dock?.parentElement
    if (!dock || !pane || override !== false) return
    // In short panes reveal the chart without scrolling any surrounding editor or hiding its toggle.
    pane.scrollTop += Math.min(dock.getBoundingClientRect().top - pane.getBoundingClientRect().top,
      Math.max(0, dock.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom))
  }, [override, compact])

  const built = useMemo(() => buildTimelineRing(timeline), [timeline])
  const [palette, setPalette] = useState(() => themeService?.getSnapshot?.().active.colors ?? fallbackPalette)
  useEffect(() => {
    if (!themeService?.subscribe || !themeService?.getSnapshot) return
    const sync = () => setPalette(themeService.getSnapshot().active.colors)
    sync()
    return themeService.subscribe(sync)
  }, [themeService])

  useEffect(() => {
    if (collapsed || !timeline.length || !rootRef.current || !canvasRef.current) return
    const view = new ChartView({
      canvas: canvasRef.current,
      root: rootRef.current,
      ring: () => built.ring,
      title: 'BigQuery Slot Timeline',
      series: timelineSeries,
      scale: { unit: 'count', min: 0, max: 'auto' },
      window: { spanMs: built.spanMs, end: built.endMs },
      colors: palette,
      current: false,
      elapsed: true,
      labels: 'axes',
      surface: 'panel.background'
    })
    chartRef.current = view
    view.invalidate()
    return () => { chartRef.current = null; view.dispose() }
  }, [collapsed, timeline.length, built, palette])

  if (!timeline.length) return null

  // In a short pane the wrapped key can fill the entire viewport above a manually opened chart.
  const keyBelow = compact && !collapsed
  const stats = <div className="bq-plan-timeline-stats">
    <span>{!collapsed && <LineKey index={0} />}Peak active: <strong>{formatPlanCount(built.peakActive)}</strong></span>
    <span>{!collapsed && <LineKey index={1} />}Peak pending: <strong>{formatPlanCount(built.peakPending)}</strong></span>
    <span>{!collapsed && <LineKey index={2} />}Completed: <strong>{formatPlanCount(built.maxCompleted)}</strong></span>
    <span>Slot time: <strong>{formatSlotTime(totalSlotMs ?? built.maxSlotMs)}</strong></span>
    <span>Last sample: <strong>{formatPlanMs(built.lastSampleMs)}</strong></span>
  </div>
  return <section ref={dockRef} className="bq-plan-timeline" aria-label="Slot timeline" data-collapsed={collapsed || undefined}>
    <div className="bq-plan-timeline-head">
      <button ref={toggleRef} type="button" className="bq-plan-timeline-toggle" aria-expanded={!collapsed} onClick={() => setOverride(!collapsed)}>
        <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
        <strong>Slot Timeline</strong>
      </button>
      {!keyBelow && stats}
    </div>
    {!collapsed && <div className="bq-plan-timeline-chart" ref={rootRef}>
      <canvas ref={canvasRef} className="bq-plan-timeline-canvas" aria-label="Slot timeline chart" tabIndex={0}
        onKeyDown={event => {
          if (chartRef.current?.key(event.nativeEvent)) event.preventDefault()
        }} />
    </div>}
    {keyBelow && stats}
  </section>
}

/** Right-hand steps[] & timing inspector for the selected BigQuery stage. */
function StageInspector({ stage, stageMap, onJumpStage }: {
  readonly stage: BigQueryPlanStage | undefined
  readonly stageMap: ReadonlyMap<string, BigQueryPlanStage>
  readonly onJumpStage: (stageId: string) => void
}) {
  if (!stage) {
    return <aside className="bq-plan-inspector" aria-label="Stage inspector">
      <EmptyState icon="list-tree" title="No stage selected" detail="Select a stage on the canvas to see its timing, shuffle and steps." />
    </aside>
  }

  const badges = stageBadges(stage)
  const shares = stagePhaseShares(stage)
  const pct = (value?: number) => value === undefined ? '—' : `${Math.round(value * 100)}%`
  const timingRows: readonly [string, number | undefined, number | undefined, number | undefined, number | undefined, string][] = [
    ['Wait', stage.waitMsAvg, stage.waitMsMax, stage.waitRatioAvg, stage.waitRatioMax, 'wait'],
    ['Read', stage.readMsAvg, stage.readMsMax, stage.readRatioAvg, stage.readRatioMax, 'read'],
    ['Compute', stage.computeMsAvg, stage.computeMsMax, stage.computeRatioAvg, stage.computeRatioMax, 'compute'],
    ['Write', stage.writeMsAvg, stage.writeMsMax, stage.writeRatioAvg, stage.writeRatioMax, 'write']
  ]

  return <aside className="bq-plan-inspector" aria-label="Stage inspector">
    <div className="bq-plan-inspector-head">
      <strong>{stage.name}</strong>
      {stage.status && <span className="bq-plan-status-tag">{stage.status}</span>}
    </div>
    <div className="bq-plan-inspector-body">
      {badges.length > 0 && <div className="bq-plan-badges" role="list" aria-label="Stage diagnostics">
        {badges.map(badge => <div key={badge.kind} className={`bq-plan-badge bq-plan-badge-${badge.kind}`} role="listitem" title={badge.detail}>
          <strong>{badge.label}</strong>
          <span>{badge.detail}</span>
        </div>)}
      </div>}

      <div className="bq-plan-section">
        <h4>Metrics</h4>
        <dl className="bq-plan-facts">
          <div><dt>Slot time</dt><dd>{stage.slotMs !== undefined ? formatSlotTime(stage.slotMs) : '—'}</dd></div>
          <div><dt>Records read</dt><dd>{formatPlanCount(stage.recordsRead)}</dd></div>
          <div><dt>Records written</dt><dd>{formatPlanCount(stage.recordsWritten)}</dd></div>
          <div><dt>Shuffle output</dt><dd>{stage.shuffleOutputBytes !== undefined ? formatBytes(stage.shuffleOutputBytes) : '—'}</dd></div>
          <div><dt>Shuffle spilled</dt><dd data-spilled={(stage.shuffleOutputBytesSpilled ?? 0) > 0 || undefined}>{stage.shuffleOutputBytesSpilled !== undefined ? formatBytes(stage.shuffleOutputBytesSpilled) : '0 B'}</dd></div>
          <div><dt>Parallel inputs</dt><dd>{stage.completedParallelInputs !== undefined && stage.parallelInputs !== undefined ? `${stage.completedParallelInputs} / ${stage.parallelInputs}` : stage.parallelInputs ?? '—'}</dd></div>
        </dl>
      </div>

      {shares.hasData && <div className="bq-plan-section">
        <h4>Phase Breakdown</h4>
        <div className="bq-plan-phase-bar" aria-hidden="true">
          {shares.wait > 0 && <i className="phase-wait" style={{ width: `${shares.wait * 100}%` }} />}
          {shares.read > 0 && <i className="phase-read" style={{ width: `${shares.read * 100}%` }} />}
          {shares.compute > 0 && <i className="phase-compute" style={{ width: `${shares.compute * 100}%` }} />}
          {shares.write > 0 && <i className="phase-write" style={{ width: `${shares.write * 100}%` }} />}
        </div>
        <table className="bq-plan-timing-table">
          <thead>
            <tr><th>Phase</th><th>Avg</th><th>Max</th><th>Ratio (Avg/Max)</th></tr>
          </thead>
          <tbody>
            {timingRows.map(([label, avgMs, maxMs, rAvg, rMax, cls]) => (
              <tr key={label}>
                <td><span className={`bq-phase-dot phase-${cls}`} />{label}</td>
                <td>{formatPlanMs(avgMs)}</td>
                <td>{formatPlanMs(maxMs)}</td>
                <td>{pct(rAvg)} / {pct(rMax)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}

      {stage.inputStages.length > 0 && <div className="bq-plan-section">
        <h4>Input Stages</h4>
        <div className="bq-plan-input-chips">
          {stage.inputStages.map(inputId => {
            const target = stageMap.get(inputId)
            return <button key={inputId} type="button" className="bq-plan-input-chip" onClick={() => onJumpStage(inputId)}>
              {target ? target.name : `Stage ${inputId}`}
            </button>
          })}
        </div>
      </div>}

      <div className="bq-plan-section">
        <h4>Steps ({stage.steps.length}{stage.stepsTruncated ? '+' : ''})</h4>
        {stage.steps.length === 0 ? <p className="bq-plan-muted">No steps reported for this stage.</p> : (
          <ol className="bq-plan-steps">
            {stage.steps.map((step, idx) => (
              <li key={`${step.kind}-${idx}`} className="bq-plan-step">
                <div className="bq-plan-step-kind">{step.kind}</div>
                {step.substeps.length > 0 && <ul className="bq-plan-substeps">
                  {step.substeps.map((sub, sIdx) => <li key={sIdx}><code>{sub}</code></li>)}
                </ul>}
                {step.substepsTruncated && <div className="bq-plan-muted">Additional substeps truncated.</div>}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  </aside>
}

export default function BigQueryPlanViewer({ connectionId, jobId, location, allUsers, initialPlan, api: apiOverride }: BigQueryPlanViewerProps) {
  const workbench = useOptionalWorkbench()
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)
  const themeService = workbench?.theme

  const rootKey = `${jobId}|${location ?? ''}`
  const [selectedChild, setSelectedChild] = useState<{ readonly rootKey: string; readonly jobId: string; readonly location?: string } | undefined>(undefined)
  const [parentScript, setParentScript] = useState<{ readonly rootKey: string; readonly plan: BigQueryJobPlan } | undefined>(undefined)
  const initialCached = !initialPlan && connectionId ? readBigQueryPlanCache(bigQueryPlanCacheKey(connectionId, jobId, location, allUsers)) : undefined
  const [plan, setPlan] = useState<BigQueryJobPlan | undefined>(initialPlan ?? initialCached)
  const [loading, setLoading] = useState(!initialPlan && !initialCached)
  const [error, setError] = useState<string | undefined>(undefined)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [selectedStageId, setSelectedStageId] = useState<string>(() => (initialPlan ?? initialCached)?.stages[0]?.id ?? '')
  const [webglFailed, setWebglFailed] = useState(false)
  const requestTokenRef = useRef(0)
  const lastReloadSeqRef = useRef(0)

  const activeJob = selectedChild && selectedChild.rootKey === rootKey
    ? { jobId: selectedChild.jobId, location: selectedChild.location }
    : { jobId, location }
  const parentScriptPlan = parentScript?.rootKey === rootKey ? parentScript.plan : undefined

  // Fetch on-demand query plan via bigquery.jobs.plan with a monotone request token.
  useEffect(() => {
    const token = ++requestTokenRef.current
    const forceReload = reloadSeq !== lastReloadSeqRef.current
    lastReloadSeqRef.current = reloadSeq
    if (initialPlan && activeJob.jobId === jobId && !forceReload) {
      setPlan(initialPlan)
      setLoading(false)
      setError(undefined)
      setSelectedStageId(current => initialPlan.stages.some(s => s.id === current) ? current : (initialPlan.stages[0]?.id ?? ''))
      if (initialPlan.childJobs && initialPlan.childJobs.length > 0) {
        setParentScript({ rootKey, plan: initialPlan })
      }
      return
    }
    if (!connectionId || !api?.bigQueryJobPlan) {
      setPlan(undefined)
      setLoading(false)
      setError('Connect to BigQuery to load this job\'s execution plan.')
      return
    }
    const cacheKey = bigQueryPlanCacheKey(connectionId, activeJob.jobId, activeJob.location, allUsers)
    if (!forceReload) {
      const cached = readBigQueryPlanCache(cacheKey)
      if (cached) {
        setPlan(cached)
        setLoading(false)
        setError(undefined)
        if (activeJob.jobId === jobId && cached.childJobs && cached.childJobs.length > 0) {
          setParentScript({ rootKey, plan: cached })
        }
        setSelectedStageId(current => cached.stages.some(s => s.id === current) ? current : (cached.stages[0]?.id ?? ''))
        return
      }
    }
    setPlan(current => current?.jobId === activeJob.jobId ? current : undefined)
    setLoading(true)
    setError(undefined)
    void api.bigQueryJobPlan({
      connectionId,
      jobId: activeJob.jobId,
      ...activeJob.location ? { location: activeJob.location } : {},
      ...allUsers ? { allUsers: true } : {}
    }).then(res => {
      if (token !== requestTokenRef.current) return
      setLoading(false)
      if (!res.ok) {
        setError(res.error)
        return
      }
      writeBigQueryPlanCache(cacheKey, connectionId, res.value)
      setPlan(res.value)
      if (activeJob.jobId === jobId && res.value.childJobs && res.value.childJobs.length > 0) {
        setParentScript({ rootKey, plan: res.value })
      }
      setSelectedStageId(current => res.value.stages.some(s => s.id === current) ? current : (res.value.stages[0]?.id ?? ''))
    }, (err: unknown) => {
      if (token !== requestTokenRef.current) return
      setLoading(false)
      setError(err instanceof Error ? err.message : 'Failed to load BigQuery query plan.')
    })
    return () => { requestTokenRef.current++ }
  }, [api, connectionId, activeJob.jobId, activeJob.location, allUsers, initialPlan, jobId, rootKey, reloadSeq])

  const [canvasColors, setCanvasColors] = useState<BigQueryPlanCanvasColors>(() =>
    themeService?.getSnapshot ? bigQueryPlanCanvasColors(themeService.getSnapshot().active.colors) : fallbackColors
  )
  useEffect(() => {
    if (!themeService?.subscribe || !themeService?.getSnapshot) return
    const sync = () => setCanvasColors(bigQueryPlanCanvasColors(themeService.getSnapshot().active.colors))
    sync()
    return themeService.subscribe(sync)
  }, [themeService])

  const activePlan = plan?.jobId === activeJob.jobId ? plan : undefined
  const stages = activePlan?.stages ?? []
  const layout = useMemo(() => layoutBigQueryPlan(stages), [stages])
  const stageMap = useMemo(() => new Map(stages.map(s => [s.id, s])), [stages])
  const selectedStage = stageMap.get(selectedStageId) ?? stages[0]

  const zoomStoreRef = useRef<ZoomStore | null>(null)
  if (!zoomStoreRef.current) zoomStoreRef.current = new ZoomStore()
  const zoomStore = zoomStoreRef.current

  const viewerRootRef = useRef<HTMLDivElement>(null)
  const canvasHostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<BigQueryPlanCanvas | null>(null)
  const layoutRef = useRef(layout)
  const colorsRef = useRef(canvasColors)
  const selectedRef = useRef(selectedStageId)
  layoutRef.current = layout
  colorsRef.current = canvasColors
  selectedRef.current = selectedStageId

  // A contrast theme replaces the graph's colors, so the stages then show as the list that stands in for it without WebGL.
  const forced = useForcedColors(), listed = webglFailed || forced
  const showCanvas = !loading && !error && !listed && stages.length > 0
  const childJobs = parentScriptPlan?.childJobs ?? activePlan?.childJobs ?? []

  // The graph and the list replace each other when a contrast theme goes on or off. Focus inside the one that goes waits on
  // the viewer, and the effect below hands it to the other. Their keys keep them two elements: in a reused one the stages
  // would be gone before its ref is.
  const stagesRef = useCallback((element: HTMLDivElement | null) => () => {
    if (element?.contains(element.ownerDocument.activeElement)) viewerRootRef.current?.focus({ preventScroll: true })
  }, [])
  const listHostRef = useRef<HTMLDivElement>(null)
  const listRef = useCallback((element: HTMLDivElement | null) => {
    const left = stagesRef(element)
    listHostRef.current = element
    return () => { left(); listHostRef.current = null }
  }, [stagesRef])
  const graphRef = useCallback((element: HTMLDivElement | null) => {
    const left = stagesRef(element)
    canvasHostRef.current = element
    return () => { left(); canvasHostRef.current = null }
  }, [stagesRef])

  // Hand focus from the focusable viewer container to the interactive canvas / script chooser / fallback card
  // once the initial fetch, retry, or child selection settles (or falls back to the non-WebGL listbox) so
  // keyboard navigation works immediately without stealing focus if the user moved away mid-load.
  // Declared BEFORE the canvas-creation effect so a synchronous WebGL failed() callback sees the focused canvas host
  // and moves focus back to viewerRootRef before setWebglFailed triggers the fallback render.
  useEffect(() => {
    if (error || loading || !activePlan) return
    const root = viewerRootRef.current
    if (!root || root.ownerDocument.activeElement !== root) return
    const target = canvasHostRef.current
      ?? root.querySelector<HTMLElement>('.bq-plan-script-chooser button, .bq-plan-fallback-card.selected')
    target?.focus()
  }, [loading, error, activePlan, activeJob.jobId, listed, stages.length, childJobs.length])

  useEffect(() => {
    const root = canvasHostRef.current
    if (!showCanvas || !root) return
    const canvas = new BigQueryPlanCanvas({
      root,
      layout: layoutRef.current,
      colors: colorsRef.current,
      selectedId: selectedRef.current,
      select: id => setSelectedStageId(id),
      cameraChanged: cam => zoomStore.set(cam.scale),
      failed: () => {
        const viewer = viewerRootRef.current
        const active = viewer?.ownerDocument.activeElement
        if (viewer && (active === viewer || active === root)) {
          viewer.focus()
        }
        setWebglFailed(true)
      }
    })
    canvasRef.current = canvas
    return () => {
      canvas.dispose()
      if (canvasRef.current === canvas) canvasRef.current = null
    }
  }, [showCanvas, zoomStore])

  useEffect(() => {
    canvasRef.current?.setLayout(layout, selectedRef.current)
  }, [layout])

  useEffect(() => {
    canvasRef.current?.setColors(canvasColors)
  }, [canvasColors])

  useEffect(() => {
    if (selectedStageId) canvasRef.current?.select(selectedStageId, false)
  }, [selectedStageId])

  const jumpToStage = useCallback((id: string) => {
    setSelectedStageId(id)
    canvasRef.current?.select(id, true)
  }, [])

  // The graph brings a stage into view when a link of the inspector or a key selects it; so does the list, also when it
  // takes the graph's place.
  const selectedId = selectedStage?.id
  useEffect(() => {
    listHostRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedId, listed, loading, activePlan])
  // The list has the graph's arrow keys, and one tab stop as the graph has.
  const listKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const at = stages.findIndex(stage => stage.id === selectedId), { key } = event
    const next = key === 'ArrowRight' || key === 'ArrowDown' ? (at + 1) % stages.length
      : key === 'ArrowLeft' || key === 'ArrowUp' ? (at - 1 + stages.length) % stages.length
        : key === 'Home' ? 0 : key === 'End' ? stages.length - 1 : undefined
    if (next === undefined) return
    event.preventDefault()
    setSelectedStageId(stages[next].id)
    event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')[next].focus()
  }

  const phaseColors = {
    '--bq-phase-wait': canvasColors.phaseWait,
    '--bq-phase-read': canvasColors.phaseRead,
    '--bq-phase-compute': canvasColors.phaseCompute,
    '--bq-phase-write': canvasColors.phaseWrite
  } as CSSProperties
  return <div ref={viewerRootRef} className="bq-plan-viewer" style={phaseColors} data-testid="bq-plan-viewer" tabIndex={-1}>
    <div className="bq-plan-toolbar" role="toolbar" aria-label="BigQuery query plan toolbar">
      <div className="bq-plan-summary">
        <span className="bq-plan-job-id" title={activeJob.jobId}>{activePlan?.statementType ?? 'QUERY'} · <code>{activeJob.jobId}</code></span>
        {activePlan?.totalSlotMs !== undefined && <span className="bq-plan-metric">Slot time: <strong>{formatSlotTime(activePlan.totalSlotMs)}</strong></span>}
        {activePlan?.totalBytesProcessed !== undefined && <span className="bq-plan-metric">Processed: <strong>{formatBytes(activePlan.totalBytesProcessed)}</strong></span>}
        {activePlan?.cacheHit && <span className="bq-plan-pill bq-plan-pill-cache">Cache hit</span>}
        {activePlan?.stagesTruncated && <span className="bq-plan-pill bq-plan-pill-warn">Stages truncated</span>}
      </div>

      {childJobs.length > 0 && <label className="bq-plan-child-picker">
        <span>Statement</span>
        <select
          aria-label="Select script child statement"
          value={activeJob.jobId}
          onChange={event => {
            const nextId = event.target.value
            if (nextId === jobId) {
              setSelectedChild(undefined)
            } else {
              const found = childJobs.find(c => c.jobId === nextId)
              if (found) setSelectedChild({ rootKey, jobId: found.jobId, location: found.location ?? location })
            }
          }}>
          <option value={jobId}>Script overview ({childJobs.length} statements)</option>
          {childJobs.map((child, i) => (
            <option key={child.jobId} value={child.jobId}>
              {`${i + 1}. ${child.statement ?? 'STATEMENT'}${child.state !== 'done' ? ` (${jobHistoryStateLabels[child.state]})` : ''}${child.sql ? ` — ${child.sql.slice(0, 60)}` : ''}`}
            </option>
          ))}
        </select>
      </label>}

      <div className="bq-plan-legend" aria-hidden="true">
        <span><i className="bq-phase-dot phase-wait" />Wait</span>
        <span><i className="bq-phase-dot phase-read" />Read</span>
        <span><i className="bq-phase-dot phase-compute" />Compute</span>
        <span><i className="bq-phase-dot phase-write" />Write</span>
      </div>

      <div className="bq-plan-controls">
        <ZoomControls store={zoomStore} disabled={!showCanvas} onZoom={factor => canvasRef.current?.zoom(factor)}
          onReset={() => canvasRef.current?.actualSize()} onFit={() => canvasRef.current?.fit()} />
        <button type="button" className="icon-button" aria-label="Reload query plan" disabled={!!initialPlan && !connectionId}
          title={initialPlan && !connectionId ? statementPlanHelp : 'Reload query plan'}
          onClick={() => setReloadSeq(n => n + 1)}><Icon name="refresh" /></button>
      </div>
    </div>

    {loading ? (
      <EmptyState icon="loading" title="Loading BigQuery execution plan…" detail={`Fetching stages and slot timeline for job ${activeJob.jobId}.`} />
    ) : error ? (
      <InlineError message={error} actions={[{
        label: 'Retry',
        run: () => {
          viewerRootRef.current?.focus()
          setReloadSeq(n => n + 1)
        }
      }]} />
    ) : stages.length === 0 ? (
      activeJob.jobId === jobId && childJobs.length > 0 ? (
        <div className="bq-plan-script-chooser">
          <h3>Multi-statement script ({childJobs.length} child jobs)</h3>
          <p>BigQuery records execution stages on each child statement rather than the script envelope. Pick a statement below to inspect its Stage DAG and Slot Timeline.</p>
          <ol className="bq-plan-child-list">
            {childJobs.map((child, idx) => (
              <li key={child.jobId}>
                <button type="button" className="bq-plan-child-btn" onClick={() => {
                  viewerRootRef.current?.focus()
                  setSelectedChild({ rootKey, jobId: child.jobId, location: child.location ?? location })
                }}>
                  <span className="bq-plan-child-num">{idx + 1}</span>
                  <span className="bq-plan-child-stmt" title={child.statement}>{child.statement ?? 'STATEMENT'}</span>
                  <span className="bq-plan-child-sql">{child.sql ?? child.jobId}</span>
                  <span className="bq-plan-child-end">
                    {child.state !== 'done' && <span className="bq-plan-child-state" data-state={child.state}>{jobHistoryStateLabels[child.state]}</span>}
                    {child.slotMs !== undefined && <span className="bq-plan-child-meta">{formatSlotTime(child.slotMs)}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <EmptyState
          icon="info"
          title={activePlan?.cacheHit ? 'Served from BigQuery query cache' : 'No query execution stages available'}
          detail={activePlan?.cacheHit
            ? 'This query returned cached results and did not execute compute stages.'
            : 'BigQuery did not report query plan stages for this job (for example, a DDL statement or an incomplete job).'}
        />
      )
    ) : (
      <div className="bq-plan-body">
        <div className="bq-plan-main">
          {listed ? (
            <div key="list" className="bq-plan-fallback" ref={listRef} role="listbox" aria-label="Query plan stages" onKeyDown={listKeyDown}>
              {stages.map(stage => {
                const badges = stageBadges(stage)
                return <button key={stage.id} type="button" role="option" aria-selected={stage.id === selectedStage?.id} tabIndex={stage.id === selectedStage?.id ? 0 : -1}
                  className={'bq-plan-fallback-card' + (stage.id === selectedStage?.id ? ' selected' : '')}
                  onClick={() => setSelectedStageId(stage.id)}>
                  <strong>{stage.name}</strong>
                  <span>{stage.slotMs !== undefined ? formatSlotTime(stage.slotMs) : '—'}</span>
                  {badges.length > 0 && <span className="bq-plan-fallback-badges">{badges.map(b => b.label).join(' · ')}</span>}
                </button>
              })}
            </div>
          ) : (
            <div
              key="graph"
              className="bq-plan-canvas-host"
              ref={graphRef}
              role="region"
              aria-label="BigQuery query plan stage DAG"
              aria-description="Arrow keys select stages; + and - zoom; 0 resets; F fits."
              tabIndex={0}
              onKeyDown={e => canvasRef.current?.handleKeyDown(e)}
            />
          )}
          <div className="visually-hidden" role="status" aria-live="polite" data-testid="bq-plan-live-region">
            {selectedStage ? (() => {
              const badges = stageBadges(selectedStage)
              const slot = selectedStage.slotMs !== undefined ? `, ${formatSlotTime(selectedStage.slotMs)} slot time` : ''
              const warn = badges.length > 0 ? `, ${badges.map(b => b.label).join(', ')}` : ''
              return `Selected stage ${selectedStage.name}${slot}${warn}`
            })() : ''}
          </div>
          <SlotTimelineDock timeline={activePlan?.timeline ?? []} totalSlotMs={activePlan?.totalSlotMs} />
        </div>
        <StageInspector stage={selectedStage} stageMap={stageMap} onJumpStage={jumpToStage} />
      </div>
    )}
  </div>
}
