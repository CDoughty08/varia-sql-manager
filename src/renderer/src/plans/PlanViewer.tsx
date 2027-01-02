import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject, type Ref, type RefCallback } from 'react'
import type { PlanReservation } from './mounted-plans'
import type { SavedPlanView } from './preparation'
import { usePlanReservation } from './usePlanReservation'
import { type PlanNode, type PlanStatement } from '../../../shared/plans'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { observeIntersection, observeResize, watchCovered, windows } from '../core/windows'
import EmptyState from '../kit/EmptyState'
import type { CanvasColors, HoveredOperator, MinimapState, PlanCanvas } from './PlanCanvas'
import { statementToOpen, type PlanCamera, type PlanLayout, type StatementArea } from './geometry'
import type { PlanSource, PreparedPlans, SourceStatement } from './sources'
import { PlanHoverCard } from './PlanHoverCard'
import { allOperatorCosts, batchStatementCostShares, discrepancyLabel, formatCostPercent, formatPlanMetric, markStatementWarnings, rankOperators, rankingValue, statementWarningLabel, type OperatorCostInfo, type OperatorRanking } from './diagnostics'
import type { QueryPlanState } from './QueryPlansService'
import { completedPlanView, planTopology, queryPlanStatements } from './live-model'
import { outlineObjectName, revealAncestors, rowFlow, visibleOperators, operatorIcon, planCanvasColors } from './presentation'
import { PlanPaneSizer, planPaneWidth } from './PlanPaneSizer'
import Icon from '../Icon'
import type { IconId } from '../../../shared/icons'
import type { PlanXmlTarget } from './navigation'
import { useMenuTarget } from '../menus/useMenuTarget'
import type { PlanOutlineTarget } from '../menus/targets'
import { isCopyKey } from '../search/hit-actions'
import { outlineCopyText } from './plan-copy'
import { PlanPropertiesPane, type PlanMissingIndexTarget } from './PlanProperties'
import NoticesChip from '../kit/NoticesChip'
import StateChipPopover from '../kit/StateChipPopover'
import ReservedLabel from '../kit/ReservedLabel'
import ScrollStrip from '../kit/ScrollStrip'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import { ZoomControls, ZoomStore } from '../kit/GraphZoom'
import { useForcedColors } from '../live/LiveChart'
import PlanHistoryButton, { PlanHistoryEmptyState } from './PlanHistoryButton'
import { collectPlanMissingIndexes, formatMissingIndexImpact, resolveMissingIndexBatchDatabase, resolvePlanSqlConnectionId } from './missing-index-script'

export interface PlanViewerHandle { getCamera(): PlanCamera | undefined
  /** Whether a graph is there to fit: none is while Statement SQL shows, or without a GPU. */
  drawsGraph(): boolean
  /** A statement's place in the graph, once it is laid out. */
  statementArea(id: string): StatementArea | undefined
  /** Shows what the plan opens on again (PlanNavigation.openingTarget). */
  openAgain(): void
  setCamera(camera: PlanCamera): void; restoreCamera(camera: PlanCamera): void; getSelectedOperator(): string
  /** Selects a known operator, or clears the selection when given ''. Unknown non-empty ids are ignored. `onSelectionChanged` fires only when the selection changes, so linked viewers can echo it. */
  selectOperator(id: string): void }
export interface PlanViewerProps {
  sources: readonly PlanSource[]; identity: string; scope?: string; visible?: boolean; live?: QueryPlanState
  connectionId?: string; database?: string
  openQueryTab?(sql: string, target: PlanMissingIndexTarget): void
  openDocument?(sourceKey: string, target?: PlanXmlTarget): void
  navigateXml?(target: PlanXmlTarget): void; xmlNavigation?: PlanXmlTarget
  controllerRef?: Ref<PlanViewerHandle>; onSelectionChanged?(id: string): void; onCameraChanged?(camera: PlanCamera): void
  /** Compare reserves both graphs together before it starts matching. */
  pairedView?: MutableRefObject<SavedPlanView | undefined>
  onPause?(): () => void
  /** A query's plans, whose toolbar also opens Plan History. */
  history?: boolean
  /** The plan shows, or what stands in for a graph that cannot be drawn does: a host may then drop what it kept in its place. */
  onReady?(): void
  prepared?: PreparedPlans; navigation?: PlanNavigation; marks?: ReadonlyMap<string, string>; compact?: boolean; transient?: boolean
}

interface Content extends PreparedPlans { layout?: PlanLayout; error?: string; empty?: boolean }
/** Optional host control for paired views. Remote updates do not emit selection/camera events. */
export interface PlanNavigation {
  selected?: string; statement?: string; camera?: PlanCamera
  select?(id: string): void; selectStatement?(id: string): void; cameraChanged?(camera: PlanCamera, resized?: true): void
  /** What the plan opens on, in place of its own statement, where another viewer shares its camera. */
  openingTarget?(): StatementArea | undefined
  layoutChanged?(): void
}
const message = (error: unknown) => error instanceof Error ? error.message : 'The execution plan could not be opened.'
const outlineRowHeight = 32
const counted = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`

function PlanTool({ icon, label, note, description, pressed, disabled, buttonRef, run }: {
  readonly icon: IconId; readonly label: string; readonly note?: string; readonly description?: string; readonly pressed?: boolean; readonly disabled?: boolean
  readonly buttonRef?: Ref<HTMLButtonElement>; readonly run: () => void
}) {
  return <button ref={buttonRef} type="button" className="icon-button" aria-label={label} aria-description={[note, description].filter(Boolean).join('. ') || undefined} title={note ? `${label}: ${note}` : label} aria-pressed={pressed} disabled={disabled} onClick={run}><Icon name={icon} /></button>
}
const filterDebounceMs = 120

interface OutlineRowItem { readonly node: PlanNode; readonly statement: number }
interface OutlineScrollApi { syncScroll(top?: number): void }

/** Isolated virtualized operator outline so scrolling only re-renders this tree when [first, last] changes, never PlanViewer. */
const PlanOperatorTree = memo(function PlanOperatorTree({
  shown, selected, branches, collapsed, ranking, operatorCosts, allNodes, statements, marks, labelId,
  outline, topology, treeRef, outlineScrollRef, revealRef, scrollApiRef, outlineMenu, rowMenu, onChoose, onNavigate, onCopy
}: {
  readonly shown: readonly OutlineRowItem[]
  readonly selected: string
  readonly branches: ReadonlySet<string>
  readonly collapsed: ReadonlySet<string>
  readonly ranking: OperatorRanking
  readonly operatorCosts: ReadonlyMap<string, OperatorCostInfo>
  readonly allNodes: ReadonlyMap<string, { readonly node: PlanNode; readonly statement: number }>
  readonly statements: readonly SourceStatement[]
  readonly marks?: ReadonlyMap<string, string>
  readonly labelId: string
  readonly outline: boolean
  readonly topology: string
  readonly treeRef: MutableRefObject<HTMLDivElement | null>
  readonly outlineScrollRef: MutableRefObject<number>
  readonly revealRef: MutableRefObject<{ id: string; ancestors: boolean } | undefined>
  readonly scrollApiRef: MutableRefObject<OutlineScrollApi | undefined>
  readonly outlineMenu: RefCallback<HTMLElement>
  readonly rowMenu: RefCallback<HTMLElement>
  readonly onChoose: (id: string) => void
  readonly onNavigate: (event: KeyboardEvent<HTMLElement>) => void
  readonly onCopy: () => void
}) {
  const heightRef = useRef(400)
  const computeRange = useCallback((top: number, height: number): readonly [number, number] => [
    Math.max(0, Math.floor(top / outlineRowHeight) - 3),
    Math.ceil((top + height) / outlineRowHeight) + 3
  ], [])
  const [range, setRange] = useState<readonly [number, number]>(() => computeRange(outlineScrollRef.current, heightRef.current))
  const updateRange = useCallback((top: number, height: number) => {
    const [nextFirst, nextLast] = computeRange(top, height)
    setRange(prev => prev[0] === nextFirst && prev[1] === nextLast ? prev : [nextFirst, nextLast])
  }, [computeRange])
  scrollApiRef.current = {
    syncScroll: (top?: number) => {
      const element = treeRef.current
      if (top !== undefined) {
        outlineScrollRef.current = top
        if (element) element.scrollTop = top
      }
      const currentTop = top ?? (element?.clientHeight ? element.scrollTop : outlineScrollRef.current)
      if (element?.clientHeight) heightRef.current = element.clientHeight
      updateRange(currentTop, heightRef.current)
    }
  }
  useLayoutEffect(() => {
    const element = treeRef.current
    if (!element) return
    // Hidden DOM can report scrollTop = 0. Restore the logical offset only once its viewport is visible.
    const restore = () => {
      if (!element.clientHeight) return
      element.scrollTop = outlineScrollRef.current
      outlineScrollRef.current = element.scrollTop
      heightRef.current = element.clientHeight
      updateRange(element.scrollTop, element.clientHeight)
    }
    restore()
    const observer = observeResize(element, restore)
    return () => observer.dispose()
  }, [outline, topology, treeRef, outlineScrollRef, updateRange])
  useLayoutEffect(() => {
    const element = treeRef.current
    const height = element?.clientHeight || heightRef.current
    const maxTop = Math.max(0, shown.length * outlineRowHeight - height)
    if (outlineScrollRef.current > maxTop) {
      outlineScrollRef.current = maxTop
      if (element && element.clientHeight) element.scrollTop = maxTop
      updateRange(maxTop, height)
    }
  }, [shown.length, treeRef, outlineScrollRef, updateRange])
  const maxTop = Math.max(0, shown.length * outlineRowHeight - heightRef.current)
  const effectiveRange = outlineScrollRef.current > maxTop ? computeRange(maxTop, heightRef.current) : range
  const first = Math.min(shown.length, effectiveRange[0])
  const last = Math.min(shown.length, Math.max(first, effectiveRange[1]))
  const visibleRows = shown.slice(first, last)
  return <div className="plan-operator-tree" ref={element => { treeRef.current = element; if (element) outlineMenu(element) }} data-plan-outline="" role="tree" aria-label="Plan operators" aria-description="Lists all operators, including inputs collapsed in the graph. Selecting an operator reveals its ancestors. Left collapses graph inputs; Right expands them." tabIndex={0} onKeyDown={onNavigate}
    // Edit › Copy (Electron's copy role) reaches the focused outline as a copy event; Ctrl+C is handled as a key above.
    onCopy={event => { event.preventDefault(); onCopy() }}
    // Edit › Copy goes to where a text selection starts, so a selection left in Properties would take the outline's copy.
    onFocus={event => { const selection = event.currentTarget.ownerDocument.getSelection(); if (selection && !selection.isCollapsed && !event.currentTarget.contains(selection.anchorNode)) selection.removeAllRanges() }} onScroll={event => {
      // Scrolling a visible outline by hand replaces any reveal still waiting for its row.
      if (!event.currentTarget.clientHeight) return
      revealRef.current = undefined
      outlineScrollRef.current = event.currentTarget.scrollTop
      heightRef.current = event.currentTarget.clientHeight
      updateRange(event.currentTarget.scrollTop, event.currentTarget.clientHeight)
    }}
    aria-activedescendant={visibleRows.some(match => match.node.id === selected) ? labelId + selected : undefined}>
    <div style={{ height: shown.length * outlineRowHeight, position: 'relative' }}>{visibleRows.map(({ node }, offset) => {
      const costPct = operatorCosts.get(node.id)?.statementPct
      return <div key={node.id} id={labelId + node.id} ref={rowMenu} data-operator={node.id}
        role="treeitem" aria-selected={selected === node.id} aria-expanded={branches.has(node.id) ? !collapsed.has(node.id) : undefined} aria-level={1} aria-setsize={shown.length} aria-posinset={first + offset + 1}
        className="plan-operator-item" data-comparison-change={marks?.has(node.id) && marks.get(node.id) !== 'Paired' || undefined} style={{ top: (first + offset) * outlineRowHeight, height: outlineRowHeight }} onClick={() => { onChoose(node.id); treeRef.current?.focus() }} title={[node.physicalOp, node.object, ...costPct !== undefined ? [`Est. cost: ${formatCostPercent(costPct, true)} (optimizer)`] : [], ...node.warnings].filter(Boolean).join(' · ')}>
        <span className="plan-operator-row"><span className="plan-operator-name"><Icon name={operatorIcon(node.physicalOp, node.logicalOp)} />{node.physicalOp}{collapsed.has(node.id) ? ' · Inputs collapsed' : ''}</span>{node.warnings.length > 0 && <><span className="visually-hidden"> · Warning</span><Icon name="warning" className="plan-operator-warning" /></>}{ranking !== 'plan' && <><span className="visually-hidden"> · </span><span className="plan-operator-metric">{ranking === 'cost' ? `Est. cost: ${formatCostPercent(costPct, true)}` : ranking === 'rows' ? discrepancyLabel(node) : formatPlanMetric(rankingValue(node, ranking, operatorCosts)) + ' ms'}</span></>}</span><small>{marks?.get(node.id) ? `${marks.get(node.id)} · ` : ''}{outlineObjectName(node.object) || `Node ${node.nodeId}`}{ranking !== 'cost' && costPct !== undefined ? ` · Est. cost: ${formatCostPercent(costPct, true)}` : ''} · {rowFlow(node, statements[allNodes.get(node.id)!.statement].partial).label}</small>
      </div>
    })}</div>
  </div>
})

export function findOperators(statements: readonly PlanStatement[], query: string, warningsOnly: boolean): { node: PlanNode; statement: number }[] {
  const needle = query.trim().toLocaleLowerCase()
  return statements.flatMap((statement, index) => statement.nodes.filter(node => (!warningsOnly || node.warnings.length > 0)
    && (!needle || [node.physicalOp, node.logicalOp, node.object, node.nodeId, ...node.warnings].some(value => value.toLocaleLowerCase().includes(needle)))).map(node => ({ node, statement: index })))
}

/** One shared world, a virtual operator outline and a text inspector. No statement owns a nested graph scroller. */
// Unmount the heavy subtree on displacement. Clearing the caches alone still leaves operator
// maps, layout statements, canvas callbacks and the previous React render reachable.
export default function PlanViewer(props: PlanViewerProps) {
  const { seat, paused } = usePlanReservation(props.identity)
  const recovery = useMemo(() => ({ current: undefined } as MutableRefObject<SavedPlanView | undefined>), [seat])
  useLayoutEffect(() => paused ? props.onPause?.() : undefined, [paused, props.onPause])
  const Paused = props.history ? PlanHistoryEmptyState : EmptyState
  if (paused) return <section className="plan-viewer plan-paused" aria-label="Execution plan viewer">
    <Paused icon="execution-plan" title="Plan paused to free memory"
      detail={<span role="status"><span className="visually-hidden">Plan paused to free memory. Choose Load plan to resume. </span>Loading this plan may pause another view.</span>}
      actions={[{ label: 'Load plan', primary: true, run: seat.load }]} />
  </section>
  return <PlanSurface {...props} seat={seat} recovery={props.pairedView ?? recovery} />
}

function PlanSurface({ seat, recovery, pairedView, sources, identity, scope = identity, visible = true, connectionId, database, openQueryTab, openDocument, live, controllerRef, onSelectionChanged, onCameraChanged, navigateXml, xmlNavigation,
  prepared, navigation, marks, compact = false, transient = false, history = false, onReady }: PlanViewerProps & {
    seat: PlanReservation
    recovery: MutableRefObject<SavedPlanView | undefined>
  }) {
  const { theme, planPreparation, resultClient, documents, settings, commands, platform, connections, notifications } = useWorkbench()
  const preferences = useServiceSnapshot(settings).values
  const [generation, setGeneration] = useState(resultClient.backendGeneration)
  useEffect(() => {
    const subscription = resultClient.onGeneration(setGeneration)
    return () => subscription.dispose()
  }, [resultClient])
  const colors = useServiceSnapshot(theme).active.colors
  const [parsed, setParsed] = useState<Content>({ statements: [], notices: [] })
  const [layoutState, setLayoutState] = useState<{ scope?: string; identity?: string; topology?: string; layout?: PlanLayout; error?: string }>({})
  const released = !!live?.released
  const saved = recovery.current ?? planPreparation.view(identity)
  const [preferredMode, setMode] = useState<'live' | 'actual'>(saved?.mode ?? (live?.running ? 'live' : 'actual'))
  const mode = released ? 'actual' : preferredMode
  const actual = useMemo(() => live ? queryPlanStatements(parsed.statements) : parsed.statements, [parsed.statements, !!live])
  const display = useMemo(() => live && !released ? mode === 'live' ? { statements: live.model.statements, omitted: 0 } : completedPlanView(live.model.statements, actual) : { statements: actual, omitted: 0 }, [live?.model.statements, actual, mode, released])
  const statements = useMemo(() => display.statements.map(markStatementWarnings), [display.statements])
  const fullTopology = useMemo(() => planTopology(statements), [statements])
  const statementsRef = useRef(statements)
  statementsRef.current = statements
  const wasRunning = useRef(saved?.running)
  useEffect(() => {
    if (wasRunning.current && live && !live.running) setMode('actual')
    wasRunning.current = live?.running
  }, [live?.running])
  const [collapsed, setCollapsed] = useState(() => new Set(saved?.collapsed ?? []))
  useEffect(() => {
    if (!statementsRef.current.length) return
    const ids = new Set(statementsRef.current.flatMap(s => s.nodes.map(n => n.id)))
    setCollapsed(previous => {
      const next = new Set([...previous].filter(id => ids.has(id)))
      return next.size === previous.size ? previous : next
    })
  }, [fullTopology])
  const projection = useMemo(() => {
    const visible = visibleOperators(statementsRef.current, collapsed)
    return statementsRef.current.map(entry => ({ id: entry.id, nodes: entry.nodes.map((node, index) => ({ id: node.id, parentId: node.parentId, index })).filter(node => visible.has(node.id)) }))
  }, [fullTopology, collapsed])
  const topology = useMemo(() => JSON.stringify(projection), [projection])
  const [showSql, setShowSql] = useState(saved?.showSql ?? false)
  const [onScreen, setOnScreen] = useState(false)
  const [canvasOnScreen, setCanvasOnScreen] = useState(false)
  const forced = useForcedColors()
  const forcedRef = useRef(forced)
  forcedRef.current = forced
  const active = visible && onScreen
  const graphActive = active && canvasOnScreen && !showSql && !forced
  const sameLayoutContext = layoutState.scope === scope && layoutState.identity === identity
  const exactLayout = sameLayoutContext && layoutState.topology === topology
  const activeLayout = exactLayout ? layoutState : graphActive && sameLayoutContext && statements.length > 0 && !layoutState.error && layoutState.layout ? layoutState : undefined
  const empty = !statements.length && parsed.empty && (sources.length > 0 || !!prepared)
  // Before a live plan has an operator to draw, its note is what fills the graph's place, unless a captured plan's own message does.
  const waiting = live && !released && !statements.length && !parsed.error && !empty ? live.note : ''
  const content: Content = {
    ...parsed,
    ...activeLayout?.layout ? { layout: activeLayout.layout } : {},
    ...exactLayout && layoutState.error ? { error: layoutState.error } : {},
    empty,
    statements: statements as SourceStatement[],
    incomplete: parsed.incomplete || !!parsed.error || display.omitted > 0 || !!live?.issue && !released,
    notices: [...parsed.error && statements.length ? [parsed.error] : [], ...parsed.notices,
      ...display.omitted ? ['Some partial snapshots were omitted to stay within the combined viewer limits. Captured actual plans take priority; use Live mode to inspect retained snapshots.'] : [], ...live?.note && !waiting ? [live.note] : []]
  }
  const hasLayout = !!content.layout
  // Keep just the latest statements for the graph actually on screen. The layout state must not
  // pin the first live sample after the counters change. A new topology can reuse the old graph
  // until the replacement arrives, without pairing its geometry with unrelated statements.
  const layoutRef = useRef<{ layout?: PlanLayout; statements: readonly PlanStatement[] }>({ statements: [] })
  // No worker will retire an obsolete graph while its canvas is hidden.
  useLayoutEffect(() => {
    if (!graphActive && !exactLayout && layoutState.layout) setLayoutState({})
  }, [graphActive, exactLayout, layoutState.layout])
  if (exactLayout || !content.layout) layoutRef.current = { layout: content.layout, statements }
  const [storedSelection, setSelected] = useState(saved?.selected ?? '')
  // A capture can borrow a live id in the combined view. Resolve its original identity during
  // the first released render so even a transient text replacement cannot discard a SQL selection.
  // null means the previous view had no capture to match. undefined means no transition is pending.
  const [beforeRelease, setBeforeRelease] = useState(saved?.capture)
  // A paused query can lose its live snapshot before it remounts. Wait for the captures
  // to finish loading before resolving a temporary id or deciding that the selection is gone.
  const awaitingCapture = !!beforeRelease && !parsed.statements.length && !parsed.empty && !parsed.error
  const restoring = released && beforeRelease !== undefined && !awaitingCapture
  const captureIndex = released && beforeRelease ? statements.findIndex(entry => entry.sourceKey === beforeRelease.sourceKey && entry.sourceRevision === beforeRelease.sourceRevision
    && (beforeRelease.sourceStatementIndex === undefined ? entry.id === beforeRelease.id : entry.sourceStatementIndex === beforeRelease.sourceStatementIndex)) : -1
  const capture = captureIndex < 0 ? undefined : statements[captureIndex]
  const operators = capture && beforeRelease?.nodeId && /^\d+$/.test(beforeRelease.nodeId)
    ? capture.nodes.filter(node => node.nodeId === beforeRelease.nodeId) : []
  const selected = restoring ? operators.length === 1 ? operators[0].id : '' : storedSelection
  const [statement, setStatement] = useState(saved?.statement)
  const [xmlSource, setXmlSource] = useState(saved?.xmlSource)
  const [query, setQuery] = useState(saved?.query ?? '')
  const [appliedQuery, setAppliedQuery] = useState(saved?.query ?? '')
  useEffect(() => {
    if (!query.trim()) { setAppliedQuery(''); return }
    const timer = setTimeout(() => setAppliedQuery(query), filterDebounceMs)
    return () => clearTimeout(timer)
  }, [query])
  const [warningsOnly, setWarningsOnly] = useState(saved?.warningsOnly ?? false)
  const [ranking, setRanking] = useState<OperatorRanking>(saved?.ranking ?? 'plan')
  const [compactInspector, setCompactInspector] = useState(saved?.compactInspector ?? false)
  const outline = preferences['queryResults.plan.outline'], inspector = compact ? compactInspector : preferences['queryResults.plan.properties']
  const minimap = preferences['queryResults.plan.minimap'], flow = preferences['queryResults.plan.rowFlow']
  const [outlineWidth, setOutlineWidth] = useState(preferences['queryResults.plan.outlineWidth'])
  const [propertiesWidth, setPropertiesWidth] = useState(preferences['queryResults.plan.propertiesWidth'])
  useEffect(() => setOutlineWidth(preferences['queryResults.plan.outlineWidth']), [preferences['queryResults.plan.outlineWidth']])
  useEffect(() => setPropertiesWidth(preferences['queryResults.plan.propertiesWidth']), [preferences['queryResults.plan.propertiesWidth']])
  // Beside another plan each pane has half the room, so neither list may take more than its share of it.
  const paired = navigation !== undefined
  const body = useRef<HTMLDivElement>(null), [bodyWidth, setBodyWidth] = useState<number>()
  useLayoutEffect(() => {
    const element = body.current
    if (!paired || !element) return
    const measure = () => setBodyWidth(element.clientWidth || undefined)
    measure()
    const observer = observeResize(element, measure)
    return () => observer.dispose()
  }, [paired])
  const outlineShown = planPaneWidth(outlineWidth, 120, bodyWidth), propertiesShown = planPaneWidth(propertiesWidth, 140, bodyWidth)
  const [gpuFailed, setGpuFailed] = useState(false)
  const gpuFailedRef = useRef(gpuFailed)
  gpuFailedRef.current = gpuFailed
  const [minimapState, setMinimapState] = useState<MinimapState>()
  const minimapControl = useRef<HTMLButtonElement>(null)
  const [drawn, setDrawn] = useState(false)
  const [retry, setRetry] = useState(0)
  const [zoomStore] = useState(() => new ZoomStore(saved?.camera?.scale))
  const zoomPlan = useCallback((factor: number) => canvas.current?.zoom(factor), [])
  const resetPlanZoom = useCallback(() => canvas.current?.actualSize(), [])
  const fitBatch = useCallback(() => canvas.current?.fit(), [])
  const [hovered, setHovered] = useState<HoveredOperator>()
  const sqlView = useRef<HTMLElement>(null)
  const returnToGraph = useRef(false)
  const pendingPillFocus = useRef<'graph' | 'filter' | undefined>(undefined)
  const viewer = useRef<HTMLElement>(null)
  const root = useRef<HTMLDivElement>(null), canvas = useRef<PlanCanvas | undefined>(undefined), tree = useRef<HTMLDivElement>(null)
  const outlineButton = useRef<HTMLButtonElement>(null), filterInput = useRef<HTMLInputElement>(null)
  /** Statement SQL replaces the graph, and high contrast hides it for the outline, which may be closed. */
  const focusGraph = () => {
    for (const element of [showSql ? null : root.current, outline ? tree.current : null, outlineButton.current]) {
      element?.focus({ preventScroll: true })
      if (element && element.ownerDocument.activeElement === element) return
    }
  }
  // A control that turns itself off (Expand all), or is turned off while it has the focus (Minimap in a shrinking pane), would
  // leave the focus on the page, where F5 and the plan's keys reach nothing. Read before the browser takes the focus away.
  useLayoutEffect(() => {
    const active = viewer.current?.ownerDocument.activeElement
    if (active?.matches(':disabled') && viewer.current!.contains(active)) focusGraph()
  })
  useLayoutEffect(() => {
    if (!showSql && returnToGraph.current) { returnToGraph.current = false; focusGraph() }
  }, [showSql])
  useEffect(() => {
    const element = viewer.current, surface = root.current
    if (!element || !surface) return
    let intersecting = false, owner = element.ownerDocument
    const changed = () => setOnScreen(intersecting && !owner.hidden)
    const visibility = observeIntersection(element, entries => { intersecting = entries.some(entry => entry.isIntersecting); changed() })
    const surfaceVisibility = observeIntersection(surface, entries => setCanvasOnScreen(entries.some(entry => entry.isIntersecting)))
    owner.addEventListener('visibilitychange', changed)
    const adoption = windows.onDidAdopt(() => {
      owner.removeEventListener('visibilitychange', changed); owner = element.ownerDocument
      owner.addEventListener('visibilitychange', changed); changed()
    })
    return () => { visibility.dispose(); surfaceVisibility.dispose(); adoption.dispose(); owner.removeEventListener('visibilitychange', changed) }
  }, [])
  const liveStatements = released ? undefined : live?.model.statements
  const liveRef = useRef(liveStatements)
  liveRef.current = liveStatements
  useLayoutEffect(() => () => { seat.active = false }, [seat])
  useLayoutEffect(() => {
    if (pairedView) return
    if (seat.active && !active) seat.requested = false
    seat.active = active
    if (seat.requested && !active) return
    const models = liveStatements ? [parsed.statements, liveStatements] : [parsed.statements]
    if (!prepared) seat.reserveInterim(models)
    else if (parsed.statements === prepared.statements) seat.reserve(models)
  }, [seat, pairedView, active, parsed.statements, liveStatements, prepared])
  useLayoutEffect(() => {
    const button = outlineButton.current, owner = button?.ownerDocument
    if (seat.requested && owner?.activeElement === owner?.body) button?.focus({ preventScroll: true })
  }, [seat])
  const outlineScroll = useRef(0)
  const restoreOutline = useRef(saved?.scroll || undefined)
  const outlineScrollApi = useRef<OutlineScrollApi | undefined>(undefined)
  const camera = useRef<PlanCamera | undefined>(saved?.camera)
  const navigationRef = useRef(navigation)
  navigationRef.current = navigation
  const selection = useRef<(id: string) => void>(() => {})
  const revealPending = useRef(false)
  // A selection whose graph ancestors and outline row are still to be revealed, once its operator and row are known.
  const reveal = useRef<{ id: string; ancestors: boolean } | undefined>(undefined)
  const clearSelection = () => {
    reveal.current = undefined
    revealPending.current = false
    if (!latest.current.selected) return
    latest.current.selected = ''
    setSelected('')
    events.current.onSelectionChanged?.('')
  }
  const consumedXml = useRef(saved?.consumedXml)
  const latest = useRef<SavedPlanView>({ selected, query })
  latest.current = { selected, statement, xmlSource, query, collapsed: [...collapsed], mode: preferredMode, running: live?.running, capture: beforeRelease,
    warningsOnly, ranking, compactInspector, showSql }
  const events = useRef({ onCameraChanged, onSelectionChanged })
  events.current = { onCameraChanged, onSelectionChanged }
  useImperativeHandle(controllerRef, () => ({ getCamera: () => camera.current ? { ...camera.current } : undefined,
    drawsGraph: () => !!canvas.current && !gpuFailedRef.current && !forcedRef.current,
    statementArea: id => layoutRef.current.layout?.statements[layoutRef.current.statements.findIndex(entry => entry.id === id)],
    openAgain: () => canvas.current?.openAgain(),
    getSelectedOperator: () => latest.current.selected,
    setCamera: value => { if (canvas.current) canvas.current.setCamera(value); else if ([value.x, value.y, value.scale].every(Number.isFinite) && value.scale > 0) camera.current = { ...value, scale: Math.max(0.00001, Math.min(3, value.scale)) } },
    restoreCamera: value => {
      if (![value.x, value.y, value.scale].every(Number.isFinite) || value.scale <= 0) return
      const clamped = { ...value, scale: Math.max(0.00001, Math.min(3, value.scale)) }
      camera.current = clamped
      zoomStore.set(clamped.scale)
      canvas.current?.restoreCamera(clamped)
    },
    selectOperator: id => { if (id) selection.current(id); else clearSelection() } }), [])
  const sourceRef = useRef(sources)
  sourceRef.current = sources
  const preparedSources = useRef<{ generation: number; sources: readonly PlanSource[] } | undefined>(undefined)
  const sourceKey = useMemo(() => JSON.stringify(sources.map(({ key, revision }) => [key, revision])), [sources])
  const labelId = useId(), modeId = useId()
  useLayoutEffect(() => () => {
    const view = { ...latest.current, camera: camera.current, consumedXml: consumedXml.current,
      scroll: restoreOutline.current ?? outlineScroll.current }
    if (pairedView || seat.isPaused()) recovery.current = view
    if (!transient && (scope === identity || documents.get(scope))) planPreparation.rememberView(scope, identity, view)
  }, [identity, scope, planPreparation, documents, transient, seat, recovery, pairedView])
  useEffect(() => {
    if (prepared) { setParsed({ ...prepared, empty: !prepared.statements.length }); return }
    if (!active) return
    const stop = new AbortController()
    const input = sourceRef.current, previous = preparedSources.current
    // Keep already prepared statements while streaming adds or reorders immutable sources.
    if (!previous || previous.generation !== generation || !previous.sources.every(old => input.some(source => source.key === old.key && source.revision === old.revision)))
      setParsed({ statements: [], notices: [] })
    const parse = (xml: string) => window.varia.parsePlan(xml)
    void planPreparation.load(scope, input, parse, stop.signal).then(
      value => {
        if (stop.signal.aborted || seat.isPaused()) return
        // Admit before constructing the operator maps and layout projection in React.
        const snapshot = liveRef.current
        if (!seat.reserve(snapshot ? [value.statements, snapshot] : [value.statements])) return
        preparedSources.current = { generation, sources: input }
        setParsed({ ...value, empty: !value.statements.length })
      },
      error => {
        if (stop.signal.aborted || seat.isPaused()) return
        seat.requested = false
        setParsed({ statements: [], notices: [], error: message(error) })
      })
    return () => stop.abort()
  }, [identity, scope, sourceKey, retry, active, generation, planPreparation, prepared, seat])
  const [layoutOwner] = useState(() => Symbol('plan viewer'))
  // Release is a boundary even for a hidden graph or a capture with the same topology.
  useLayoutEffect(() => {
    if (!released) return
    setLayoutState({})
    setHovered(undefined)
  }, [released])
  useEffect(() => {
    if (!hovered) return
    const covered = watchCovered(root.current, () => canvas.current?.dismissHover())
    return () => covered.dispose()
  }, [hovered])
  useEffect(() => {
    if (graphActive) return () => planPreparation.layoutWorkers.release(layoutOwner)
  }, [graphActive, layoutOwner, planPreparation, released])
  useEffect(() => {
    if (!graphActive || seat.isPaused()) return
    const cached = planPreparation.layout(scope, topology)
    if (cached) {
      setLayoutState({ scope, identity, topology, layout: cached })
      return
    }
    if (!statementsRef.current.length) {
      setLayoutState({})
      return
    }
    // Keep the previous layout on screen while the worker lays out the new topology within the same viewer context.
    setLayoutState(previous => previous.scope === scope && previous.identity === identity && previous.layout && !previous.error ? previous : {})
    const epoch = planPreparation.epoch
    return planPreparation.layoutWorkers.request(layoutOwner, projection, reply => {
      if (seat.isPaused()) return
      if (reply.ok) {
        planPreparation.rememberLayout(scope, topology, reply.layout, sourceRef.current, epoch)
        setLayoutState({ scope, identity, topology, layout: reply.layout })
      } else setLayoutState({ scope, identity, topology, error: reply.error })
    })
  }, [identity, scope, topology, retry, graphActive, planPreparation, released, layoutOwner, seat])
  // With its operators read, a viewer whose graph is not in view (SQL shown, forced colors, scrolled away) has nothing more to draw.
  const ready = drawn || gpuFailed || !!content.error || !!content.empty || statements.length > 0 && (showSql || forced || active && !canvasOnScreen)
  const readyRef = useRef(onReady)
  readyRef.current = onReady
  useEffect(() => { if (ready) readyRef.current?.() }, [ready])
  const matches = useMemo(() => findOperators(content.statements, appliedQuery, warningsOnly), [content.statements, appliedQuery, warningsOnly])
  const filterActive = Boolean(appliedQuery.trim() || warningsOnly)
  useLayoutEffect(() => {
    const target = pendingPillFocus.current
    if (!target) return
    if (target === 'filter' && outline) {
      pendingPillFocus.current = undefined
      filterInput.current?.focus({ preventScroll: true })
      if (filterInput.current && filterInput.current.ownerDocument.activeElement !== filterInput.current) outlineButton.current?.focus({ preventScroll: true })
      return
    }
    if (target === 'graph' && !filterActive) {
      pendingPillFocus.current = undefined
      focusGraph()
    }
  }, [outline, filterActive, showSql])
  const matchedIds = useMemo(() => filterActive ? new Set(matches.map(match => match.node.id)) : undefined, [filterActive, matches])
  const palette: CanvasColors = useMemo(() => planCanvasColors(colors), [colors])
  const paletteRef = useRef(palette)
  paletteRef.current = palette
  const liveRunning = Boolean(live?.running && !released)
  const liveRunningRef = useRef(liveRunning)
  liveRunningRef.current = liveRunning
  const openingStatement = useRef<number | undefined>(0)
  // The canvas is created after an asynchronous import, so it reads the preferences current at that moment.
  const canvasPreferences = useRef({ minimap, flow, collapsed, matchedIds })
  canvasPreferences.current = { minimap, flow, collapsed, matchedIds }
  useEffect(() => {
    setGpuFailed(false)
    setMinimapState(undefined)
    const element = root.current
    if (!graphActive || !element || !hasLayout) return
    let disposed = false
    void import('./PlanCanvas').then(({ PlanCanvas }) => {
      if (disposed || !layoutRef.current.layout) return
      canvas.current = new PlanCanvas({ root: element, statements: layoutRef.current.statements, layout: layoutRef.current.layout, colors: paletteRef.current, camera: camera.current,
        select: id => selection.current(id), hover: setHovered,
        openingTarget: () => {
          const host = navigationRef.current, { layout } = layoutRef.current
          if (host?.openingTarget) return host.openingTarget()
          return layout && openingStatement.current !== undefined ? statementToOpen(layout, openingStatement.current) : undefined
        },
        minimapInUse: () => !!minimapControl.current && minimapControl.current.ownerDocument.activeElement === minimapControl.current,
        minimapChanged: state => {
          // The control goes when the canvas gets too small for it; its keys work on the graph, so the focus goes there.
          if (state !== 'shown' && minimapControl.current && minimapControl.current.ownerDocument.activeElement === minimapControl.current) element.focus({ preventScroll: true })
          setMinimapState(state)
        },
        minimap: canvasPreferences.current.minimap, rowFlow: canvasPreferences.current.flow, collapsed: canvasPreferences.current.collapsed, matchedIds: canvasPreferences.current.matchedIds,
        cameraChanged: (value, resized) => {
          camera.current = value
          zoomStore.set(value.scale)
          if (resized) { navigationRef.current?.cameraChanged?.(value, resized); return }
          events.current.onCameraChanged?.(value)
          navigationRef.current?.cameraChanged?.(value)
        }, failed: () => setGpuFailed(true), drawn: () => setDrawn(true) })
      canvas.current.setLiveTelemetry?.(liveRunningRef.current)
      canvas.current.select(latest.current.selected, revealPending.current)
      revealPending.current = false
    }).catch(() => { if (!disposed) setGpuFailed(true) })
    return () => { disposed = true; canvas.current?.dispose(); canvas.current = undefined }
  }, [identity, scope, graphActive, retry, hasLayout, released])
  useEffect(() => { canvas.current?.setLiveTelemetry?.(liveRunning) }, [liveRunning])
  // Before the layout, and only when the host names another camera: a new layout fits a fitted plan again, and the camera of the
  // host's last render is the one before that.
  useEffect(() => {
    const value = navigation?.camera
    if (!value) return
    camera.current = value; zoomStore.set(value.scale); canvas.current?.restoreCamera(value)
  }, [navigation?.camera])
  useEffect(() => {
    if (!content.layout || !canvas.current) return
    canvas.current.setLayout(content.layout, layoutRef.current.statements)
    if (revealPending.current) {
      canvas.current.select(latest.current.selected, true)
      revealPending.current = false
    }
  }, [content.layout])
  useEffect(() => { if (content.layout) navigationRef.current?.layoutChanged?.() }, [content.layout])
  useEffect(() => { if (exactLayout) canvas.current?.update(content.statements) }, [content.statements, exactLayout])
  useEffect(() => { canvas.current?.colors(palette) }, [palette])
  useEffect(() => { canvas.current?.preferences(minimap, flow, collapsed) }, [minimap, flow, collapsed])
  useEffect(() => { canvas.current?.setFilter?.(matchedIds) }, [matchedIds])
  useEffect(() => { canvas.current?.select(selected, true) }, [selected])
  useEffect(() => {
    const id = navigation?.selected
    if (id === undefined) return
    // A host-controlled selection is revealed like a local one, but emits no selection event. A host echoing this
    // viewer's own selection changes nothing, so it must not leave a reveal waiting for a later render.
    if (id !== latest.current.selected) reveal.current = id ? { id, ancestors: true } : undefined
    latest.current.selected = id
    setSelected(id)
  }, [navigation?.selected])
  useEffect(() => {
    if (navigation?.statement === undefined) return
    const entry = statements.find(entry => entry.id === navigation.statement)
    if (entry) setStatement({ id: entry.id, sourceKey: entry.sourceKey })
  }, [navigation?.statement, statements])
  // A clicked operator is in view already, so only a statement chosen by itself moves the plan, or the end of a live run.
  useEffect(() => { if (!latest.current.selected) canvas.current?.openingTargetChanged() }, [statement?.id, liveRunning])
  const operatorCosts = useMemo(() => allOperatorCosts(content.statements), [content.statements])
  const statementShares = useMemo(() => batchStatementCostShares(content.statements), [content.statements])
  const allNodes = useMemo(() => new Map(content.statements.flatMap((entry, s) => entry.nodes.map(node => [node.id, { node, statement: s }] as const))), [content.statements])
  const parents = useMemo(() => new Map(statements.flatMap(s => s.nodes.map(n => [n.id, n.parentId] as const))), [fullTopology])
  const branches = useMemo(() => new Set(statements.flatMap(s => s.nodes.flatMap(n => n.parentId ? [n.parentId] : []))), [fullTopology])
  const hoveredNode = !gpuFailed && content.layout && hovered ? allNodes.get(hovered.id)?.node : undefined
  const selectedMatch = allNodes.get(selected)
  const selectedNode = selectedMatch?.node
  const activeStatement = capture ? captureIndex : selectedMatch?.statement ?? Math.max(0, content.statements.findIndex(entry => entry.id === statement?.id))
  // A live batch appends its running statement last. Only a batch with multiple statements needs the overview.
  openingStatement.current = liveRunning && content.statements.length > 1 && !statement && !selected ? undefined : activeStatement
  const current = content.statements[activeStatement]
  // Retain only identifiers. Live counter updates must not trigger another render or pin the model.
  const source = live && !released && mode === 'actual' && !current?.partial ? current : undefined
  const nodeId = source && selectedNode?.nodeId
  useLayoutEffect(() => {
    if (live && awaitingCapture) return
    if (!live || released) { setBeforeRelease(undefined); return }
    if (!source) { setBeforeRelease(null); return }
    const { sourceKey, sourceRevision, sourceStatementIndex, id } = source
    setBeforeRelease({ sourceKey, sourceRevision, sourceStatementIndex, id, nodeId })
  }, [!!live, released, awaitingCapture, source?.sourceKey, source?.sourceRevision, source?.sourceStatementIndex, source?.id, nodeId])
  useLayoutEffect(() => {
    if (!restoring) return
    setStatement(capture && { id: capture.id, sourceKey: capture.sourceKey })
    if (selected !== storedSelection) {
      reveal.current = selected ? { id: selected, ancestors: true } : undefined
      setSelected(selected)
      events.current.onSelectionChanged?.(selected)
    }
    if (!showSql || capture) return
    const section = sqlView.current, owner = section?.ownerDocument
    returnToGraph.current = !!(active && section && owner?.hasFocus() && section.contains(owner.activeElement) && section.getClientRects().length)
    setShowSql(false)
  }, [restoring])
  const shown = useMemo(() => rankOperators(appliedQuery.trim() || warningsOnly ? matches : matches.filter(match => match.statement === activeStatement), ranking, operatorCosts), [matches, appliedQuery, warningsOnly, activeStatement, ranking, operatorCosts])
  useLayoutEffect(() => {
    if (restoreOutline.current === undefined || !shown.length || !outline || !tree.current?.clientHeight) return
    outlineScrollApi.current?.syncScroll(Math.min(restoreOutline.current, Math.max(0, shown.length * outlineRowHeight - tree.current.clientHeight)))
    restoreOutline.current = undefined
  }, [shown, outline, active])
  const rowHeight = outlineRowHeight
  const choose = (id: string) => {
    if (!allNodes.has(id)) return
    setShowSql(false)
    if (!canvas.current) revealPending.current = true
    const revealed = revealAncestors(id, parents, collapsed)
    if (revealed.size !== collapsed.size) { revealPending.current = true; setCollapsed(revealed) }
    const changed = latest.current.selected !== id
    // The outline may list another statement until this selection renders; the reveal effect scrolls to the row then.
    reveal.current = changed ? { id, ancestors: false } : undefined
    latest.current.selected = id
    setSelected(id)
    if (changed) events.current.onSelectionChanged?.(id)
    canvas.current?.select(id, true)
    navigationRef.current?.select?.(id)
    const match = allNodes.get(id)
    if (match) {
      const { id, sourceKey } = content.statements[match.statement]
      setStatement({ id, sourceKey })
    }
    const index = shown.findIndex(match => match.node.id === id)
    const element = tree.current
    if (element && index >= 0) {
      if (index * rowHeight < element.scrollTop) outlineScrollApi.current?.syncScroll(index * rowHeight)
      else if ((index + 1) * rowHeight > element.scrollTop + element.clientHeight) outlineScrollApi.current?.syncScroll((index + 1) * rowHeight - element.clientHeight)
    }
  }
  selection.current = choose
  useLayoutEffect(() => {
    const pending = reveal.current, match = pending && pending.id === selected ? allNodes.get(pending.id) : undefined
    if (!pending || !match) return
    if (pending.ancestors) {
      pending.ancestors = false
      const revealed = revealAncestors(pending.id, parents, collapsed)
      if (revealed.size !== collapsed.size) { revealPending.current = true; setCollapsed(revealed) }
      const { id, sourceKey } = content.statements[match.statement]
      setStatement(previous => previous?.id === id ? previous : { id, sourceKey })
    }
    // A hidden outline has no viewport and a filter can exclude the row: stay pending until it can be shown.
    const element = tree.current, index = shown.findIndex(entry => entry.node.id === pending.id)
    if (!element?.clientHeight || index < 0) return
    reveal.current = undefined
    if (index * rowHeight < element.scrollTop) element.scrollTop = index * rowHeight
    else if ((index + 1) * rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = (index + 1) * rowHeight - element.clientHeight
    else return
    outlineScrollApi.current?.syncScroll(element.scrollTop)
  }, [selected, shown, outline, allNodes, parents, collapsed])
  useEffect(() => {
    if (!xmlNavigation || xmlNavigation === consumedXml.current) return
    const statement = statementsRef.current.find(s => s.sourceStatementIndex === xmlNavigation.statement)
    const node = statement?.nodes[xmlNavigation.operator ?? 0]
    if (node && (xmlNavigation.nodeId === undefined || xmlNavigation.nodeId === node.nodeId)) {
      consumedXml.current = xmlNavigation
      selection.current(node.id)
    }
  }, [xmlNavigation, fullTopology])
  const toggleBranch = (id: string) => {
    if (!branches.has(id)) return
    // A collapsed branch owns the selection, so properties never point into an invisible subtree.
    choose(id)
    revealPending.current = true
    setCollapsed(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next })
  }
  /** The outline's menu and Copy: the operator `id` (the selected one, else none) as one tab-separated row. */
  const outlineTarget = (id: string): PlanOutlineTarget => {
    const entry = allNodes.get(id)
    if (!entry) return { kind: 'planOutline' }
    const partial = !!content.statements[entry.statement]?.partial
    return { kind: 'planOutline', copy: headers => outlineCopyText([{ node: entry.node, partial }], { headers, crlf: platform === 'win32' }) }
  }
  // A right-click on a row selects it first, as Object Explorer's tree does; the outline's empty space and Shift+F10 copy the selection.
  const outlineMenu = useMenuTarget<HTMLElement>(() => outlineTarget(selected))
  const rowMenu = useMenuTarget<HTMLElement>(element => {
    const id = element.getAttribute('data-operator') ?? ''
    if (allNodes.has(id) && id !== selected) choose(id)
    return outlineTarget(id)
  }, () => tree.current ?? undefined)
  const navigate = (event: KeyboardEvent<HTMLElement>) => {
    // Copy (Ctrl+C, ⌘C on macOS) copies the selected operator; the key is the catalogue's plan.copyOperator, which Chromium dispatches.
    if (event.currentTarget === tree.current && isCopyKey(event, platform)) { event.preventDefault(); void commands.execute('plan.copyOperator', undefined, 'keybinding'); return }
    if (event.altKey || event.ctrlKey || event.metaKey || !shown.length) return
    const selectedIndex = shown.findIndex(match => match.node.id === selected)
    const at = Math.max(0, selectedIndex)
    let next: string | undefined
    if (event.key === 'ArrowDown') next = shown[Math.min(selectedIndex + 1, shown.length - 1)].node.id
    else if (event.key === 'ArrowUp') next = shown[selectedIndex < 0 ? shown.length - 1 : Math.max(0, at - 1)].node.id
    else if (event.key === 'Home') next = shown[0].node.id
    else if (event.key === 'End') next = shown.at(-1)!.node.id
    else if (event.key === 'ArrowLeft') {
      const id = shown[at].node.id
      if (branches.has(id) && !collapsed.has(id)) { event.preventDefault(); toggleBranch(id); return }
      next = shown[at].node.parentId ?? undefined
    } else if (event.key === 'ArrowRight') {
      const id = shown[at].node.id
      if (collapsed.has(id)) { event.preventDefault(); toggleBranch(id); return }
      next = shown.find(match => match.node.parentId === id)?.node.id
    }
    if (next && shown.some(match => match.node.id === next)) { event.preventDefault(); choose(next) }
  }
  const selectStatement = (id: string) => {
    const index = content.statements.findIndex(entry => entry.id === id)
    if (index < 0) return
    setStatement({ id, sourceKey: content.statements[index].sourceKey })
    setXmlSource(undefined)
    clearSelection()
    navigationRef.current?.selectStatement?.(id)
    outlineScrollApi.current?.syncScroll(0)
    canvas.current?.fit(index)
  }
  const clearFilter = () => {
    setQuery('')
    setAppliedQuery('')
    setWarningsOnly(false)
    outlineScrollApi.current?.syncScroll(0)
  }
  const stableChoose = useCallback((id: string) => selection.current(id), [])
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const stableNavigate = useCallback((event: KeyboardEvent<HTMLElement>) => navigateRef.current(event), [])
  const copyOperator = useCallback(() => { void commands.execute('plan.copyOperator', undefined, 'keybinding') }, [commands])
  const preferredSource = xmlSource ?? current?.sourceKey ?? statement?.sourceKey ?? sources[0]?.key
  const selectedSource = sources.find(source => source.key === preferredSource)
  const xmlTarget: PlanXmlTarget | undefined = current?.sourceStatementIndex === undefined || !sources.some(source => source.key === current.sourceKey) ? undefined
    : { statement: current.sourceStatementIndex, revision: current.sourceRevision, ...selectedNode ? { operator: current.nodes.indexOf(selectedNode), nodeId: selectedNode.nodeId } : {} }
  const warnings = useMemo(() => [...allNodes.values()].filter(({ node }) => node.warnings.length).length, [allNodes])
  const missingIndexes = useMemo(() => collectPlanMissingIndexes(content.statements), [content.statements])
  const missingIndexBatchSql = useMemo(() => missingIndexes.length > 1 ? missingIndexes.map(entry => entry.sql).join('\n\n') : '', [missingIndexes])
  const [missingIndexOpen, setMissingIndexOpen] = useState(false)
  useEffect(() => {
    if (missingIndexOpen && !missingIndexes.length) setMissingIndexOpen(false)
  }, [missingIndexOpen, missingIndexes.length])
  const handleOpenQueryTab = useCallback((sql: string, target: PlanMissingIndexTarget) => {
    const resolvedDatabase = target.database ?? database
    const resolvedConnectionId = resolvePlanSqlConnectionId(target.connectionId ?? connectionId, connections)
    if (openQueryTab) {
      openQueryTab(sql, { ...target, connectionId: resolvedConnectionId, database: resolvedDatabase })
      return
    }
    if (documents?.newQuery) {
      documents.newQuery(sql, target.title, resolvedConnectionId ?? null, resolvedDatabase, false)
      documents.focusActive?.()
    }
  }, [openQueryTab, connectionId, database, connections, documents])
  const handleCopyMissingIndex = useCallback((sql: string, count: number) => {
    const write = typeof window !== 'undefined' ? window.varia?.writeClipboardText : undefined
    if (!write) return
    void write(sql).then(result => {
      if (!notifications?.notify) return
      if (result.ok) {
        notifications.notify({
          severity: 'info',
          key: 'plans.missingIndex.copy',
          message: count === 1 ? 'Missing index script copied to the clipboard.' : `Copied ${count} missing index scripts to the clipboard.`
        })
      } else {
        notifications.notify({
          severity: 'error',
          key: 'plans.missingIndex.copyError',
          message: result.error || 'Could not copy the missing index script.'
        })
      }
    }, () => {
      notifications?.notify({
        severity: 'error',
        key: 'plans.missingIndex.copyError',
        message: 'Could not copy the missing index script.'
      })
    })
  }, [notifications])
  const noCapture = released && !sources.length
  const noGraph = !content.layout || showSql || gpuFailed || forced
  const forcedNote = forced ? 'the graph is not drawn in high contrast' : undefined
  const placeholder = waiting ? waiting : noCapture ? live?.running ? 'An actual plan will appear here if SQL Server returns one.' : 'No actual plan is available for this query.'
    : statements.length || sources.length ? 'Preparing execution plans…' : 'Plans appear here when the query returns them.'
  // Always in view, however narrow the toolbar. The notices, which can come while a query runs, are first and so move none of the others.
  const chips = (content.notices.length > 0 || !outline && filterActive || missingIndexes.length > 0) && <>
    {content.notices.length > 0 && <NoticesChip notices={content.notices} about="Plan" warning={content.incomplete} />}
    {!outline && filterActive && <span className="plan-filter-pill" role="status">
      <button type="button" className="plan-filter-pill-open" onClick={() => { pendingPillFocus.current = 'filter'; void settings.toggle('queryResults.plan.outline') }} title="Show plan outline to edit filter"
        aria-label={`Filter: ${counted(matches.length, 'match', 'matches')}`}>
        Filter: {matches.length}<span className="plan-filter-pill-word"> {matches.length === 1 ? 'match' : 'matches'}</span>
      </button>
      <button type="button" className="plan-filter-pill-clear" aria-label="Clear Plan Filter" onClick={() => { pendingPillFocus.current = 'graph'; clearFilter() }}>
        <Icon name="close" />
      </button>
    </span>}
    {missingIndexes.length > 0 && <StateChipPopover
      open={missingIndexOpen}
      onOpenChange={setMissingIndexOpen}
      tone="warning"
      placement="below"
      align="start"
      autoFocusPopover
      triggerClassName="plan-missing-index-chip"
      triggerTitle="View and script missing index suggestions"
      triggerAriaLabel={`Missing Index (${missingIndexes.length})`}
      triggerContent={<><Icon name="warning" /><span><span className="plan-missing-index-word">Missing Index </span>({missingIndexes.length})</span></>}
      popoverClassName="plan-missing-index-popover"
      popoverAriaLabel="Missing index suggestions"
    >
      <div className="plan-missing-index-popover-head">
        <span className="plan-missing-index-popover-title"><Icon name="warning" className="state-chip-popover-icon" />Missing Index ({missingIndexes.length})</span>
        <button type="button" className="plan-missing-index-popover-close" aria-label="Close Missing Index Suggestions" onClick={() => {
          setMissingIndexOpen(false)
          viewer.current?.querySelector<HTMLButtonElement>('.plan-missing-index-chip')?.focus({ preventScroll: true })
        }}>
          <Icon name="close" />
        </button>
      </div>
      <p className="plan-diagnostic-note">Optimizer suggestions and estimated impact; assess against the workload before creating an index.</p>
      {missingIndexes.length > 1 && <div className="plan-missing-index-batch">
        <button type="button" onClick={() => handleCopyMissingIndex(missingIndexBatchSql, missingIndexes.length)}>Copy All</button>
        <button type="button" onClick={() => {
          setMissingIndexOpen(false)
          handleOpenQueryTab(missingIndexBatchSql, { database: resolveMissingIndexBatchDatabase(missingIndexes, database), title: 'Missing Indexes.sql' })
        }}>Open All in Query</button>
      </div>}
      <div className="plan-missing-index-list">
        {missingIndexes.map((entry, idx) => <div key={`${entry.statementId}:${entry.indexPosition}:${idx}`} className="plan-missing-index-card">
          <div className="plan-missing-index-card-head">
            <strong>{entry.displayTarget || entry.table}</strong>
            <span className="plan-missing-index-impact">{formatMissingIndexImpact(entry.missingIndex.impact)} impact</span>
          </div>
          <div className="plan-missing-index-cols">
            {content.statements.length > 1 && <span>Statement {entry.statementIndex + 1}</span>}
            {entry.equalityColumns.length === 0 && entry.inequalityColumns.length === 0 && <span>No key columns specified</span>}
            {entry.equalityColumns.length > 0 && <span>Equality: {entry.equalityColumns.join(', ')}</span>}
            {entry.inequalityColumns.length > 0 && <span>Inequality: {entry.inequalityColumns.join(', ')}</span>}
            {entry.includeColumns.length > 0 && <span>Include: {entry.includeColumns.join(', ')}</span>}
          </div>
          <div className="plan-missing-index-actions">
            <button type="button" onClick={() => {
              setMissingIndexOpen(false)
              handleOpenQueryTab(entry.sql, { database: entry.database || undefined, title: `${entry.indexName}.sql` })
            }}>Script Missing Index…</button>
            <button type="button" onClick={() => handleCopyMissingIndex(entry.sql, 1)}>Copy Script</button>
          </div>
        </div>)}
      </div>
    </StateChipPopover>}
  </>
  // Half as wide beside another plan, the toolbar scrolls: the zoom then stays in view with the chips.
  const zoom = <ZoomControls store={zoomStore} disabled={noGraph} note={forcedNote} fitLabel="Fit Batch" onZoom={zoomPlan} onReset={resetPlanZoom} onFit={fitBatch} />
  return <section ref={viewer} className="plan-viewer" aria-label="Execution plan viewer" onKeyDownCapture={event => {
    if (event.key !== 'Escape' || !hovered) return
    canvas.current?.dismissHover()
    event.preventDefault()
    event.stopPropagation()
  }}>
    <ScrollStrip className="plan-tools" label="Plan navigation" arrows="after" end={paired ? <>{chips}{zoom}</> : chips}>
      {live && <>
        <Segmented id={modeId} label="Plan Shown" manual value={mode === 'actual' && noCapture ? '' : mode} onChange={next => setMode(next as typeof mode)} segments={[
          { value: 'live', label: 'Live', disabled: released },
          { value: 'actual', label: 'Actual', disabled: noCapture || live.running && !sources.length }
        ]} />
        <span className="plan-tools-fact"><ReservedLabel text={live.running ? 'Query running' : 'Query ended'} options={['Query running', 'Query ended']} /></span>
        <span className="toolbar-divider" aria-hidden="true" />
      </>}
      <div className="plan-tools-group">
        <PlanTool buttonRef={outlineButton} icon="list-tree" label="Outline" pressed={outline} run={() => void settings.toggle('queryResults.plan.outline')} />
        <PlanTool icon="list-flat" label="Properties" pressed={inspector} run={() => { if (compact) setCompactInspector(value => !value); else void settings.toggle('queryResults.plan.properties') }} />
        <PlanTool icon="map" label="Minimap" pressed={minimap} disabled={showSql || forced || minimapState === 'small'}
          note={forcedNote ?? (showSql ? undefined : minimapState === 'small' ? 'the graph is too small to show it' : minimapState === 'whole' ? 'shows when part of the plan is out of view' : undefined)} run={() => void settings.toggle('queryResults.plan.minimap')} />
        <PlanTool icon="row-flow" label="Row Flow" pressed={flow} disabled={showSql || forced} note={forcedNote} description="Edge width uses logarithmic row counts. Actual is measured, Est. is estimated, Live partial is incomplete, and unavailable is unknown. Estimates without execution counts are per execution." run={() => void settings.toggle('queryResults.plan.rowFlow')} />
      </div>
      <span className="toolbar-divider" aria-hidden="true" />
      <div className="plan-tools-group">
        <PlanTool icon={collapsed.has(selected) ? 'unfold' : 'fold'} label={collapsed.has(selected) ? 'Expand Inputs' : 'Collapse Inputs'} disabled={showSql || forced || !selectedNode || !branches.has(selected)} note={forcedNote} run={() => toggleBranch(selected)} />
        <PlanTool icon="expand-all" label="Expand All" disabled={showSql || forced || !collapsed.size} note={forcedNote} run={() => setCollapsed(new Set())} />
      </div>
      <span className="toolbar-divider" aria-hidden="true" />
      <select className="ui-field" aria-label="Plan Statement" title="Statement" value={current?.id ?? ''} onChange={event => selectStatement(event.target.value)} disabled={!content.statements.length}>
        {content.statements.map((entry, index) => {
          const share = statementShares.get(entry.id)
          const shareLabel = share !== undefined ? `Est. ${formatCostPercent(share, true)} of batch · ` : ''
          const warning = statementWarningLabel(entry)
          return <option key={entry.id} value={entry.id}>{index + 1}. {warning && warning + ' · '}{shareLabel}{entry.text.trim().slice(0, 72) || [entry.type || 'Statement', entry.batchLabel].filter(Boolean).join(' · ')}</option>
        })}
      </select>
      <div className="plan-tools-group">
        <PlanTool icon="fit-statement" label="Fit Statement" disabled={noGraph} note={forcedNote} run={() => canvas.current?.fit(activeStatement)} />
        {!paired && zoom}
      </div>
      <span className="toolbar-divider" aria-hidden="true" />
      <div className="plan-tools-group">
        {openDocument && <PlanTool icon="go-to-file" label="Open Plan Document" disabled={!selectedSource} run={() => { if (selectedSource) openDocument(selectedSource.key) }} />}
        {history && <PlanHistoryButton tool />}
        {(navigateXml || openDocument) && <PlanTool icon="code" label="Go to XML" disabled={!xmlTarget} run={() => { if (xmlTarget) { if (navigateXml) navigateXml(xmlTarget); else openDocument?.(current.sourceKey, xmlTarget) } }} />}
        <PlanTool icon="file-code" label="Statement SQL" pressed={showSql} disabled={!current?.text.trim()} run={() => setShowSql(value => !value)} />
      </div>
      {/* Comes with a second plan, so it follows the buttons that are always there. */}
      {openDocument && (sources.length > 1 || !selectedSource && sources.length > 0) && <select className="ui-field" aria-label="Plan XML Source" title="XML source" value={selectedSource?.key ?? ''} onChange={event => setXmlSource(event.target.value)}>
        {!selectedSource && <option value="" disabled>Selected plan is unavailable</option>}
        {sources.map(source => <option key={source.key} value={source.key}>{source.label}</option>)}
      </select>}
      {content.statements.length > 0 && <span className="plan-tools-count"><span className="plan-tools-fact">{counted(content.statements.length, 'statement')} · {counted(allNodes.size, 'operator')}</span></span>}
    </ScrollStrip>
    <span className="visually-hidden" role="status">{[...waiting ? [waiting] : [], ...content.notices].join(' ')}</span>
    <div ref={body} className="plan-body">
      <aside className="plan-outline" aria-label="Plan outline" hidden={!outline} style={{ flexBasis: outlineShown }}>
        <SearchField inputRef={filterInput} className="plan-outline-search" label="Find Plan Operators" placeholder="Find operators or objects" maxLength={256} value={query} onChange={text => { setQuery(text); outlineScrollApi.current?.syncScroll(0) }} />
        <div className="plan-outline-meta">
          <label className="plan-warning-filter"><input type="checkbox" checked={warningsOnly} onChange={event => { setWarningsOnly(event.target.checked); outlineScrollApi.current?.syncScroll(0) }} />Warnings only ({warnings})</label>
          <span className="plan-outline-summary" role="status">{appliedQuery.trim() || warningsOnly ? counted(shown.length, 'match', 'matches') : ranking === 'plan' ? counted(shown.length, 'operator') : `${shown.length} ranked`}</span>
        </div>
        <div className="plan-outline-actions">
          <select className="ui-field plan-ranking" aria-label="Operator Ranking" aria-description="Descending available values, including measured zero. Estimated cost is an optimizer estimate derived from each operator's subtree cost minus its direct inputs. CPU sums threads; elapsed is the maximum thread in milliseconds. Operator times may overlap. Row discrepancy compares total rows to all estimated executions. Live totals are partial." value={ranking} onChange={event => { setRanking(event.target.value as OperatorRanking); outlineScrollApi.current?.syncScroll(0) }}>
            <option value="plan">Plan order</option><option value="cost">Estimated cost · optimizer</option><option value="cpu">CPU · summed threads</option><option value="elapsed">Elapsed · max thread</option><option value="rows">Row-estimate discrepancy</option>
          </select></div>
        <div className="plan-outline-list">
          <PlanOperatorTree shown={shown} selected={selected} branches={branches} collapsed={collapsed} ranking={ranking}
            operatorCosts={operatorCosts} allNodes={allNodes} statements={content.statements} marks={marks} labelId={labelId}
            outline={outline} topology={topology} treeRef={tree} outlineScrollRef={outlineScroll} revealRef={reveal}
            scrollApiRef={outlineScrollApi} outlineMenu={outlineMenu} rowMenu={rowMenu} onChoose={stableChoose} onNavigate={stableNavigate} onCopy={copyOperator} />
          {shown.length === 0 && filterActive && allNodes.size > 0 && <div className="plan-outline-empty">
            <p>No operators match.</p>
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { clearFilter(); filterInput.current?.focus({ preventScroll: true }) }}>Clear Filters</button>
          </div>}
        </div>
      </aside>
      {outline && <PlanPaneSizer name="outline" value={outlineShown} minimum={120} room={bodyWidth} defaultWidth={220} resize={setOutlineWidth} commit={value => void settings.choose('queryResults.plan.outlineWidth', value)} />}
      <div className="plan-canvas-shell">
        <div className="plan-canvas" ref={root} hidden={showSql} tabIndex={0} role="region" aria-label="Query plan canvas" aria-description="Drag or scroll to pan. Pinch or Control-scroll to zoom. Hover over an operator for statistics, or use the outline or arrow keys to select it." aria-describedby={hoveredNode ? labelId + 'stats' : undefined} onKeyDown={navigate} />
        {showSql && <section ref={sqlView} className="plan-sql-view" aria-label="Statement SQL from plan"><button type="button" onClick={() => { returnToGraph.current = true; setShowSql(false) }}>Back to Graph</button><p>SQL text supplied by SQL Server for this statement.</p><pre tabIndex={0}>{current?.text || 'SQL text unavailable'}</pre></section>}
        {!showSql && minimap && minimapState === 'shown' && content.layout && !gpuFailed && <button ref={minimapControl} type="button" className="plan-minimap-control" aria-label="Plan Minimap" aria-description="Click or drag to center the viewport. Arrow keys pan; Home fits the batch. The overview groups operators into a fixed grid."
          onBlur={() => canvas.current?.preferences(minimap, flow, collapsed)}
          onKeyDown={event => {
            if (event.key === 'Home') canvas.current?.fit()
            else if (event.key.startsWith('Arrow')) canvas.current?.pan(event.key === 'ArrowLeft' ? 80 : event.key === 'ArrowRight' ? -80 : 0, event.key === 'ArrowUp' ? 80 : event.key === 'ArrowDown' ? -80 : 0)
            else return
            event.preventDefault(); event.stopPropagation()
          }} onPointerDown={event => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); const box = event.currentTarget.getBoundingClientRect(); canvas.current?.navigateMinimap(event.clientX - box.left, event.clientY - box.top) }}
          onPointerMove={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; const box = event.currentTarget.getBoundingClientRect(); canvas.current?.navigateMinimap(event.clientX - box.left, event.clientY - box.top) }}
          onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId) }} />}
        {hovered && hoveredNode && root.current && <PlanHoverCard node={hoveredNode} cost={operatorCosts.get(hoveredNode.id)} anchor={hovered.anchor} owner={root.current.ownerDocument} id={labelId + 'stats'}
          hold={() => canvas.current?.holdHover()} leave={() => canvas.current?.leaveHover()} />}
        {!showSql && (!content.layout || gpuFailed) && <div className="plan-canvas-state" data-no-operators={!content.statements.length || undefined}><EmptyState icon="execution-plan" detail={gpuFailed ? 'GPU rendering is unavailable. Use the operator outline and properties or open the XML source if available.' : content.error ?? (content.empty ? 'This plan contains no statements to display. Its XML source is available.' : placeholder)}
          actions={content.error || gpuFailed ? [{ label: 'Retry plan viewer', run: () => setRetry(value => value + 1) }] : undefined} /></div>}
      </div>
      {inspector && <PlanPaneSizer name="properties" value={propertiesShown} minimum={140} room={bodyWidth} defaultWidth={260} reverse resize={setPropertiesWidth} commit={value => void settings.choose('queryResults.plan.propertiesWidth', value)} />}
      <aside className="plan-inspector" aria-label="Plan properties" hidden={!inspector} style={{ flexBasis: propertiesShown }}>
        <PlanPropertiesPane statement={current} node={selectedNode} cost={selectedNode ? operatorCosts.get(selectedNode.id) : undefined} batchCostShare={current ? statementShares.get(current.id) : undefined} liveRunning={live?.running && mode === 'live'}
          connectionId={connectionId} database={database} onScriptMissingIndex={handleOpenQueryTab} onCopyMissingIndex={handleCopyMissingIndex} />
      </aside>
    </div>
  </section>
}
