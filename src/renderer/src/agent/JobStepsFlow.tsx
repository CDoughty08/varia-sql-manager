// The job document's Steps › Flow view (docs/sql-server-agent.md › Steps › Flow; mocks rx-flow, rx-flow-menu, rx-flow-edit, rx-flow-end): the
// same draft as List, drawn as a graph by FlowCanvas (Pixi, loaded on first use as the plan viewer's canvas is). A visually hidden tree of
// the steps carries focus and the step menu over the canvas; beside it, the selected step's summary, the flow checks and the key, or the
// step's editor (the List's) docked. Every edit goes through JobDocumentService, so Undo, Save, Script and the dirty dot are List's.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { flowActionWords, flowChecks, flowEdgeKey, flowLayout, flowMetrics, flowNeverRuns, flowReachedFrom, stepsFlow, type FlowCheck, type FlowEdge, type FlowWhich, type StepsFlow } from '../../../shared/agent/flow.ts'
import { agentLimits } from '../../../shared/agent/catalog.ts'
import { historyRunKeyText } from '../../../shared/agent/history.ts'
import { parseSsisCommand } from '../../../shared/agent/ssis-step.ts'
import { initialStepsDraft, stepText, stepTypeShort, type AgentStepDraft, type AgentStepsDraft } from '../../../shared/agent/steps.ts'
import type { AgentJobDocumentModel, AgentJobDraft } from '../../../shared/actions/agent-job.ts'
import type { SvgIconId } from '../../../shared/icons.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { observeIntersection, observeResize, windows } from '../core/windows'
import { ZoomControls, ZoomStore } from '../kit/GraphZoom'
import { SplitSash } from '../kit/ResizableSplit'
import {
  clampSplitWidth,
  loadSplitWidth,
  saveSplitWidth,
  type SplitBounds
} from '../kit/resizable-split'
import TabLabel from '../kit/TabLabel'
import { useMenuTarget } from '../menus/useMenuTarget'
import Icon from '../Icon'
import type { Camera } from '../plans/geometry'
import type { FlowCanvas, FlowCanvasColors, FlowCanvasModel, FlowCanvasNode } from './FlowCanvas'
import type { JobDocumentService, JobDocumentState } from './JobDocumentService'
import { LastRunPanel, LiveRunPanel, useFlowRun } from './FlowRunPanel'
import { flowCamera, setFlowCamera } from './step-models'
import { jobHistoryCopy } from './JobHistory'

const AGENT_FLOW_SIDE_KEY = 'agent.jobFlow.side'
const AGENT_FLOW_EDIT_SIDE_KEY = 'agent.jobFlow.editSide'

const AGENT_FLOW_SIDE_BOUNDS: SplitBounds = {
  defaultWidth: 380,
  minWidth: 280,
  maxWidth: 680,
  minOtherWidth: 280,
  maxShare: 0.55
}

const AGENT_FLOW_EDIT_SIDE_BOUNDS: SplitBounds = {
  defaultWidth: 560,
  minWidth: 360,
  maxWidth: 840,
  minOtherWidth: 280,
  maxShare: 0.62
}

interface FlowProps {
  readonly state: JobDocumentState
  readonly model: AgentJobDocumentModel
  readonly draft: AgentJobDraft
  readonly editable: boolean
  readonly service: JobDocumentService
  /** The List | Flow switch, which leads the toolbar. */
  readonly switcher: ReactNode
  /** The List's step editor, docked when a step is opened. */
  readonly editor: (step: AgentStepDraft, position: number) => ReactNode
}

const stepIcon = (subsystem: string): SvgIconId => subsystem === 'TSQL' ? 'step-tsql' : subsystem === 'PowerShell' ? 'step-powershell' : subsystem === 'CmdExec' ? 'step-cmdexec'
  : subsystem === 'SSIS' ? 'ssis-package' : subsystem.startsWith('ANALYSIS') ? 'step-analysis' : 'step-other'
const firstLine = (text: string) => text.split(/\r?\n/).find(line => line.trim())?.trim() ?? ''
/** A node's key field and the summary's: the database, the package, the run-as proxy, the retries or the command's first line. */
export function flowStepFact(step: AgentStepDraft, model: Pick<AgentJobDocumentModel, 'proxies'>): { readonly label: string; readonly value: string } {
  if (step.subsystem === 'TSQL') return { label: 'Database', value: step.databaseName || 'master' }
  if (step.subsystem === 'SSIS') {
    const parsed = step.command.trim() ? parseSsisCommand(step.command) : undefined
    return { label: 'Package', value: parsed ? `${parsed.folder} › ${parsed.package}` : step.command.trim() ? 'Command text' : 'No package yet' }
  }
  if (step.subsystem.startsWith('ANALYSIS')) return { label: 'Server', value: `${step.subsystem === 'ANALYSISQUERY' ? 'Query' : 'Command'} · ${step.server || 'no server'}` }
  const proxy = step.proxyId ? model.proxies?.find(item => item.id === step.proxyId)?.name ?? `Proxy ${step.proxyId}` : undefined
  if (proxy) return { label: 'Run as', value: `Run as ${proxy}` }
  if (step.retryAttempts > 0) return { label: 'Retries', value: `Retry ${step.retryAttempts} ${step.retryAttempts === 1 ? 'time' : 'times'}, ${step.retryInterval} ${step.retryInterval === 1 ? 'minute' : 'minutes'} apart` }
  return { label: 'Command', value: firstLine(step.command) || 'No command yet' }
}
const retriesText = (step: AgentStepDraft) => step.retryAttempts > 0 ? `${step.retryAttempts} every ${step.retryInterval} min` : 'None'

/** Edges whose action differs from the job as read: drawn in the accent and tagged "changed" (a new step's are not, being all new). */
function changedEdges(draft: AgentStepsDraft, model: AgentJobDocumentModel): Set<string> {
  const original = new Map(initialStepsDraft(model.steps, model.job?.startStepId, model.stepsTruncated).steps.map(step => [step.key, step]))
  const changed = new Set<string>()
  draft.steps.forEach((step, at) => {
    const was = step.from === undefined ? undefined : original.get(step.key)
    if (!was) return
    if (was.onSuccess !== step.onSuccess || (step.onSuccess === 4 && was.onSuccessTarget !== step.onSuccessTarget)) changed.add(flowEdgeKey(at, 'success'))
    if (was.onFail !== step.onFail || (step.onFail === 4 && was.onFailTarget !== step.onFailTarget)) changed.add(flowEdgeKey(at, 'fail'))
  })
  return changed
}
/** The accessible name of a step's tree item, which says what the node draws. */
function stepLabel(flow: StepsFlow, step: AgentStepDraft, at: number, run?: string): string {
  const edge = (which: FlowWhich) => flow.edges[at * 2 + (which === 'success' ? 0 : 1)]!
  return `Step ${at + 1}, ${step.name || 'Unnamed step'}, ${stepTypeShort(step.subsystem)}${flow.start === at ? ', Start step' : ''}${flowNeverRuns(flow, at) ? ', never runs' : ''}. `
    + `On success, ${flowActionWords(edge('success'))}. On failure, ${flowActionWords(edge('fail'))}.`
    // An overlay's state for the step in words (the node's glyphs read badly): "This run: ran 2 times: failed in 00:00:20, then succeeded in 00:00:33".
    + (run ? ` This run: ${run}.` : '')
}
/** "Go to the next step · 5 Merge facts", in the summary. */
function actionLine(edge: FlowEdge, steps: readonly AgentStepDraft[]): string {
  const target = edge.target
  if (target.kind === 'quit') return `Quit reporting ${target.success ? 'success' : 'failure'}`
  if (target.kind === 'end') return 'Go to the next step · none, so the job fails'
  if (target.kind === 'missing') return 'Go to a step that no longer exists'
  if (target.kind === 'unread') return `Go to ${edge.action === 3 ? 'the next step' : 'step'}${target.stepId !== undefined ? ` · ${target.stepId}` : ''}, past the steps Varia reads`
  const name = steps[target.index]?.name || 'Unnamed step'
  return edge.action === 3 ? `Go to the next step · ${target.index + 1} ${name}` : `Go to step ${target.index + 1} · ${name}`
}

/** An element's width as laid out, nothing in a view that is not shown. */
function laidOutWidth(element: HTMLElement | null): number | undefined {
  return element?.getBoundingClientRect().width || element?.clientWidth || undefined
}
/** Whether the side panel goes under the graph at this width, as the container queries in styles.css have it: the editor needs more room. */
const isStacked = (width: number | undefined, editing: boolean) => width !== undefined && width <= (editing ? 1040 : 760)

const forcedQuery = '(forced-colors: active)'
/** Forced colours replace the canvas's colours, so Flow then offers List instead (as the plan viewer offers its outline). */
export function useForcedColors(): boolean {
  const [forced, setForced] = useState(() => typeof matchMedia === 'function' && matchMedia(forcedQuery).matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const query = matchMedia(forcedQuery), changed = () => setForced(query.matches)
    query.addEventListener('change', changed)
    return () => query.removeEventListener('change', changed)
  }, [])
  return forced
}

function Check({ check, editable, service, id }: { readonly check: FlowCheck; readonly editable: boolean; readonly service: JobDocumentService; readonly id: string }) {
  return <div className="agent-flow-check" role="listitem">
    <Icon name={check.kind === 'loop' || check.kind === 'closedLoop' ? 'sync' : 'warning'} />
    <span className="agent-flow-check-title">{check.title}</span>
    <span className="agent-flow-check-detail">{check.detail}</span>
    {check.fix && <button type="button" disabled={!editable} onClick={() => service.applyFlowFix(id, check.key, check.fix!)}>{check.fixLabel}</button>}
  </div>
}

export default function JobStepsFlow({ state, model, draft, editable, service, switcher, editor }: FlowProps) {
  const { theme, commands, menuTargets, platform } = useWorkbench()
  const colors = useServiceSnapshot(theme).active.colors
  const steps = draft.steps.steps
  const selectedStep = service.selectedStep(state.id)
  const selected = selectedStep ? steps.indexOf(selectedStep) : -1
  const [adding, setAdding] = useState('TSQL')
  const [zoomStore] = useState(() => new ZoomStore())
  const [focused, setFocused] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const root = useRef<HTMLDivElement>(null), surface = useRef<HTMLDivElement>(null), bodyRef = useRef<HTMLDivElement>(null)
  const canvas = useRef<FlowCanvas | undefined>(undefined)
  const items = useRef(new Map<string, HTMLDivElement>())
  const dropMarker = useRef<HTMLSpanElement>(null)

  // A job with more steps than Varia reads: its go-tos past them, and its last read step's next step, lead to steps not read (drawn so),
  // not to the End or a missing step; and it checks nothing (as List).
  const truncated = !!model.stepsTruncated
  // Its Start is the job's saved one, which may be past the steps read; the draft's falls back to step 1 there.
  const startId = model.job?.startStepId
  const flow = useMemo(() => stepsFlow(draft.steps, truncated, startId), [draft.steps, truncated, startId])
  const layout = useMemo(() => flowLayout(flow, flowMetrics), [flow])
  const checks = useMemo(() => truncated ? [] : flowChecks(draft.steps, flow), [draft.steps, flow, truncated])
  // Show: Steps, or a run drawn over the graph (Run, or Live run while the job runs).
  const run = useFlowRun(state, model, draft.steps, flow, service)
  // Keep Run view's graph selection and step passes table in lockstep: opening a run aligns the graph to its chosen row,
  // and selecting a step in the graph jumps the table to that step's last pass without clobbering an explicit pass click.
  const historyView = service.history?.getSnapshot?.().documents[state.id]
  const lastRunKey = run?.overlay === 'last' && run.run && !run.reading ? `${historyRunKeyText(run.run.key)}:${historyView?.stepsFor ?? ''}` : undefined
  const runSyncedKey = useRef<string | undefined>(undefined)
  const runSyncedStep = useRef<number>(selected)
  useEffect(() => {
    if (!lastRunKey || !run || !historyView) { runSyncedKey.current = undefined; runSyncedStep.current = selected; return }
    const chosenRow = run.rows.find(row => row.instance === historyView.step)
    const chosenPass = chosenRow ? run.passes.find(pass => pass.rows.includes(chosenRow)) : undefined
    if (runSyncedKey.current !== lastRunKey) {
      runSyncedKey.current = lastRunKey
      const initial = chosenPass && chosenPass.at >= 0 ? chosenPass.at : selected
      runSyncedStep.current = initial
      if (initial !== selected) {
        const step = steps[initial]
        if (step) service.selectStep(state.id, step.key)
      }
      return
    }
    if (runSyncedStep.current !== selected) {
      runSyncedStep.current = selected
      if (selected >= 0 && chosenPass?.at !== selected) {
        for (let index = run.passes.length - 1; index >= 0; index--) {
          const pass = run.passes[index]!
          if (pass.at === selected) {
            const last = pass.rows[pass.rows.length - 1]
            if (last) service.history.selectStep(state.id, last.instance)
            break
          }
        }
      }
    }
  }, [lastRunKey, run, historyView, selected, steps, service, state.id])
  const running = !!state.live?.running
  // The switch shows the overlay chosen, even while its run is not readable yet (no connection): the panel says why nothing is drawn.
  const shown = service.flowOverlayOf(state.id) ?? 'targets'
  // A job not saved yet has no history to draw.
  const unsaved = !model.job?.jobId
  // Live run turning on or off by itself unmounts the panel (or disables its radio) under the keyboard focus: it goes to the Show switch, and
  // the change is said. The focus is read as this render starts, before the commit takes the panel away.
  const sideRef = useRef<HTMLDivElement>(null), toolbarRef = useRef<HTMLDivElement>(null)
  const ownerDoc = sideRef.current?.ownerDocument ?? toolbarRef.current?.ownerDocument ?? document
  const focusWasIn = useRef(false)
  focusWasIn.current = !!ownerDoc.activeElement && (!!sideRef.current?.contains(ownerDoc.activeElement) || !!toolbarRef.current?.contains(ownerDoc.activeElement))
  const shownBefore = useRef(shown)
  const [showNotice, setShowNotice] = useState('')
  useLayoutEffect(() => {
    if (shownBefore.current === shown) return
    const was = shownBefore.current
    shownBefore.current = shown
    if (was !== 'live' && shown !== 'live') return
    setShowNotice(`Showing ${shown === 'live' ? 'Live run' : shown === 'last' ? 'Run' : 'Steps'}.`)
    const doc = sideRef.current?.ownerDocument ?? toolbarRef.current?.ownerDocument ?? document
    const active = doc.activeElement as HTMLElement | null
    if (focusWasIn.current && (!active || active === doc.body || !active.isConnected || (active as HTMLButtonElement).disabled))
      toolbarRef.current?.querySelector<HTMLElement>(`[data-show="${shown}"]`)?.focus()
  }, [shown])
  const canvasModel: FlowCanvasModel = useMemo(() => {
    const accent = changedEdges(draft.steps, model)
    const nodes = steps.map((step, at): FlowCanvasNode => ({
      name: step.name || 'Unnamed step', type: stepTypeShort(step.subsystem), icon: stepIcon(step.subsystem), sub: flowStepFact(step, model).value,
      never: flowNeverRuns(flow, at), changed: accent.has(flowEdgeKey(at, 'success')) || accent.has(flowEdgeKey(at, 'fail'))
    }))
    const chips = [
      ...flow.loops.map(loop => ({ edge: flowEdgeKey(loop.back.from, loop.back.which), text: `Loop · ${loop.steps.map(step => step + 1).join(loop.steps.length === 2 ? ' \u21C4 ' : ', ')}` })),
      ...[...accent].map(edge => ({ edge, text: 'changed', tone: 'accent' as const }))
    ]
    if (!run) return { flow, layout, nodes, accent, hot: new Set(), fadeRest: false, chips, sequence: new Map() }
    // A run over the graph: its path bold and numbered, the rest faded; the draft's own marks (changed, loops) stay.
    const { drawing } = run
    const drawn = nodes.map((node, at) => ({ ...node, ...drawing.steps[at] }))
    return { flow, layout, nodes: drawn, accent, hot: drawing.hot, lit: drawing.lit, fadeRest: true, chips, sequence: drawing.sequence }
  }, [flow, layout, steps, draft.steps, model, run])
  const palette: FlowCanvasColors = useMemo(() => ({
    background: colors['panel.background'], card: colors['input.background'], text: colors.foreground, muted: colors.descriptionForeground, border: colors['panel.border'],
    accent: colors.focusBorder, selection: colors['list.inactiveSelectionBackground'], success: colors.successForeground, error: colors.errorForeground, warning: colors.warningForeground,
    dots: colors['charts.canvasDots']
  }), [colors])

  // The canvas is created once per mount (and on Retry) and told what changed; it reads the latest model and handlers through refs.
  const latest = useRef({ canvasModel, palette, selected, focused, editable, steps, state })
  latest.current = { canvasModel, palette, selected, focused, editable, steps, state }
  // The hidden tree's items sit over their nodes, so a keyboard menu opens below the step and assistive technology finds it there.
  const place = (camera: Camera) => {
    const nodes = latest.current.canvasModel.layout.nodes
    latest.current.steps.forEach((step, at) => {
      const item = items.current.get(step.key), node = nodes[at]
      if (!item || !node) return
      Object.assign(item.style, { left: `${camera.x + node.x * camera.scale}px`, top: `${camera.y + node.y * camera.scale}px`, width: `${node.width * camera.scale}px`, height: `${node.height * camera.scale}px` })
    })
  }
  const cameraRef = useRef<Camera>({ x: 0, y: 0, scale: 1 })
  // As the plan viewer's: the canvas, its GPU context and label textures live only while the graph is on screen (Steps scrolled to History,
  // a hidden window release them), and the next one opens where the last left off. Watched on the canvas's box, which shows on failure too.
  const [onScreen, setOnScreen] = useState(false)
  useEffect(() => {
    const element = surface.current
    if (!element) return
    let intersecting = false, owner = element.ownerDocument
    const changed = () => setOnScreen(intersecting && !owner.hidden)
    const visibility = observeIntersection(element, entries => { intersecting = entries.some(entry => entry.isIntersecting); changed() })
    owner.addEventListener('visibilitychange', changed)
    const adoption = windows.onDidAdopt(() => {
      owner.removeEventListener('visibilitychange', changed); owner = element.ownerDocument
      owner.addEventListener('visibilitychange', changed); changed()
    })
    return () => { visibility.dispose(); adoption.dispose(); owner.removeEventListener('visibilitychange', changed) }
  }, [])
  /** The camera a released canvas left, and whether the selection moved while none existed (then the next one brings it into view). */
  const released = useRef<{ camera?: Camera; reveal: boolean }>({ camera: flowCamera(state.id), reveal: !flowCamera(state.id) })
  useEffect(() => {
    const element = root.current
    if (!element || !onScreen) return
    let disposed = false
    setFailed(false)
    void import('./FlowCanvas').then(({ FlowCanvas }) => {
      if (disposed) return
      const now = latest.current, { camera, reveal } = released.current
      const savedCamera = camera ?? flowCamera(now.state.id)
      released.current = { camera: savedCamera, reveal: false }
      canvas.current = new FlowCanvas({
        root: element, model: now.canvasModel, colors: now.palette, selected: now.selected, focused: now.focused, editable: now.editable,
        ...savedCamera ? { camera: savedCamera } : {}, revealSelected: reveal, platform,
        select: index => { const step = latest.current.steps[index]; if (step) service.selectStep(latest.current.state.id, step.key) },
        open: index => { const step = latest.current.steps[index]; if (step) service.openStepEditor(latest.current.state.id, step.key) },
        connect: (from, which, to) => {
          const step = latest.current.steps[from], target = latest.current.steps[to]
          if (step && target) service.setStepAction(latest.current.state.id, step.key, which, 4, target.key)
        },
        dropped: (from, which, clientX, clientY) => {
          const step = latest.current.steps[from], marker = dropMarker.current, box = element.getBoundingClientRect()
          if (!step || !marker) return
          service.selectStep(latest.current.state.id, step.key)
          Object.assign(marker.style, { left: `${clientX - box.left}px`, top: `${clientY - box.top}px` })
          void commands.execute(which === 'success' ? 'agentJob.pickStepOnSuccess' : 'agentJob.pickStepOnFailure', { tabId: latest.current.state.id, target: { kind: 'agentStep', tabId: latest.current.state.id, key: step.key }, anchor: marker }, 'toolbar')
        },
        cameraChanged: camera => { cameraRef.current = camera; released.current.camera = camera; setFlowCamera(latest.current.state.id, camera); place(camera); zoomStore.set(camera.scale) },
        failed: () => { if (!disposed) setFailed(true) }
      })
    }).catch(() => { if (!disposed) setFailed(true) })
    return () => { disposed = true; canvas.current?.dispose(); canvas.current = undefined }
  // The handlers read `latest`; the canvas lives while the view is on screen, and Retry makes a new one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retry, service, onScreen])
  useEffect(() => { canvas.current?.update(canvasModel, selected, focused, editable) }, [canvasModel, selected, focused, editable])
  useEffect(() => { canvas.current?.colors(palette) }, [palette])
  const prevSelected = useRef(selected)
  useEffect(() => {
    if (prevSelected.current === selected) return
    prevSelected.current = selected
    if (selected < 0) return
    if (canvas.current) canvas.current.reveal(selected); else released.current.reveal = true
  }, [selected])
  useLayoutEffect(() => place(cameraRef.current))
  // An editor needs a step, so deleting the last step under it closes it.
  const editing = !!state.stepEditor && !!selectedStep
  // Stacked, the editor opens under the graph, below what shows: it scrolls into view, and closing it brings the graph back.
  const rootRef = useRef<HTMLDivElement>(null)
  const openEditor = useRef(false)

  const [bodyMetrics, setBodyMetrics] = useState<{ readonly inlineWidth: number | undefined; readonly clientWidth: number | undefined }>({
    inlineWidth: undefined,
    clientWidth: undefined
  })
  useLayoutEffect(() => {
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    const measure = () => {
      const rectWidth = bodyEl.getBoundingClientRect().width
      const clientWidth = bodyEl.clientWidth
      const inlineWidth = laidOutWidth(bodyEl)
      const measuredClient = clientWidth > 0 ? clientWidth : (rectWidth > 0 ? Math.round(rectWidth) : undefined)
      setBodyMetrics(prev => (
        prev.inlineWidth === inlineWidth && prev.clientWidth === measuredClient
          ? prev
          : { inlineWidth, clientWidth: measuredClient }
      ))
    }
    measure()
    const observer = observeResize(bodyEl, measure)
    return () => observer.dispose()
  }, [])

  const [summaryWidth, setSummaryWidth] = useState<number>(() => loadSplitWidth(AGENT_FLOW_SIDE_KEY, AGENT_FLOW_SIDE_BOUNDS))
  const [editWidth, setEditWidth] = useState<number>(() => loadSplitWidth(AGENT_FLOW_EDIT_SIDE_KEY, AGENT_FLOW_EDIT_SIDE_BOUNDS))
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined)

  const stacked = isStacked(bodyMetrics.inlineWidth, editing)

  useEffect(() => {
    setDragWidth(undefined)
  }, [editing, stacked])

  useLayoutEffect(() => {
    // Measured here: opened with the tab (History's Edit step), the editor is there before the state has a width. A hidden view has none, and waits.
    const pane = rootRef.current, side = sideRef.current, width = laidOutWidth(bodyRef.current)
    if (openEditor.current === editing || !pane || !side || width === undefined) return
    openEditor.current = editing
    const under = editing && isStacked(width, editing)
    // The button that opened or closed the editor went with its panel: the focus goes to the editor's first field, or back to the step in the graph.
    // Opened from the graph, an editor under it scrolls the graph away, so the focus goes along; one beside it leaves the focus in the graph.
    const doc = pane.ownerDocument, active = doc.activeElement
    if (active === doc.body || (under && root.current?.contains(active))) (editing ? side.querySelector<HTMLElement>('input:not(:disabled)') : root.current)?.focus({ preventScroll: true })
    pane.scrollTop = under ? pane.scrollTop + side.getBoundingClientRect().top - pane.getBoundingClientRect().top : 0
  }, [editing, bodyMetrics.inlineWidth])

  const activeSideBounds = editing ? AGENT_FLOW_EDIT_SIDE_BOUNDS : AGENT_FLOW_SIDE_BOUNDS
  const activeSideKey = editing ? AGENT_FLOW_EDIT_SIDE_KEY : AGENT_FLOW_SIDE_KEY
  const activeSideStored = editing ? editWidth : summaryWidth
  const effectiveSideWidth = clampSplitWidth(dragWidth ?? activeSideStored, activeSideBounds, bodyMetrics.clientWidth)
  const effectiveSummaryWidth = editing
    ? clampSplitWidth(summaryWidth, AGENT_FLOW_SIDE_BOUNDS, bodyMetrics.clientWidth)
    : effectiveSideWidth
  const effectiveEditWidth = editing
    ? effectiveSideWidth
    : clampSplitWidth(editWidth, AGENT_FLOW_EDIT_SIDE_BOUNDS, bodyMetrics.clientWidth)

  const commitSideWidth = (next: number) => {
    const clamped = clampSplitWidth(next, activeSideBounds)
    if (editing) setEditWidth(clamped)
    else setSummaryWidth(clamped)
    saveSplitWidth(activeSideKey, clamped, activeSideBounds)
  }

  const resetSideWidth = () => {
    const next = clampSplitWidth(activeSideBounds.defaultWidth, activeSideBounds)
    if (editing) setEditWidth(next)
    else setSummaryWidth(next)
    saveSplitWidth(activeSideKey, next, activeSideBounds)
  }

  const bodyStyle = {
    '--agent-flow-side-width': `${effectiveSummaryWidth}px`,
    '--agent-flow-edit-side-width': `${effectiveEditWidth}px`
  } as CSSProperties

  // A keyboard menu opens on the tree's active item (the selected step); a pointer menu on the canvas is the menu of the step under the pointer,
  // and none over empty canvas, an edge or a pill (it never acts on a selected step that may be off screen).
  const menuTarget = useMenuTarget<HTMLElement>((tree, from) => {
    const item = from.closest('[data-step-key]')
    const key = item ? item.getAttribute('data-step-key')
      : from === tree ? service.selectedStep(state.id)?.key
        : latest.current.steps[canvas.current?.pressedNode() ?? -1]?.key
    return key ? { kind: 'agentStep', tabId: state.id, key } : null
  }, () => root.current ?? undefined)
  // Shift+F10 on a step panned out of view: the camera brings it back, rather than the menu scrolling the tree (and the canvas with it).
  useEffect(() => {
    const tree = root.current
    if (!tree) return
    return menuTargets.registerReveal(tree, item => {
      const at = latest.current.steps.findIndex(step => step.key === item.getAttribute('data-step-key'))
      if (at >= 0) canvas.current?.reveal(at)
      place(cameraRef.current)
    })
  // place reads refs only.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuTargets])
  const treeRef = (element: HTMLDivElement | null) => { root.current = element; menuTarget(element) }

  const missing = truncated ? [] : flow.edges.filter(edge => edge.target.kind === 'missing')
  const problemCount = checks.length + missing.length
  const fact = selectedStep ? flowStepFact(selectedStep, model) : undefined
  const loopOf = (edge: FlowEdge) => edge.loop
  const edgeOf = (which: FlowWhich) => flow.edges[selected * 2 + (which === 'success' ? 0 : 1)]
  const canStartHere = selectedStep ? service.canStartAtStep(state.id, selectedStep.key) : false
  // The selected step's summary: beside the graph, and under a run's panel, so Edit step and Start at step stay one click away.
  const selectedSection = selectedStep && fact && <section className="agent-flow-sec" aria-labelledby={`agent-flow-${state.id}-selected`}>
    <h4 id={`agent-flow-${state.id}-selected`}>Selected step<span className="agent-flow-sec-right"><Icon name={stepIcon(selectedStep.subsystem)} />{stepTypeShort(selectedStep.subsystem)}</span></h4>
    <p className="agent-flow-name"><span className="agent-flow-no">{selected + 1}</span>{selectedStep.name || 'Unnamed step'}</p>
    <dl className="agent-flow-facts">
      <div className="agent-flow-fact"><dt>{fact.label}</dt><dd>{fact.value}</dd></div>
      {fact.label !== 'Retries' && <div className="agent-flow-fact"><dt>Retries</dt><dd>{retriesText(selectedStep)}</dd></div>}
      {(['success', 'fail'] as const).map(which => {
        const edge = edgeOf(which)!
        return <div key={which} className="agent-flow-fact">
          <dt>{which === 'success' ? 'On success' : 'On failure'}</dt>
          <dd><span className={which === 'success' ? 'agent-step-ok' : 'agent-step-bad'}><Icon name={which === 'success' ? 'check' : 'close'} /></span> {actionLine(edge, steps)}
            {loopOf(edge) && <span className="agent-step-tag" data-tone="warning">Loop</span>}</dd>
        </div>
      })}
      <div className="agent-flow-fact"><dt>Reached from</dt><dd>{flowReachedFrom(flow, selected)}</dd></div>
    </dl>
    <span className="agent-step-inline">
      <button type="button" onClick={() => service.openStepEditor(state.id, selectedStep.key)}><Icon name={editable ? 'edit' : 'eye'} />{editable ? 'Edit step' : 'View step'}</button>
      <button type="button" disabled={!canStartHere} title={canStartHere ? undefined : 'Save the step first; the job must not be running.'} onClick={() => void service.startAtStep(state.id, selectedStep.key)}><Icon name="play" />{`Start at step ${selected + 1}`}</button>
    </span>
    {!run && <p className="field-note">{editable
      ? 'Double-click a step, or press Enter, to edit it here. Right-click it, or press Shift+F10, for its actions. Drag a step’s success or failure port onto a step to go to it.'
      : 'Double-click a step, or press Enter, to view it here. Right-click it, or press Shift+F10, for its actions.'}</p>}
  </section>
  return <div className="agent-flow" data-agent-steps="" ref={rootRef}>
    <div className="agent-flow-toolbar" role="toolbar" aria-label="Steps flow" ref={toolbarRef}>
      {switcher}
      <span className="agent-flow-sep" />
      <span className="agent-flow-label" id={`agent-flow-${state.id}-show`}>Show</span>
      <span className="segmented agent-flow-show" role="radiogroup" aria-labelledby={`agent-flow-${state.id}-show`} onKeyDown={event => {
        const order: readonly ('targets' | 'last' | 'live')[] = unsaved ? ['targets'] : running ? ['targets', 'last', 'live'] : ['targets', 'last']
        const keys: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
        if (!(event.key in keys) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        event.preventDefault()
        const next = order[(order.indexOf(shown) + keys[event.key]! + order.length) % order.length]!
        service.setFlowOverlay(state.id, next)
        event.currentTarget.querySelector<HTMLElement>(`[data-show="${next}"]`)?.focus()
      }}>
        {([['targets', 'Steps'], ['last', 'Run'], ['live', 'Live run']] as const).map(([value, label]) => <button key={value} type="button" role="radio" className="segmented-option" data-show={value}
          aria-checked={shown === value} tabIndex={shown === value ? 0 : -1} disabled={value !== 'targets' && unsaved || value === 'live' && !running}
          title={value !== 'targets' && unsaved ? 'A new job has no runs to draw: save it first.' : value === 'live' && !running ? 'Live run shows while the job runs; it turns on by itself when the job starts.' : undefined}
          onClick={() => service.setFlowOverlay(state.id, value)}>{value === 'live' && <Icon name="play" />}<TabLabel text={label} /></button>)}
      </span>
      <span className="visually-hidden" role="status">{showNotice}</span>
      <span className="agent-flow-sep" />
      <button type="button" data-add-step="" disabled={!editable || steps.length >= agentLimits.stepsPerJob} title={steps.length >= agentLimits.stepsPerJob ? stepText.tooMany : undefined}
        onClick={() => service.addStepOf(state.id, adding)}><Icon name="add" />Add step</button>
      <select className="property-input agent-flow-type" aria-label="Type of the step to add" value={adding} disabled={!editable} onChange={event => setAdding(event.target.value)}>
        {service.stepTypes(state.id).map(type => <option key={type} value={type}>{stepTypeShort(type)}</option>)}
      </select>
      <span className="agent-flow-spacer" />
      <ZoomControls store={zoomStore} disabled={failed} onZoom={factor => canvas.current?.zoom(factor)}
        onReset={() => canvas.current?.actualSize()} onFit={() => canvas.current?.fit()} />
    </div>
    <div ref={bodyRef} className="agent-flow-body" data-wide={editing || undefined} style={bodyStyle}>
      <div ref={surface} className="agent-flow-canvas">
        {failed ? <div className="agent-flow-failed" role="status">
          <p className="field-note"><Icon name="info" />GPU drawing is unavailable, so the Flow view cannot draw. List shows the same steps and targets.</p>
          <span className="agent-step-inline"><button type="button" onClick={() => service.setStepsView(state.id, 'list')}>Show List</button><button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></span>
        </div> : null}
        <div ref={treeRef} className="agent-flow-tree" role="tree" aria-label="Steps flow, in step order" tabIndex={steps.length ? 0 : -1} hidden={failed}
          aria-activedescendant={selectedStep ? `agent-flow-${state.id}-${selectedStep.key}` : undefined} data-agent-flow=""
          onFocus={event => { if (event.target === event.currentTarget) setFocused(true) }} onBlur={() => setFocused(false)}
          onKeyDown={event => {
            if (event.key === 'Escape' && canvas.current?.cancelConnect()) { event.preventDefault(); return }
            const keys: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }
            if (!(event.key in keys) || event.altKey || event.ctrlKey || event.metaKey) return
            event.preventDefault()
            const delta = keys[event.key]!, at = Math.max(0, Math.min(steps.length - 1, Number.isFinite(delta) ? selected + delta : delta < 0 ? 0 : steps.length - 1))
            const next = steps[at]
            if (next) service.selectStep(state.id, next.key)
          }}>
          {steps.map((step, at) => <div key={step.key} id={`agent-flow-${state.id}-${step.key}`} role="treeitem" aria-selected={at === selected} aria-label={stepLabel(flow, step, at, run?.drawing.steps[at]?.spoken)}
            className="agent-flow-item" data-step-key={step.key} ref={element => { if (element) { items.current.set(step.key, element); menuTarget(element) } else items.current.delete(step.key) }} />)}
          <span ref={dropMarker} className="agent-flow-drop" aria-hidden="true" />
        </div>
      </div>
      <SplitSash
        key={editing ? 'edit' : 'summary'}
        className="agent-flow-sash"
        side="right"
        label={editing ? 'Resize step editor panel' : 'Resize step details panel'}
        value={effectiveSideWidth}
        bounds={activeSideBounds}
        containerWidth={bodyMetrics.clientWidth}
        getContainerWidth={() => bodyRef.current?.clientWidth || bodyMetrics.clientWidth}
        disabled={stacked}
        onDragPreview={setDragWidth}
        onCommit={commitSideWidth}
        onReset={resetSideWidth}
      />
      <div className="agent-flow-side" ref={sideRef}>
        <div className="agent-flow-side-inner">
        {run && !editing ? <>
          {run.overlay === 'last' ? <LastRunPanel state={state} model={model} run={run} service={service} select={at => { const step = steps[at]; if (step) service.selectStep(state.id, step.key) }} />
            : <LiveRunPanel state={state} model={model} run={run} flow={flow} service={service} />}
          {selectedSection}
        </> : shown !== 'targets' && !editing ? <>
          <section className="agent-flow-sec"><p className="field-note">{unsaved ? 'A new job has no runs to draw: save it first.' : jobHistoryCopy.disconnected}</p></section>
          {selectedSection}
        </> : editing ? <>
          <div className="agent-flow-head"><span>{`Step ${selected + 1} of ${steps.length}`}</span>
            <button type="button" onClick={() => service.closeStepEditor(state.id)}><Icon name="close" />Close editor</button></div>
          {editor(selectedStep!, selected)}
        </> : <>
          {selectedSection}
          <section className="agent-flow-sec" aria-labelledby={`agent-flow-${state.id}-checks`}>
            <h4 id={`agent-flow-${state.id}-checks`}>Flow checks<span className="agent-flow-sec-right">{truncated ? 'Not checked' : problemCount === 0 ? 'No problems' : `${problemCount} ${problemCount === 1 ? 'problem' : 'problems'}`}</span></h4>
            {truncated ? <p className="field-note" role="note">{stepText.stepsTruncated}{flow.startUnread !== undefined ? ` The job starts at step ${flow.startUnread}, past the steps read.` : ''}</p> : <div role="list" aria-labelledby={`agent-flow-${state.id}-checks`}>
              {checks.map(check => <Check key={`${check.kind}:${check.key}:${check.field}`} check={check} editable={editable} service={service} id={state.id} />)}
              {missing.map(edge => <div key={`${edge.from}:${edge.which}`} className="agent-flow-check" role="listitem" data-tone="error">
                <Icon name="error" /><span className="agent-flow-check-title">{`Step ${edge.from + 1} goes to a step that no longer exists`}</span>
                <span className="agent-flow-check-detail">{`Its On ${edge.which === 'success' ? 'success' : 'failure'} action needs another step, or a Quit.`}</span>
              </div>)}
              {missing.length === 0 && <div className="agent-flow-check" role="listitem" data-tone="ok">
                <Icon name="pass" /><span className="agent-flow-check-title">Every go-to target exists</span>
                <span className="agent-flow-check-detail">No step goes to a step that no longer exists.</span>
              </div>}
            </div>}
          </section>
          <section className="agent-flow-sec" aria-labelledby={`agent-flow-${state.id}-key`}>
            <h4 id={`agent-flow-${state.id}-key`}>Key</h4>
            <ul className="agent-flow-legend">
              <li><span className="agent-flow-line" data-which="success" /><Icon name="check" />On success</li>
              <li><span className="agent-flow-line" data-which="fail" /><Icon name="close" />On failure</li>
              <li><span className="agent-flow-pill" data-tone="ok">Quit · success</span></li>
              <li><span className="agent-flow-pill" data-tone="bad">Quit · failure</span></li>
              <li><span className="agent-flow-pill" data-tone="accent"><Icon name="play" />Start</span>Start step</li>
              <li><span className="agent-step-tag" data-tone="warning">Never runs</span>nothing reaches it</li>
              <li><span className="agent-flow-pill" data-tone="warning"><Icon name="warning" />End · job fails</span>last step goes to the next step</li>
              <li className="agent-flow-legend-note">Steps stay in step order, top to bottom, as in List and History. Jumps run beside the column: success on the left, failure on the right. A go-to to the step just below is straight, marked with its number.</li>
            </ul>
          </section>
        </>}
        </div>
      </div>
    </div>
  </div>
}
