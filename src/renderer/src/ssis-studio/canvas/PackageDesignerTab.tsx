// Package Designer Tab: hosts Control Flow, Data Flow (PR 3B slot), and Event Handlers sub-tabs,
// Clean-Git .varia.json vs .dtsx separation, Undo/Redo, Toolbox, Minimap, and quick Calm Pro selection bar (PR 3A).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  toolboxItemForKind,
  type SsisCanvasLayoutDto,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisExecutableKind,
  type SsisLayoutSidecarDto,
  type SsisPackageGraphDto,
  type SsisPrecedenceConstraintDto
} from '../../../../shared/ssis-studio/graph'
import { ssisRunIsOver } from '../../../../shared/ssis-studio/execution'
import { ssisNotSavedMessage } from '../../../../shared/ssis-studio/package-files'
import type { SsisPropertyTarget } from '../../../../shared/ssis-studio/properties'
import { hasRemoteWinFormsSupport } from '../../../../shared/ssis-studio/winforms'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../../core/WorkbenchContext'
import { focusNowhere } from '../../core/focus'
import { observeResize } from '../../core/windows'
import ModalPortal from '../../kit/ModalPortal'
import ReservedLabel from '../../kit/ReservedLabel'
import { SplitSash } from '../../kit/ResizableSplit'
import TabLabel from '../../kit/TabLabel'
import type { SplitSizeBounds } from '../../kit/resizable-split'
import CanvasBindingDrawer from '../layout/CanvasBindingDrawer'
import { minPrimaryBesidePanes, useFlexPanes } from '../layout/useFlexPanes'
import Icon from '../../Icon'
import type { CanvasCamera } from './canvas-overlays'
import { isBigQueryConnection, isLiveConnection } from '../../services/connection-availability'
import {
  activeWorkspacesFromSnapshot,
  blueprintsForSolution,
  executionTargetsForSolution,
  projectByIdInWorkspaces,
  sharedScriptsForSolution,
  solutionForPackage,
  solutionForProject,
  solutionDisplayName
} from '../services/workspace-collection'
import { runBarClock } from '../services/types'
import { collectPerfFallbackCandidates, findControlFlowExecutableMatchByCandidates } from '../services/ssisdb-bridge'
import {
  CONTAINER_HEADER_HEIGHT,
  ControlFlowHistory,
  addExecutableFromToolbox,
  addExtensionTaskFromToolbox,
  addLibraryScriptTaskToScope,
  addPrecedenceConstraint,
  autoLayoutCanvasOnly,
  buildControlFlowScene,
  constraintOutcomeText,
  createEventHandler,
  deleteGraphSelection,
  findAncestorContainerIds,
  findExecutableById,
  findSavedConstraint,
  findSavedExecutable,
  listEventHandlerTargets,
  mergeBlueprintIntoControlFlowScope,
  moveNodesLayoutOnly,
  nudgeNodesLayoutOnly,
  settleDroppedNodes,
  rekeyDataFlowLayoutsForChanges,
  rekeySidecarLayoutsOnRename,
  renameExecutable,
  reparentExecutables,
  replaceConstraintInScope,
  replaceExecutableInScope,
  setContainerCollapsedLayoutOnly,
  setExecutablesDisabled,
  toggleContainerCollapsedLayoutOnly,
  toggleExecutablesDisabled,
  updatePrecedenceConstraint,
  type ConstraintPatch,
  type DragReparentTarget,
  type GraphScopeState,
  type PackageDesignerModel,
  type Point
} from './ControlFlowGraph'
import type {
  SsisBlueprintDragPayload,
  SsisBlueprintSummaryView,
  SsisLibraryInsertMode,
  SsisSharedScriptDragPayload
} from '../../../../shared/ssis-studio/blueprints'
import type {
  SsisScriptScanContractView,
  SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import {
  buildExtensionIconIndex,
  resolveExtensionTaskIcon,
  type SsisExtensionTaskView
} from '../../../../shared/ssis-studio/extensions'
import { toolboxFits, toolboxHasRoom, toolboxToggleProps, type PackageGraphMeta } from './package-designer-session-types'
import ControlFlowCanvasView, { type ControlFlowCanvasHandle } from './ControlFlowCanvasView'
import { buildSingleExecOverflowItems, type SelectionOverflowItem } from './CanvasSelectionOverflow'
import { useDesignerWidth } from './useDesignerWidth'
import { minimapToggleProps } from './useMinimapFits'
import EventHandlersView from './EventHandlersView'
import Toolbox from './Toolbox'
import SsisComponentIcon from '../SsisComponentIcon'
import { focusContent } from '../document-focus'
import AttachDebuggerBanner from '../AttachDebuggerBanner'
import ConnectionManagersTray from '../ConnectionManagersTray'
import DataViewerPanel, { type SsisLiveDataViewerState } from '../DataViewerPanel'
import RunBar, { ExecutionOutputDock, type ExecutionDockTab } from '../RunBar'
import ToolbarOverflow, { overflowItem, overflowText } from '../ToolbarOverflow'
import DesignerSaveState from './DesignerSaveState'
import PortabilityDrawer from '../PortabilityDrawer'
import { problemTargets } from '../problem-targets'
import type { ExecutionOutputKnownNode } from '../ExecutionOutputLog'
import SsisPerfImportModal from '../SsisPerfImportModal'
import { countMergedDiagnostics, mergeSsisDiagnostics, type SsisDiagnosticItem } from '../../../../shared/ssis-studio/diagnostics'
import type { SsisPortabilityFinding, SsisTierBMigrationPreview } from '../../../../shared/ssis-studio/portability'
import {
  activateSsisCanvasController,
  getSsisDataFlowView,
  registerSsisCanvasController
} from './canvas-registry'
import SsisEditorModal, {
  type SsisEditScriptRequest,
  type SsisEditorModalTarget,
  type SsisScriptVariableOption
} from '../editors/SsisEditorModal'
import { packageVariableOptions } from '../editors/variable-options'
import { resolveExecutableEditorRoute } from '../editors/editor-router'
import SaveBlueprintModal from '../SaveBlueprintModal'
import BlueprintInstantiateModal from '../BlueprintInstantiateModal'
import PromoteSharedScriptModal from '../PromoteSharedScriptModal'
import ScriptBindingInspector from '../ScriptBindingInspector'
import {
  createPackageLivePropertySource,
  executableNameProblem,
  findConstraintAnywhere,
  findExecutableAnywhere,
  packageHasPropertyTarget,
  shouldPublishPackagePropertySelection,
  type PackageCanvasSelectionSnapshot
} from '../properties/package-live-source'
import type { PackageDesignerSessionStore, PackageSubTab } from './PackageDesignerSessionStore'
import { isSsisEditorDirtyDoc, saveFailureText, ssisEditorsWithChanges, type SsisEditorKind } from '../services/changed-files'
import { mergeConstraintEdit, mergeExecutableEdit, takeLinkedTaskProject } from '../editors/editor-merge'
import { nextOpening, useEditorHandover } from './editor-handover'

export type { PackageSubTab }

/** The Control Flow's editors, which share one window. */
const controlFlowEditorKinds: readonly SsisEditorKind[] = ['exec', 'pc']
/** What waits for the open editor's changes to be applied or dropped. */
type PackageEditorRequest =
  | { readonly kind: 'executable'; readonly task: () => SsisExecutableDto | undefined; readonly options?: { readonly forceModal?: boolean; readonly forceGeneric?: boolean } }
  | { readonly kind: 'constraint'; readonly constraint: () => SsisPrecedenceConstraintDto | undefined }
  | { readonly kind: 'promote'; readonly exec: SsisExecutableDto; readonly task: () => SsisExecutableDto | undefined }
  | { readonly kind: 'editScript' | 'detach'; readonly task: () => SsisExecutableDto | undefined }

export interface SsisPackageNavigationRequest {
  readonly seq: number
  readonly subTab: PackageSubTab
  readonly dataFlowTaskId?: string
  readonly dataFlowTaskCandidates?: readonly string[]
  readonly nodeId?: string
  readonly nodeCandidates?: readonly string[]
  readonly openEditor?: boolean
  readonly openTimeline?: boolean
}

/** Floating, dismissible SSISDB telemetry overlay chip rendered over Control Flow and Data Flow canvases (zero layout shift). */
export function SsisDbOverlayChip({
  executionId,
  statusLabel,
  onOpenTimeline,
  onDismiss
}: {
  readonly executionId: number
  readonly statusLabel: string
  readonly onOpenTimeline: () => void
  readonly onDismiss: () => void
}) {
  return <div className="ssis-ssisdb-overlay-chip" role="region" aria-label={`SSISDB execution ${executionId} telemetry overlay`}>
    <Icon name="graph-line" />
    <span className="ssis-ssisdb-overlay-label">
      SSISDB #{executionId} · {statusLabel}
    </span>
    <button
      type="button"
      className="ssis-ssisdb-overlay-action"
      title="Show Execution Gantt Timeline"
      onClick={onOpenTimeline}
    >
      Timeline
    </button>
    <button
      type="button"
      className="ssis-ssisdb-overlay-dismiss"
      aria-label={`Dismiss SSISDB execution ${executionId} overlay`}
      title="Dismiss SSISDB telemetry overlay"
      onClick={onDismiss}
    >
      <Icon name="close" />
    </button>
  </div>
}

export interface PackageDesignerTabProps {
  readonly packageId: string
  readonly packageName: string
  readonly projectId?: string
  readonly initialSubTab?: PackageSubTab
  readonly navigationRequest?: SsisPackageNavigationRequest
  readonly active?: boolean
  /** Several designers can be visible. Only the active document follows selection into Properties. */
  readonly currentDocument?: boolean
  readonly sessionStore?: PackageDesignerSessionStore
}

const emptyCanvasLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }
const noLiveViewers: Readonly<Record<string, SsisLiveDataViewerState>> = {}

export const SSIS_DESIGNER_MIN_BODY_HEIGHT = 160
/** Includes the Data Flow toolbar so Data Viewers + Output leave a usable diagram height. */
export const SSIS_DATA_FLOW_MIN_BODY_HEIGHT = 260

const DATA_VIEWER_BOUNDS: SplitSizeBounds = {
  defaultSize: 310,
  minSize: 160,
  maxSize: 760,
  minOtherSize: 160,
  maxShare: 0.72
}

const OUTPUT_DOCK_BOUNDS: SplitSizeBounds = {
  defaultSize: 286,
  minSize: 140,
  maxSize: 720,
  minOtherSize: 160,
  maxShare: 0.72
}

const CONN_TRAY_BOUNDS: SplitSizeBounds = {
  defaultSize: 158,
  minSize: 96,
  maxSize: 420,
  minOtherSize: 160,
  maxShare: 0.45
}

const CF_TOOLBOX_BOUNDS: SplitSizeBounds = {
  defaultSize: 224,
  minSize: 168,
  maxSize: 420,
  minOtherSize: 280,
  maxShare: 0.4
}

const PORTABILITY_BOUNDS: SplitSizeBounds = {
  defaultSize: 410,
  minSize: 280,
  maxSize: 680,
  minOtherSize: 280,
  maxShare: 0.55
}

function findConstraintById(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  constraintId: string
): SsisPrecedenceConstraintDto | undefined {
  const direct = constraints.find(pc => pc.id === constraintId)
  if (direct) return direct
  for (const exec of executables) {
    const nested = findConstraintById(exec.executables, exec.precedenceConstraints, constraintId)
    if (nested) return nested
  }
  return undefined
}

const dataFlowTaskText = (task: SsisExecutableDto) => `${task.objectName} (${task.dataFlowComponentCount} ${task.dataFlowComponentCount === 1 ? 'component' : 'components'})`
const packageSubTabOrder = ['controlFlow', 'dataFlow', 'eventHandlers'] as const

function collectDataFlowTasks(
  list: readonly SsisExecutableDto[],
  eventHandlers: readonly SsisEventHandlerDto[] = [],
  out: SsisExecutableDto[] = []
): SsisExecutableDto[] {
  for (const exec of list) {
    if (exec.hasDataFlow || exec.kind === 'DataFlow') out.push(exec)
    if (exec.executables.length > 0) collectDataFlowTasks(exec.executables, [], out)
    if (exec.eventHandlers.length > 0) {
      for (const eh of exec.eventHandlers) {
        if (eh.executables.length > 0) collectDataFlowTasks(eh.executables, [], out)
      }
    }
  }
  for (const eh of eventHandlers) {
    if (eh.executables.length > 0) collectDataFlowTasks(eh.executables, [], out)
  }
  return out
}

function collectKnownOutputNodes(list: readonly SsisExecutableDto[], out: ExecutionOutputKnownNode[] = []): ExecutionOutputKnownNode[] {
  for (const exec of list) {
    out.push({
      id: exec.id,
      objectName: exec.objectName,
      ...(exec.dtsId ? { dtsId: exec.dtsId } : {}),
      ...(exec.refId ? { refId: exec.refId } : {})
    })
    if (exec.executables.length > 0) collectKnownOutputNodes(exec.executables, out)
  }
  return out
}

function collectAllNodeIds(list: readonly SsisExecutableDto[], out: string[] = []): string[] {
  for (const exec of list) {
    out.push(exec.id)
    if (exec.executables.length > 0) collectAllNodeIds(exec.executables, out)
  }
  return out
}

function collectModelEntityIds(model: PackageDesignerModel): { readonly nodes: Set<string>; readonly constraints: Set<string> } {
  const nodes = new Set<string>()
  const constraints = new Set<string>()
  const walkExecs = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      nodes.add(exec.id)
      for (const pc of exec.precedenceConstraints) constraints.add(pc.id)
      walkExecs(exec.executables)
      for (const eh of exec.eventHandlers) {
        walkExecs(eh.executables)
        for (const pc of eh.precedenceConstraints) constraints.add(pc.id)
      }
    }
  }
  walkExecs(model.executables)
  for (const pc of model.precedenceConstraints) constraints.add(pc.id)
  for (const eh of model.eventHandlers) {
    walkExecs(eh.executables)
    for (const pc of eh.precedenceConstraints) constraints.add(pc.id)
  }
  return { nodes, constraints }
}

export default function PackageDesignerTab({
  packageId,
  packageName,
  projectId,
  initialSubTab = 'controlFlow',
  navigationRequest,
  active = true,
  currentDocument = true,
  sessionStore
}: PackageDesignerTabProps) {
  const { platform, ssisStudio, ssisDocuments, ssisPanes, connections, commands, notifications } = useWorkbench()
  const propertiesOpen = useServiceSelector(ssisPanes, () => ssisPanes.location('properties') !== 'closed')
  const durableStore = sessionStore ?? ssisDocuments?.packages
  const durableSession = durableStore ? durableStore.ensure(packageId, packageName, projectId, initialSubTab) : null
  const packageReloadSeq = useServiceSelector(ssisStudio, s => s.packageReloadSeqByPackage[packageId] ?? 0)
  const ownerSolution = useServiceSelector(ssisStudio, s => {
    const wsList = activeWorkspacesFromSnapshot(s)
    return (projectId ? solutionForProject(wsList, projectId) : undefined)
      ?? solutionForPackage(wsList, packageId)
      ?? s.workspace
  })
  const ownerProject = useServiceSelector(ssisStudio, s => (
    projectId ? projectByIdInWorkspaces(activeWorkspacesFromSnapshot(s), projectId) : undefined
  ))
  const workspaceTrusted = ownerSolution.trusted
  const hostSupported = ownerSolution.hostState.supported
  const solutionId = ownerSolution.solutionId
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const extensionsTargetKey = useServiceSelector(ssisStudio, s => s.extensionsTargetKey)
  const extensionsLoading = useServiceSelector(ssisStudio, s => s.extensionsLoading)
  const extensionsError = useServiceSelector(ssisStudio, s => s.extensionsError)
  const winFormsSession = useServiceSelector(ssisStudio, s => s.winFormsSession)
  const winFormsSessions = useServiceSelector(ssisStudio, s => s.winFormsSessions)
  const execState = useServiceSelector(ssisStudio, s => s.executionsByPackage[packageId])
  const attachedViewersSlice = useServiceSelector(ssisStudio, s => s.attachedViewersByPackage[packageId])
  const liveViewersSlice = useServiceSelector(ssisStudio, s => s.liveViewersByPackage[packageId])
  const diagState = useServiceSelector(ssisStudio, s => s.diagnosticsByPackage[packageId])
  const allTargets = useServiceSelector(ssisStudio, s => s.executionTargets)
  const executionTargets = useMemo(() => executionTargetsForSolution(allTargets, solutionId), [allTargets, solutionId])
  const remoteHosts = useServiceSelector(ssisStudio, s => s.remoteHosts)
  const perfSnapshot = useServiceSelector(ssisStudio, s => s.perfByPackage[packageId] ?? null)
  const heatMapEnabled = useServiceSelector(ssisStudio, s => s.heatMapEnabledByPackage[packageId] === true)
  const portabilityEntry = useServiceSelector(ssisStudio, s => s.portabilityByPackage[packageId])
  const sharedScripts = useServiceSelector(ssisStudio, s => sharedScriptsForSolution(s, solutionId))
  const blueprints = useServiceSelector(ssisStudio, s => blueprintsForSolution(s, solutionId))
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const connectionsLoading = useServiceSelector(ssisStudio, s => s.connectionsLoading)
  const testResults = useServiceSelector(ssisStudio, s => s.testResults)
  const testingConnectionIds = useServiceSelector(ssisStudio, s => s.testingConnectionIds)
  const workspaceKind = ownerSolution.kind
  const standalonePackageId = ownerSolution.standalonePackage?.id
  const studioBusy = useServiceSelector(ssisStudio, s => s.busy)
  const hasDirtyOpenEditor = useServiceSelector(ssisStudio, s => s.dirtyDocuments?.some(doc => isSsisEditorDirtyDoc(doc.id, packageId)) ?? false)
  const allConnections = useServiceSnapshot(connections)
  const sqlServerConnections = useMemo(
    () => allConnections
      .filter(c => isLiveConnection(c) && !isBigQueryConnection(c))
      .map(c => ({ id: c.id, label: c.displayName || `${c.server}${c.database ? ` (${c.database})` : ''}` })),
    [allConnections]
  )
  const { packageLinks } = ssisStudio
  const linking = useServiceSelector(packageLinks, links => links.has(packageId))
  /** Whether the package cannot be changed now, because a shared script is being linked in it. The user is then told. */
  const refuseEdit = useCallback(() => packageLinks.refuse(packageId), [packageLinks, packageId])
  /** Runs what reads or writes the package file and then changes the canvas, with no link in between. */
  const withoutLink = useCallback(<T,>(work: () => Promise<T>): Promise<T> => packageLinks.after(packageId, work), [packageLinks, packageId])
  const [loading, setLoading] = useState(() => !(durableSession?.loaded && durableSession.history))
  const [loadError, setLoadError] = useState('')
  const [loadErrorCode, setLoadErrorCode] = useState('')
  const [loadRetrySeq, setLoadRetrySeq] = useState(0)
  const [fileReads, setFileReads] = useState(0)
  const setSaveError = useCallback((message: string) => {
    if (message) notifications?.notify({ key: `ssis:save:${packageId}`, severity: 'error', message })
    else notifications?.dismissByKey(`ssis:save:${packageId}`, { silent: true })
  }, [notifications, packageId])
  const setWinFormsNotice = useCallback((message: string) => {
    if (message) notifications?.notify({ key: `ssis:notice:${packageId}`, severity: 'info', message })
    else notifications?.dismissByKey(`ssis:notice:${packageId}`, { silent: true })
  }, [notifications, packageId])
  const setExecNotice = useCallback((message: string) => {
    if (message) notifications?.notify({ key: `ssis:exec:${packageId}`, severity: 'info', message })
    else notifications?.dismissByKey(`ssis:exec:${packageId}`, { silent: true })
  }, [notifications, packageId])
  const [saving, setSaving] = useState(() => durableSession?.saving ?? false)
  const [layoutSaving, setLayoutSaving] = useState(() => durableSession?.layoutSaving ?? false)
  const [graphMeta, setGraphMeta] = useState<PackageGraphMeta | null>(() => durableSession?.graphMeta ?? null)

  const historyRef = useRef<ControlFlowHistory | null>(durableSession?.history ?? null)
  const [model, setModel] = useState<PackageDesignerModel | null>(() => durableSession?.history?.current ?? null)
  const [revisionTick, setRevisionTick] = useState(0)

  const [subTab, setSubTab] = useState<PackageSubTab>(() => durableSession?.subTab ?? initialSubTab)
  const [dfToolbarHost, setDfToolbarHost] = useState<HTMLDivElement | null>(null)
  const [dataFlowEverOpened, setDataFlowEverOpened] = useState(() => durableSession?.dataFlowEverOpened ?? (initialSubTab === 'dataFlow'))
  const [eventHandlersEverOpened, setEventHandlersEverOpened] = useState(() => durableSession?.eventHandlersEverOpened ?? (initialSubTab === 'eventHandlers'))
  const [dataFlowDirty, setDataFlowDirty] = useState(() => (durableStore ? durableStore.isAnyDataFlowDirty(packageId) : false))
  const [winFormsReloadSeq, setWinFormsReloadSeq] = useState(0)
  const flushDataFlowDirtyRef = useRef<(() => Promise<boolean>) | null>(null)
  const subTabRef = useRef<PackageSubTab>(subTab)
  subTabRef.current = subTab
  const prevSubTabRef = useRef<PackageSubTab>(subTab)
  const [selectedNodes, setSelectedNodes] = useState<ReadonlySet<string>>(() => durableSession?.selectedNodes ?? new Set())
  const [selectedConstraints, setSelectedConstraints] = useState<ReadonlySet<string>>(() => durableSession?.selectedConstraints ?? new Set())
  const [interactionMode, setInteractionMode] = useState<'select' | 'pan'>(() => durableSession?.interactionMode ?? 'select')
  const [showToolbox, setShowToolbox] = useState(() => durableSession?.showToolbox ?? null)
  const [showMinimap, setShowMinimap] = useState(() => durableSession?.showMinimap ?? true)
  const [minimapHasRoom, setMinimapHasRoom] = useState(true)
  const [activeDataFlowId, setActiveDataFlowId] = useState<string | null>(() => durableSession?.activeDataFlowId ?? null)
  const [pauseAtStart, setPauseAtStart] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const [dataViewerOpen, setDataViewerOpen] = useState(false)
  const [connTrayCollapsed, setConnTrayCollapsed] = useState(true)
  const [activeDockTab, setActiveDockTab] = useState<ExecutionDockTab>('output')
  const [perfImportOpen, setPerfImportOpen] = useState(false)
  const [portabilityOpen, setPortabilityOpen] = useState(false)
  const [dfFocusTarget, setDfFocusTarget] = useState<{ readonly componentId: string; readonly seq: number; readonly openEditor?: boolean } | null>(null)
  const [availableScriptVariables, setAvailableScriptVariables] = useState<readonly SsisScriptVariableOption[] | undefined>(undefined)
  const [promoteScriptExec, setPromoteScriptExec] = useState<SsisExecutableDto | null>(null)
  const workspaceSolutionName = useServiceSelector(ssisStudio, s => solutionDisplayName(s.workspace))
  const [execActionBusy, setExecActionBusy] = useState(false)
  /** From the click on, so that the canvases know before anything of the run shows. */
  const [startingExecution, setStartingExecution] = useState(false)
  /** A run that has no answer yet: when it began, once every question before it was answered, and the run it takes the place of. */
  const [startingRun, setStartingRun] = useState<{ readonly requestedAtMs: number; readonly previousRunId: string | undefined } | null>(null)
  const startingExecutionRef = useRef(false)
  const launchAbortedRef = useRef(false)

  useEffect(() => {
    if (subTab === 'dataFlow' && !dataFlowEverOpened) setDataFlowEverOpened(true)
    if (subTab === 'eventHandlers' && !eventHandlersEverOpened) setEventHandlersEverOpened(true)
  }, [subTab, dataFlowEverOpened, eventHandlersEverOpened])

  // Event Handlers tab state
  const [ehTargetId, setEhTargetId] = useState(() => durableSession?.ehTargetId ?? '__package__')
  const [ehEventName, setEhEventName] = useState(() => durableSession?.ehEventName ?? 'OnError')

  // Persist durable UI state back into PackageDesignerSessionStore so tab unmount/remount restores exact sub-tab & selection.
  useEffect(() => {
    if (!durableSession) return
    durableSession.subTab = subTab
    durableSession.dataFlowEverOpened = dataFlowEverOpened
    durableSession.eventHandlersEverOpened = eventHandlersEverOpened
    durableSession.activeDataFlowId = activeDataFlowId
    durableSession.ehTargetId = ehTargetId
    durableSession.ehEventName = ehEventName
    durableSession.selectedNodes = selectedNodes
    durableSession.selectedConstraints = selectedConstraints
    durableSession.interactionMode = interactionMode
    durableSession.showToolbox = showToolbox
    durableSession.showMinimap = showMinimap
  }, [
    durableSession,
    subTab,
    dataFlowEverOpened,
    eventHandlersEverOpened,
    activeDataFlowId,
    ehTargetId,
    ehEventName,
    selectedNodes,
    selectedConstraints,
    interactionMode,
    showToolbox,
    showMinimap
  ])

  // Subscribe to durable store updates (e.g., background File > Save All or layout sidecar timer completing).
  useEffect(() => {
    if (!durableStore) return
    return durableStore.subscribe(packageId, () => {
      const live = durableStore.get(packageId)
      if (!live || live.disposed) return
      setSaving(live.saving)
      setLayoutSaving(live.layoutSaving)
      setSaveError(live.saveError)
      setDataFlowDirty(durableStore.isAnyDataFlowDirty(packageId))
      if (live.history) {
        historyRef.current = live.history
        setModel(live.history.current)
      }
      setRevisionTick(t => t + 1)
    })
  }, [durableStore, packageId])

  const lastNavSeqRef = useRef(0)
  const pendingOpenEditorNodeRef = useRef<string | null>(null)
  useEffect(() => {
    if (!model || !navigationRequest || navigationRequest.seq === lastNavSeqRef.current) return
    lastNavSeqRef.current = navigationRequest.seq
    setSubTab(navigationRequest.subTab)
    if (navigationRequest.subTab === 'dataFlow') {
      const dfTasks = collectDataFlowTasks(model.executables, model.eventHandlers)
      const norm = (v: string) => v.trim().replace(/^\{|\}$/g, '').replace(/^\\+|\\+$/g, '').toLowerCase()
      const dfCandidates = navigationRequest.dataFlowTaskCandidates?.length
        ? navigationRequest.dataFlowTaskCandidates
        : (navigationRequest.dataFlowTaskId ? [navigationRequest.dataFlowTaskId] : [])
      const resolvedDfId = (dfCandidates.length > 0
        ? findControlFlowExecutableMatchByCandidates(dfTasks, dfCandidates)?.id
        : undefined)
        ?? (navigationRequest.nodeId
          ? dfTasks.find(t => {
              const ref = norm(t.refId || '')
              const target = norm(navigationRequest.nodeId!)
              return (ref && (target === ref || target.startsWith(`${ref}\\`))) || norm(t.id) === target
            })?.id
          : undefined)
        ?? dfTasks[0]?.id
      if (resolvedDfId) setActiveDataFlowId(resolvedDfId)
      if (navigationRequest.nodeId) {
        const componentId = navigationRequest.nodeId.includes('::')
          ? navigationRequest.nodeId.slice(navigationRequest.nodeId.lastIndexOf('::') + 2)
          : navigationRequest.nodeId
        setDfFocusTarget(prev => ({
          componentId,
          seq: (prev?.seq ?? 0) + 1,
          ...(navigationRequest.openEditor ? { openEditor: true } : {})
        }))
      }
    } else if (navigationRequest.subTab === 'controlFlow' && (navigationRequest.nodeCandidates?.length || navigationRequest.nodeId)) {
      const cfCandidates = navigationRequest.nodeCandidates?.length
        ? navigationRequest.nodeCandidates
        : [navigationRequest.nodeId]
      const matched = findControlFlowExecutableMatchByCandidates(model.executables, cfCandidates)
      if (matched) {
        const targetNodeId = matched.id
        setSelectedNodes(new Set([targetNodeId]))
        setSelectedConstraints(new Set())
        if (navigationRequest.openEditor) {
          pendingOpenEditorNodeRef.current = targetNodeId
        }
        requestAnimationFrame(() => {
          cfCanvasHandleRef.current?.panToNode(targetNodeId)
        })
      }
    } else if (navigationRequest.subTab === 'eventHandlers') {
      if (navigationRequest.nodeId) setEhTargetId(navigationRequest.nodeId)
      setEhEventName('OnError')
    }
    if (navigationRequest.openTimeline) {
      setActiveDockTab('timeline')
      setOutputOpen(true)
    }
  }, [model, navigationRequest])

  // Inline on-canvas rename state
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null)
  useEffect(() => {
    setRenamingNodeId(null)
  }, [subTab, ehTargetId, ehEventName, activeDataFlowId, packageReloadSeq])
  useEffect(() => {
    if (!active) setRenamingNodeId(null)
  }, [active])
  // Active PR 3C-1 Calm Pro native editor / GenericPropertyGrid modal target
  const [editorTarget, setEditorTarget] = useState<SsisEditorModalTarget | null>(null)
  // PR 6B: Blueprint Save & Instantiate modals + Linked Shared Script Binding Inspector drawer
  const [saveBlueprintOpen, setSaveBlueprintOpen] = useState(false)
  const [saveBlueprintIds, setSaveBlueprintIds] = useState<readonly string[]>([])
  const [instantiateRequest, setInstantiateRequest] = useState<{
    readonly blueprint: SsisBlueprintSummaryView
    readonly position: Point
    readonly targetContainerId: string | null
  } | null>(null)
  const [bindingDrawer, setBindingDrawer] = useState<{
    readonly targetId: string
    readonly scriptName: string
    readonly sourcePath: string
    readonly isLinked: boolean
    readonly scan: SsisScriptScanContractView | null
    readonly loading: boolean
    readonly saving: boolean
    readonly detaching: boolean
  } | null>(null)

  const cfCanvasHandleRef = useRef<ControlFlowCanvasHandle | null>(null)
  const ehCanvasHandleRef = useRef<ControlFlowCanvasHandle | null>(null)
  const getActiveCanvasHandle = useCallback(
    () => (subTabRef.current === 'eventHandlers' ? ehCanvasHandleRef.current : cfCanvasHandleRef.current),
    []
  )
  const layoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const portabilityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingLayoutRef = useRef<SsisLayoutSidecarDto | null>(null)
  const authoritativeLayoutRef = useRef<SsisLayoutSidecarDto | null>(durableSession?.authoritativeLayout ?? null)
  const mountedRef = useRef(true)
  const scopeMutationGenRef = useRef(0)
  // C-10: Serialize in-flight Control Flow .dtsx saves and deduplicate rapid Ctrl+S
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const inFlightSaveRef = useRef<{ readonly logicalRev: number; readonly layoutRev: number; readonly promise: Promise<boolean> } | null>(null)

  const getAuthoritativeSidecar = useCallback((): SsisLayoutSidecarDto => {
    if (durableStore) return durableStore.getAuthoritativeSidecar(packageId)
    return authoritativeLayoutRef.current ?? historyRef.current?.current.layout ?? {
      schemaVersion: 1,
      packageName: graphMeta?.packageName || packageName,
      seededFromDesignTime: false,
      controlFlow: emptyCanvasLayout,
      dataFlows: {},
      eventHandlers: {}
    }
  }, [durableStore, graphMeta?.packageName, packageId, packageName])

  const handleDataFlowSidecarLayoutUpdated = useCallback((
    taskKey: string,
    taskLayout: SsisCanvasLayoutDto,
    seededFromDesignTime?: boolean
  ): SsisLayoutSidecarDto => {
    if (durableStore) {
      const merged = durableStore.mergeDataFlowSidecarLayout(packageId, taskKey, taskLayout, seededFromDesignTime)
      authoritativeLayoutRef.current = merged
      return merged
    }
    const base = getAuthoritativeSidecar()
    const merged: SsisLayoutSidecarDto = {
      ...base,
      ...(seededFromDesignTime !== undefined ? { seededFromDesignTime } : {}),
      dataFlows: {
        ...base.dataFlows,
        [taskKey]: taskLayout
      }
    }
    authoritativeLayoutRef.current = merged
    if (historyRef.current) {
      const curLayout = historyRef.current.current.layout
      historyRef.current.replaceLayoutInPlace({
        ...curLayout,
        ...(seededFromDesignTime !== undefined ? { seededFromDesignTime } : {}),
        dataFlows: merged.dataFlows
      })
    }
    return merged
  }, [durableStore, getAuthoritativeSidecar, packageId])

  const schedulePortabilityAnalyze = useCallback((targetIdOverride?: string, delayMs = 150) => {
    if (portabilityTimerRef.current) {
      clearTimeout(portabilityTimerRef.current)
      portabilityTimerRef.current = null
    }
    if (delayMs <= 0) {
      void ssisStudio.analyzePortability(packageId, targetIdOverride)
      return
    }
    portabilityTimerRef.current = setTimeout(() => {
      portabilityTimerRef.current = null
      if (mountedRef.current) {
        void ssisStudio.analyzePortability(packageId, targetIdOverride)
      }
    }, delayMs)
  }, [packageId, ssisStudio])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (portabilityTimerRef.current) {
        clearTimeout(portabilityTimerRef.current)
        portabilityTimerRef.current = null
      }
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
        // Flush any pending debounced .varia.json layout save cleanly on unmount
        const pending = pendingLayoutRef.current
        pendingLayoutRef.current = null
        if (pending) {
          const auth = authoritativeLayoutRef.current
          const merged = auth ? { ...pending, dataFlows: auth.dataFlows } : pending
          void ssisStudio.savePackageLayout({ packageId, layout: merged }).catch(() => {})
        }
      }
      // P0-13: Detach/scrub Data Viewers on standalone unmount; durable store handles scrubbing strictly on explicit package close.
      if (!durableStore) {
        ssisStudio.detachActiveDataViewers(packageId)
        ssisStudio.scrubDataViewers(packageId)
      }
    }
  }, [durableStore, packageId, ssisStudio])

  const pruneSelectionAgainst = useCallback((nextModel: PackageDesignerModel) => {
    const valid = collectModelEntityIds(nextModel)
    setSelectedNodes(prev => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (valid.nodes.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
    setSelectedConstraints(prev => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (valid.constraints.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [])

  /** Shows the package in Properties, even while it is pinned, once its item is not in the version just read. */
  const leaveGoneTarget = useCallback((read: PackageDesignerModel, name: string) => {
    ssisDocuments?.properties.replaceTargetIf(
      target => target.kind !== 'connection' && target.kind !== 'project' && target.packageId === packageId && !packageHasPropertyTarget(read, name, target),
      { kind: 'package', packageId, ...(projectId ? { projectId } : {}), packageName: name }
    )
  }, [packageId, projectId, ssisDocuments])

  /** The package version a tab without the session store was read from; the store keeps its own. */
  const fileSha256Ref = useRef<string | undefined>(undefined)
  /** Takes a version of the package file in the place of the canvas and its Undo. */
  const showPackageGraph = useCallback((loaded: SsisPackageGraphDto, { changedOnDisk = false }: { readonly changedOnDisk?: boolean } = {}): void => {
    const nextModel: PackageDesignerModel = {
      executables: loaded.executables,
      precedenceConstraints: loaded.precedenceConstraints,
      eventHandlers: loaded.eventHandlers,
      layout: loaded.layout,
      packageProperties: loaded.packageProperties
    }
    const nextMeta: PackageGraphMeta = {
      packageName: loaded.packageName,
      relativePath: loaded.relativePath,
      dtsId: loaded.dtsId,
      refId: loaded.refId,
      protectionLevel: loaded.protectionLevel,
      packageProperties: loaded.packageProperties,
      ...(loaded.fileSha256 ? { fileSha256: loaded.fileSha256 } : {})
    }
    const nextHistory = new ControlFlowHistory(nextModel)
    fileSha256Ref.current = loaded.fileSha256
    authoritativeLayoutRef.current = loaded.layout
    historyRef.current = nextHistory
    setLoadError('')
    setLoadErrorCode('')
    const dfTasks = collectDataFlowTasks(loaded.executables, loaded.eventHandlers)
    if (durableStore) {
      const sess = durableStore.ensure(packageId, packageName, projectId)
      sess.loaded = true
      sess.graphMeta = nextMeta
      sess.history = nextHistory
      sess.authoritativeLayout = loaded.layout
      sess.activeDataFlowId = sess.activeDataFlowId && dfTasks.some(t => t.id === sess.activeDataFlowId)
        ? sess.activeDataFlowId
        : (dfTasks[0]?.id ?? null)
      durableStore.syncControlFlowDirty(packageId)
    }
    if (changedOnDisk) setFileReads(count => count + 1)
    pruneSelectionAgainst(nextModel)
    setGraphMeta(nextMeta)
    setModel(nextModel)
    leaveGoneTarget(nextModel, loaded.packageName)
    setActiveDataFlowId(prev => (prev && dfTasks.some(t => t.id === prev) ? prev : (dfTasks[0]?.id ?? null)))
    setRevisionTick(t => t + 1)
  }, [durableStore, packageId, packageName, projectId, pruneSelectionAgainst, leaveGoneTarget])

  const reloadPackageGraph = useCallback((options?: { readonly changedOnDisk?: boolean }): Promise<void> => withoutLink(async () => {
    scopeMutationGenRef.current += 1
    const loaded = await ssisStudio.loadPackageGraph(packageId)
    if (mountedRef.current) showPackageGraph(loaded, options)
  }), [packageId, showPackageGraph, ssisStudio, withoutLink])

  // Reload open package canvas cleanly from disk after an external disk mutation (e.g., opt-in Blueprint Re-apply).
  // Without a model in the session the tab reads the file anyway, so an earlier reload is not one for it.
  const lastReloadSeqRef = useRef(durableSession?.loaded ? durableSession.lastReloadSeq : packageReloadSeq)
  useEffect(() => {
    if (packageReloadSeq === lastReloadSeqRef.current) return
    lastReloadSeqRef.current = packageReloadSeq
    if (durableSession) durableSession.lastReloadSeq = packageReloadSeq
    if (packageReloadSeq === 0) return
    if (durableStore) {
      durableStore.cancelPendingControlFlowLayout(packageId)
    }
    if (layoutTimerRef.current) {
      clearTimeout(layoutTimerRef.current)
      layoutTimerRef.current = null
    }
    pendingLayoutRef.current = null
    void reloadPackageGraph({ changedOnDisk: true }).then(() => {
      if (mountedRef.current) {
        void ssisStudio.lintPackage(packageId)
        schedulePortabilityAnalyze(undefined, 150)
      }
    }).catch(error => {
      if (mountedRef.current) {
        // Retry has to read the file, not bring back the version the session still holds.
        if (durableSession) durableSession.loaded = false
        setLoadError(error instanceof Error ? error.message : 'Could not reload updated SSIS package.')
        setLoadErrorCode(error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '')
      }
    })
  }, [durableSession, durableStore, packageReloadSeq, packageId, reloadPackageGraph, ssisStudio, schedulePortabilityAnalyze])

  useEffect(() => {
    // Hydrate immediately from durable session store if already loaded (preserves edits, undo stack & cameras across tab switches).
    const existing = durableStore?.get(packageId)
    if (existing?.loaded && existing.history && existing.graphMeta) {
      historyRef.current = existing.history
      authoritativeLayoutRef.current = existing.authoritativeLayout ?? existing.history.current.layout
      setGraphMeta(existing.graphMeta)
      setModel(existing.history.current)
      setSubTab(existing.subTab)
      setDataFlowEverOpened(existing.dataFlowEverOpened)
      setEventHandlersEverOpened(existing.eventHandlersEverOpened)
      setActiveDataFlowId(existing.activeDataFlowId)
      setEhTargetId(existing.ehTargetId)
      setEhEventName(existing.ehEventName)
      setSelectedNodes(existing.selectedNodes)
      setSelectedConstraints(existing.selectedConstraints)
      setInteractionMode(existing.interactionMode)
      setShowToolbox(existing.showToolbox)
      setShowMinimap(existing.showMinimap)
      setDataFlowDirty(durableStore!.isAnyDataFlowDirty(packageId))
      setSaving(existing.saving)
      setLayoutSaving(existing.layoutSaving)
      setSaveError(existing.saveError)
      setLoadError('')
      setLoadErrorCode('')
      setLoading(false)
      durableStore!.syncControlFlowDirty(packageId)
      setRevisionTick(t => t + 1)
      return
    }

    let cancelled = false
    setLoading(true)
    setLoadError('')
    setLoadErrorCode('')
    void withoutLink(async () => {
      const loaded = await ssisStudio.loadPackageGraph(packageId)
      if (cancelled) return
      const initial: PackageDesignerModel = {
        executables: loaded.executables,
        precedenceConstraints: loaded.precedenceConstraints,
        eventHandlers: loaded.eventHandlers,
        layout: loaded.layout,
        packageProperties: loaded.packageProperties
      }
      const nextMeta: PackageGraphMeta = {
        packageName: loaded.packageName,
        relativePath: loaded.relativePath,
        dtsId: loaded.dtsId,
        refId: loaded.refId,
        protectionLevel: loaded.protectionLevel,
        packageProperties: loaded.packageProperties,
        ...(loaded.fileSha256 ? { fileSha256: loaded.fileSha256 } : {})
      }
      const nextHistory = new ControlFlowHistory(initial)
      fileSha256Ref.current = loaded.fileSha256
      authoritativeLayoutRef.current = loaded.layout
      historyRef.current = nextHistory
      const dfTasks = collectDataFlowTasks(loaded.executables, loaded.eventHandlers)
      const defaultDfId = dfTasks[0]?.id ?? null
      if (durableStore) {
        const sess = durableStore.ensure(packageId, packageName, projectId, initialSubTab)
        sess.loaded = true
        sess.graphMeta = nextMeta
        sess.history = nextHistory
        sess.authoritativeLayout = loaded.layout
        sess.activeDataFlowId = sess.activeDataFlowId && dfTasks.some(t => t.id === sess.activeDataFlowId)
          ? sess.activeDataFlowId
          : defaultDfId
        sess.lastReloadSeq = packageReloadSeq
        durableStore.syncControlFlowDirty(packageId)
      }
      setGraphMeta(nextMeta)
      setModel(initial)
      setFileReads(count => count + 1)
      // Retry of a failed reload comes here too, and keeps what the reload would have kept.
      pruneSelectionAgainst(initial)
      leaveGoneTarget(initial, loaded.packageName)
      setActiveDataFlowId(prev => (prev && dfTasks.some(t => t.id === prev) ? prev : defaultDfId))
      setRevisionTick(t => t + 1)
      setLoading(false)
      // Run 100% offline zero-COM static linter & portability analyzer on open (safe in Restricted Mode; NEVER auto-runs live COM Validate).
      void ssisStudio.lintPackage(packageId)
      schedulePortabilityAnalyze(undefined, 120)
    }).catch(error => {
      if (cancelled) return
      setLoadError(error instanceof Error ? error.message : 'Could not load SSIS package.')
      setLoadErrorCode(error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '')
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [durableStore, initialSubTab, packageId, packageName, projectId, loadRetrySeq, pruneSelectionAgainst, leaveGoneTarget, ssisStudio, withoutLink, schedulePortabilityAnalyze])

  // Debounced Clean-Git layout-only save (writes strictly to .varia/<Package>.dtsx.varia.json, NEVER touches .dtsx!)
  const scheduleLayoutSave = useCallback((nextLayout: SsisLayoutSidecarDto, options?: { readonly replaceDataFlows?: boolean }) => {
    if (durableStore) {
      durableStore.scheduleControlFlowLayoutSave(packageId, nextLayout, options)
      authoritativeLayoutRef.current = durableStore.get(packageId)?.authoritativeLayout ?? nextLayout
      return
    }
    const auth = authoritativeLayoutRef.current
    // H-11: Preserve authoritative Data Flow layouts unless an explicit rename/reparent rekey replaced them.
    const merged: SsisLayoutSidecarDto = auth && !options?.replaceDataFlows
      ? { ...nextLayout, dataFlows: auth.dataFlows }
      : nextLayout
    authoritativeLayoutRef.current = merged
    if (layoutTimerRef.current) clearTimeout(layoutTimerRef.current)
    pendingLayoutRef.current = merged
    layoutTimerRef.current = setTimeout(() => {
      layoutTimerRef.current = null
      const pending = pendingLayoutRef.current
      pendingLayoutRef.current = null
      if (!mountedRef.current || !pending) return
      const latestAuth = authoritativeLayoutRef.current
      const payload = latestAuth ? { ...pending, dataFlows: latestAuth.dataFlows } : pending
      const savedLayoutRev = historyRef.current?.layoutRevision
      setLayoutSaving(true)
      void ssisStudio.savePackageLayout({ packageId, layout: payload }).then(() => {
        if (!mountedRef.current) return
        if (historyRef.current && savedLayoutRev !== undefined) {
          historyRef.current.markLayoutSaved(savedLayoutRev)
        }
        setLayoutSaving(false)
        setRevisionTick(t => t + 1)
      }).catch(error => {
        if (!mountedRef.current) return
        setLayoutSaving(false)
        setSaveError(error instanceof Error ? error.message : 'Could not save canvas layout sidecar.')
      })
    }, 350)
  }, [durableStore, packageId, ssisStudio])

  const saveLogicalPackage = useCallback((): Promise<boolean> => {
    if (durableStore) {
      return durableStore.saveLogicalPackage(packageId)
    }
    const hist = historyRef.current
    if (!hist) return Promise.resolve(true)
    const requestedLogicalRev = hist.logicalRevision
    const requestedLayoutRev = hist.layoutRevision
    // C-10: Deduplicate rapid double Ctrl+S targeting the exact same revision.
    const existing = inFlightSaveRef.current
    if (existing && existing.logicalRev === requestedLogicalRev && existing.layoutRev === requestedLayoutRev) {
      return existing.promise
    }

    const runSave = async (): Promise<boolean> => {
      const liveHist = historyRef.current
      if (!liveHist) return true
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
      }
      pendingLayoutRef.current = null
      const cur = liveHist.current
      const latestAuth = authoritativeLayoutRef.current
      const mergedLayout = latestAuth ? { ...cur.layout, dataFlows: latestAuth.dataFlows } : cur.layout
      authoritativeLayoutRef.current = mergedLayout
      const savedLogicalRev = liveHist.logicalRevision
      const savedLayoutRev = liveHist.layoutRevision
      if (mountedRef.current) {
        setSaving(true)
        setSaveError('')
      }
      try {
        const effectivePackageProps = cur.packageProperties ?? graphMeta?.packageProperties
        const savedResult = await ssisStudio.savePackageGraph({
          packageId,
          ...(effectivePackageProps ? { packageProperties: effectivePackageProps } : {}),
          executables: cur.executables,
          precedenceConstraints: cur.precedenceConstraints,
          eventHandlers: cur.eventHandlers,
          layout: mergedLayout,
          cleanGitMode: !mergedLayout.seededFromDesignTime,
          ...(fileSha256Ref.current ? { baseSha256: fileSha256Ref.current } : {})
        })
        if (savedResult.fileSha256) fileSha256Ref.current = savedResult.fileSha256
        if (!mountedRef.current) return true
        if (effectivePackageProps) {
          const nextProtection = savedResult.protectionLevel ?? effectivePackageProps.protectionLevel
          setGraphMeta(prev => (prev ? {
            ...prev,
            protectionLevel: nextProtection,
            packageProperties: { ...effectivePackageProps, protectionLevel: nextProtection }
          } : prev))
        }
        liveHist.markLogicalSaved(savedLogicalRev, cur)
        if (!liveHist.isLogicalDirty) {
          ssisStudio.markDocumentClean(`pkg:${packageId}`)
        }
        liveHist.markLayoutSaved(savedLayoutRev)
        setSaving(false)
        setRevisionTick(t => t + 1)
        void ssisStudio.lintPackage(packageId)
        schedulePortabilityAnalyze(undefined, 150)
        return true
      } catch (error) {
        if (mountedRef.current) {
          setSaving(false)
          setSaveError(saveFailureText(error, 'Could not save SSIS package.'))
        }
        return false
      }
    }

    const chained = saveChainRef.current.then(runSave, runSave)
    const entry = { logicalRev: requestedLogicalRev, layoutRev: requestedLayoutRev, promise: chained }
    inFlightSaveRef.current = entry
    saveChainRef.current = chained.then(() => undefined, () => undefined)
    void chained.finally(() => {
      if (inFlightSaveRef.current === entry) {
        inFlightSaveRef.current = null
      }
    })
    return chained
  }, [durableStore, packageId, ssisStudio, schedulePortabilityAnalyze])

  /** Saves without waiting for a link, as only the link itself may. */
  const savePackageForLink = useCallback(async (): Promise<boolean> => {
    if (durableStore) {
      return durableStore.saveAllForPackage(packageId)
    }
    if (historyRef.current?.isLogicalDirty) {
      const cfOk = await saveLogicalPackage()
      if (!cfOk || !mountedRef.current) return false
    }
    if (flushDataFlowDirtyRef.current) {
      const dfOk = await flushDataFlowDirtyRef.current()
      if (!dfOk || !mountedRef.current) return false
    }
    return true
  }, [durableStore, packageId, saveLogicalPackage])

  // H-12: Flush BOTH Control Flow and all dirty Data Flow task sessions sequentially before Run / Validate / WinForms / Save.
  const ensureAllPackageChangesSaved = useCallback((): Promise<boolean> => withoutLink(savePackageForLink), [savePackageForLink, withoutLink])

  const saveOpenEditorsAndPackage = useCallback(async (): Promise<boolean> => {
    const editorDocs = (ssisStudio.getSnapshot().dirtyDocuments ?? []).filter(doc => isSsisEditorDirtyDoc(doc.id, packageId))
    for (const doc of editorDocs) {
      const applied = ssisStudio.dirtyCloseGuard ? await ssisStudio.dirtyCloseGuard.saveDocument(doc.id) : true
      if (!applied || !mountedRef.current) return false
    }
    return ensureAllPackageChangesSaved()
  }, [ensureAllPackageChangesSaved, packageId, ssisStudio])

  const confirmOpenEditors = useCallback(async (ignoreDirtyDocId?: string): Promise<boolean> => {
    const hasDirtyEditors = (ssisStudio.getSnapshot().dirtyDocuments ?? []).some(
      doc => isSsisEditorDirtyDoc(doc.id, packageId) && doc.id !== ignoreDirtyDocId
    )
    if (hasDirtyEditors) {
      const confirmed = await ssisStudio.confirmPackageEditorsDirty(packageId)
      if (!confirmed || !mountedRef.current) return false
    }
    return true
  }, [packageId, ssisStudio])

  const prepareExecution = useCallback(async (action: 'run' | 'validate'): Promise<boolean> => {
    const current = () => mountedRef.current && (action !== 'run' || !launchAbortedRef.current)
    if (!await confirmOpenEditors() || !current()) return false
    if (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => doc.id.startsWith('ssis-script:'))
      && !await ssisStudio.confirmScriptSaves(packageId, action, current)) return false
    return current() && await ensureAllPackageChangesSaved() && current()
  }, [confirmOpenEditors, ensureAllPackageChangesSaved, ssisStudio, packageId])

  /** The same for another editor of a task, which gets it as the saved package has it: applying the open editor may have renamed it. */
  const saveForEditorOf = useCallback(async (exec: SsisExecutableDto, ignoreDirtyDocId?: string): Promise<SsisExecutableDto | null> => {
    const live = (item: SsisExecutableDto) => (historyRef.current && findExecutableAnywhere(historyRef.current.current, item.id)?.executable) ?? item
    if (!await confirmOpenEditors(ignoreDirtyDocId)) return null
    // A task without a DTSID is known by its RefId, which a rename changes once it is saved.
    const applied = live(exec)
    if (!await ensureAllPackageChangesSaved() || !mountedRef.current) return null
    return live(applied)
  }, [confirmOpenEditors, ensureAllPackageChangesSaved])

  const isLogicalDirty = historyRef.current?.isLogicalDirty ?? false
  const logicalRevision = historyRef.current?.logicalRevision ?? 0
  const fallbackDirtyDisposerRef = useRef<{ readonly revision: number; readonly name: string; readonly projectId: string | undefined; dispose(): void } | null>(null)
  const saveLogicalPackageRef = useRef(saveLogicalPackage)
  saveLogicalPackageRef.current = saveLogicalPackage
  const packageDirtyMetaRef = useRef({ packageName, projectId, graphPackageName: graphMeta?.packageName })
  packageDirtyMetaRef.current = { packageName, projectId, graphPackageName: graphMeta?.packageName }

  const syncControlFlowDirty = useCallback(() => {
    if (durableStore) {
      durableStore.syncControlFlowDirty(packageId)
      return
    }
    const hist = historyRef.current
    const docId = `pkg:${packageId}`
    if (!hist?.isLogicalDirty) {
      if (fallbackDirtyDisposerRef.current) {
        fallbackDirtyDisposerRef.current.dispose()
        fallbackDirtyDisposerRef.current = null
      }
      ssisStudio.markDocumentClean(docId)
      return
    }
    const rev = hist.logicalRevision
    const meta = packageDirtyMetaRef.current
    const name = meta.graphPackageName ? `${meta.graphPackageName}.dtsx` : meta.packageName
    const existing = fallbackDirtyDisposerRef.current
    if (!existing || existing.revision !== rev || existing.name !== name || existing.projectId !== meta.projectId) {
      const disp = ssisStudio.registerDirtyDocument({
        id: docId,
        name,
        ...(meta.projectId ? { projectId: meta.projectId } : {}),
        revision: rev
      }, () => saveLogicalPackageRef.current())
      fallbackDirtyDisposerRef.current = { revision: rev, name, projectId: meta.projectId, dispose: () => disp.dispose() }
      existing?.dispose()
    }
  }, [durableStore, packageId, ssisStudio])

  // Integrate with PR 2A's dirty SSIS close guard ONLY when logical .dtsx XML is dirty (Clean Git!).
  // When backed by PackageDesignerSessionStore, dirty registrations survive React unmount until explicit package close.
  useEffect(() => {
    syncControlFlowDirty()
  }, [syncControlFlowDirty, isLogicalDirty, logicalRevision, packageName, projectId, graphMeta?.packageName])

  useEffect(() => () => {
    fallbackDirtyDisposerRef.current?.dispose()
    fallbackDirtyDisposerRef.current = null
  }, [durableStore, packageId, ssisStudio])

  // Helpers to read/write the currently active scope (Control Flow root vs active Event Handler)
  const activeScope = useMemo((): {
    readonly scopeKey: string
    readonly handlerId?: string
    readonly state: GraphScopeState
    readonly handlerExists: boolean
  } | null => {
    if (!model || !graphMeta) return null
    if (subTab === 'controlFlow') {
      return {
        scopeKey: graphMeta.refId || 'Package',
        handlerExists: true,
        state: {
          executables: model.executables,
          precedenceConstraints: model.precedenceConstraints,
          layout: model.layout.controlFlow
        }
      }
    }
    if (subTab === 'eventHandlers') {
      const targets = listEventHandlerTargets(graphMeta.packageName, graphMeta.refId, model.eventHandlers, model.executables)
      const target = targets.find(t => t.targetId === ehTargetId) ?? targets[0]!
      const handler = target.eventHandlers.find(eh => eh.eventName.toLowerCase() === ehEventName.toLowerCase())
      const scopeKey = handler?.refId || `${target.targetRefId}.EventHandlers[${ehEventName}]`
      const layout = model.layout.eventHandlers[scopeKey] ?? (handler ? model.layout.eventHandlers[handler.id] : undefined) ?? emptyCanvasLayout
      return {
        scopeKey,
        ...(handler ? { handlerId: handler.id } : {}),
        handlerExists: !!handler,
        state: handler
          ? { executables: handler.executables, precedenceConstraints: handler.precedenceConstraints, layout }
          : { executables: [], precedenceConstraints: [], layout }
      }
    }
    return null
  }, [model, graphMeta, subTab, ehTargetId, ehEventName])

  const commitScopeMutation = useCallback((
    kind: 'logical' | 'layout',
    transform: (scope: GraphScopeState, scopeKey: string) => GraphScopeState,
    postLayoutTransform?: (layout: SsisLayoutSidecarDto) => SsisLayoutSidecarDto
  ) => {
    const hist = historyRef.current
    if (!hist || !graphMeta || refuseEdit()) return
    const cur = hist.current

    const authDataFlows = authoritativeLayoutRef.current?.dataFlows ?? cur.layout.dataFlows
    let nextModel: PackageDesignerModel
    if (subTab === 'controlFlow') {
      const scopeKey = graphMeta.refId || 'Package'
      const prevScope: GraphScopeState = {
        executables: cur.executables,
        precedenceConstraints: cur.precedenceConstraints,
        layout: cur.layout.controlFlow
      }
      const nextScope = transform(prevScope, scopeKey)
      // Short-circuit no-op mutations so rejected operations never dirty .dtsx or pollute Undo
      if (
        nextScope === prevScope
        || (
          nextScope.executables === prevScope.executables
          && nextScope.precedenceConstraints === prevScope.precedenceConstraints
          && nextScope.layout === prevScope.layout
        )
      ) {
        return
      }
      // H-11: Always carry authoritative Data Flow layouts forward into new Control Flow frames!
      const baseLayout: SsisLayoutSidecarDto = {
        ...cur.layout,
        dataFlows: authDataFlows,
        controlFlow: nextScope.layout
      }
      nextModel = {
        ...cur,
        executables: nextScope.executables,
        precedenceConstraints: nextScope.precedenceConstraints,
        layout: postLayoutTransform ? postLayoutTransform(baseLayout) : baseLayout
      }
    } else if (subTab === 'eventHandlers') {
      const targets = listEventHandlerTargets(graphMeta.packageName, graphMeta.refId, cur.eventHandlers, cur.executables)
      const target = targets.find(t => t.targetId === ehTargetId) ?? targets[0]!
      const existingHandler = target.eventHandlers.find(eh => eh.eventName.toLowerCase() === ehEventName.toLowerCase())
      if (!existingHandler) return
      const scopeKey = existingHandler.refId || `${target.targetRefId}.EventHandlers[${ehEventName}]`
      const curLayout = cur.layout.eventHandlers[scopeKey] ?? cur.layout.eventHandlers[existingHandler.id] ?? emptyCanvasLayout
      const prevScope: GraphScopeState = {
        executables: existingHandler.executables,
        precedenceConstraints: existingHandler.precedenceConstraints,
        layout: curLayout
      }
      const nextScope = transform(prevScope, scopeKey)
      if (
        nextScope === prevScope
        || (
          nextScope.executables === prevScope.executables
          && nextScope.precedenceConstraints === prevScope.precedenceConstraints
          && nextScope.layout === prevScope.layout
        )
      ) {
        return
      }

      const updateHandler = (list: readonly SsisEventHandlerDto[]): readonly SsisEventHandlerDto[] =>
        list.map(eh => eh.id === existingHandler.id ? {
          ...eh,
          executables: nextScope.executables,
          precedenceConstraints: nextScope.precedenceConstraints
        } : eh)

      const updateExecHandlers = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
        list.map(exec => {
          if (exec.id === target.targetId) {
            return { ...exec, eventHandlers: updateHandler(exec.eventHandlers) }
          }
          if (exec.executables.length > 0) {
            const nextChildren = updateExecHandlers(exec.executables)
            if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
          }
          return exec
        })

      const baseLayout: SsisLayoutSidecarDto = {
        ...cur.layout,
        dataFlows: authDataFlows,
        eventHandlers: { ...cur.layout.eventHandlers, [scopeKey]: nextScope.layout }
      }
      nextModel = {
        ...cur,
        executables: target.isPackage ? cur.executables : updateExecHandlers(cur.executables),
        eventHandlers: target.isPackage ? updateHandler(cur.eventHandlers) : cur.eventHandlers,
        layout: postLayoutTransform ? postLayoutTransform(baseLayout) : baseLayout
      }
    } else {
      return
    }

    if (kind === 'logical') {
      authoritativeLayoutRef.current = nextModel.layout
      if (durableSession) durableSession.authoritativeLayout = nextModel.layout
      hist.pushLogical(nextModel)
      syncControlFlowDirty()
    } else {
      authoritativeLayoutRef.current = nextModel.layout
      if (durableSession) durableSession.authoritativeLayout = nextModel.layout
      hist.pushLayout(nextModel)
      scheduleLayoutSave(nextModel.layout, postLayoutTransform ? { replaceDataFlows: true } : undefined)
    }
    setModel(nextModel)
    setRevisionTick(t => t + 1)
  }, [durableSession, graphMeta, subTab, ehTargetId, ehEventName, scheduleLayoutSave, syncControlFlowDirty, refuseEdit])

  const syncDataFlowsAcrossHistoryStep = useCallback((
    beforeModel: PackageDesignerModel,
    afterModel: PackageDesignerModel
  ): { readonly layout: SsisLayoutSidecarDto; readonly dataFlowsChanged: boolean } => {
    const authDataFlows = authoritativeLayoutRef.current?.dataFlows
    if (!authDataFlows) return { layout: afterModel.layout, dataFlowsChanged: false }
    // H-10 / H-11: Rekey authoritative Data Flow layouts (and their inner component node keys)
    // whenever Control Flow Undo/Redo renames or reparents a Data Flow Task or ancestor container.
    const beforeTasks = collectDataFlowTasks(beforeModel.executables, beforeModel.eventHandlers)
    const afterById = new Map(collectDataFlowTasks(afterModel.executables, afterModel.eventHandlers).map(t => [t.id, t]))
    const changes: { readonly oldRefId: string; readonly newRefId: string }[] = []
    for (const prevTask of beforeTasks) {
      const nextTask = afterById.get(prevTask.id)
      if (!nextTask) continue
      const oldRef = prevTask.refId || prevTask.id
      const newRef = nextTask.refId || nextTask.id
      if (oldRef && newRef && oldRef !== newRef) {
        changes.push({ oldRefId: oldRef, newRefId: newRef })
      }
    }
    const { dataFlows, changed } = rekeyDataFlowLayoutsForChanges(authDataFlows, changes)
    return {
      layout: { ...afterModel.layout, dataFlows },
      dataFlowsChanged: changed
    }
  }, [])

  const handleUndo = useCallback(() => {
    const hist = historyRef.current
    if (!hist?.canUndo || refuseEdit()) return
    const beforeModel = hist.current
    const prev = hist.undo()
    if (!prev) return
    // H-10 / H-11: Preserve and rekey authoritative Data Flow layouts across Control Flow Undo.
    const { layout: mergedLayout, dataFlowsChanged } = syncDataFlowsAcrossHistoryStep(beforeModel, prev)
    authoritativeLayoutRef.current = mergedLayout
    if (durableSession) durableSession.authoritativeLayout = mergedLayout
    hist.replaceLayoutInPlace(mergedLayout)
    if (durableStore) durableStore.syncControlFlowDirty(packageId)
    const syncedPrev: PackageDesignerModel = { ...prev, layout: mergedLayout }
    setRenamingNodeId(null)
    setModel(syncedPrev)
    pruneSelectionAgainst(syncedPrev)
    setRevisionTick(t => t + 1)
    if (dataFlowsChanged) {
      scheduleLayoutSave(mergedLayout, { replaceDataFlows: true })
    } else if (!hist.isLayoutDirty) {
      if (durableStore) durableStore.cancelPendingControlFlowLayout(packageId)
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
      }
      pendingLayoutRef.current = null
    } else if (prev.layout !== beforeModel.layout) {
      scheduleLayoutSave(mergedLayout)
    }
  }, [durableSession, durableStore, packageId, syncDataFlowsAcrossHistoryStep, scheduleLayoutSave, pruneSelectionAgainst])

  const handleRedo = useCallback(() => {
    const hist = historyRef.current
    if (!hist?.canRedo || refuseEdit()) return
    const beforeModel = hist.current
    const next = hist.redo()
    if (!next) return
    // H-10 / H-11: Preserve and rekey authoritative Data Flow layouts across Control Flow Redo.
    const { layout: mergedLayout, dataFlowsChanged } = syncDataFlowsAcrossHistoryStep(beforeModel, next)
    authoritativeLayoutRef.current = mergedLayout
    if (durableSession) durableSession.authoritativeLayout = mergedLayout
    hist.replaceLayoutInPlace(mergedLayout)
    if (durableStore) durableStore.syncControlFlowDirty(packageId)
    const syncedNext: PackageDesignerModel = { ...next, layout: mergedLayout }
    setRenamingNodeId(null)
    setModel(syncedNext)
    pruneSelectionAgainst(syncedNext)
    setRevisionTick(t => t + 1)
    if (dataFlowsChanged) {
      scheduleLayoutSave(mergedLayout, { replaceDataFlows: true })
    } else if (!hist.isLayoutDirty) {
      if (durableStore) durableStore.cancelPendingControlFlowLayout(packageId)
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
      }
      pendingLayoutRef.current = null
    } else if (next.layout !== beforeModel.layout) {
      scheduleLayoutSave(mergedLayout)
    }
  }, [durableSession, durableStore, packageId, syncDataFlowsAcrossHistoryStep, scheduleLayoutSave, pruneSelectionAgainst])

  const handleUndoRef = useRef(handleUndo)
  handleUndoRef.current = handleUndo
  // The move that the notice about removed constraints is about, by its place in the history.
  const constraintNoticeRef = useRef<{ readonly history: ControlFlowHistory; readonly revision: number; readonly withoutUndo?: boolean } | null>(null)
  const constraintNoticeKey = `ssis:constraints:${packageId}`
  const noticeRemovedConstraints = useCallback((count: number) => {
    const history = historyRef.current
    if (!history) return
    const revision = history.layoutRevision
    constraintNoticeRef.current = { history, revision }
    notifications?.notify({
      key: constraintNoticeKey,
      severity: 'info',
      message: count === 1
        ? '1 precedence constraint removed. It cannot cross a container border.'
        : `${count} precedence constraints removed. They cannot cross a container border.`,
      actions: [{
        label: 'Undo',
        run: () => { if (historyRef.current === history && history.layoutRevision === revision) handleUndoRef.current() }
      }]
    })
  }, [notifications, constraintNoticeKey])

  // Its Undo would take back another change after the next one, and the notice is no longer true once the move is undone.
  useEffect(() => {
    const notice = constraintNoticeRef.current, history = historyRef.current
    if (!notice || (history === notice.history && history.layoutRevision === notice.revision)) return
    if (history === notice.history && history.layoutRevision > notice.revision) {
      if (notice.withoutUndo) return
      constraintNoticeRef.current = { ...notice, withoutUndo: true }
      notifications?.dropActions(constraintNoticeKey)
      return
    }
    constraintNoticeRef.current = null
    notifications?.dismissByKey(constraintNoticeKey, { silent: true })
  }, [model, revisionTick, notifications, constraintNoticeKey])
  useEffect(() => () => {
    if (constraintNoticeRef.current) notifications?.dropActions(constraintNoticeKey)
  }, [notifications, constraintNoticeKey])

  /** Selects items, such as those just added to the canvas, and brings them into view. */
  const selectAdded = useCallback((ids: readonly string[]) => {
    setSelectedNodes(new Set(ids))
    setSelectedConstraints(new Set())
    getActiveCanvasHandle()?.revealNodes(ids)
  }, [getActiveCanvasHandle])

  /** The arrow key that is down selected the first item, so holding it does not move that. */
  const pressSelectedRef = useRef(false)
  const handleSelectBeside = useCallback((step: 1 | -1) => {
    const id = getActiveCanvasHandle()?.nodeBeside(step)
    if (id) selectAdded([id])
  }, [getActiveCanvasHandle, selectAdded])

  const handleDropToolboxItem = useCallback((kind: SsisExecutableKind, position: Point, parentContainerId: string | null) => {
    let createdId = ''
    commitScopeMutation('logical', (scope, scopeKey) => {
      const res = addExecutableFromToolbox(scope, kind, position, parentContainerId, scopeKey)
      createdId = res.created.id
      return res.state
    })
    if (createdId) selectAdded([createdId])
  }, [commitScopeMutation, selectAdded])

  const handleDropExtensionTask = useCallback((extension: SsisExtensionTaskView, position: Point, parentContainerId: string | null) => {
    let createdId = ''
    commitScopeMutation('logical', (scope, scopeKey) => {
      const res = addExtensionTaskFromToolbox(scope, extension, position, parentContainerId, scopeKey)
      createdId = res.created.id
      return res.state
    })
    if (createdId) selectAdded([createdId])
  }, [commitScopeMutation, selectAdded])

  const computeNextToolboxInsertTarget = useCallback((): { readonly position: Point; readonly parentId: string | null } => {
    const center = getActiveCanvasHandle()?.getViewportCenterWorld() ?? { x: 160, y: 120 }
    // If a single EXPANDED container is selected, insert at a clean interior position inside it!
    let parentId: string | null = null
    let insertPos: Point = center
    const jitter = ((activeScope?.state.executables.length ?? 0) % 5) * 18
    if (selectedNodes.size === 1 && activeScope) {
      const onlyId = [...selectedNodes][0]!
      const exec = findExecutableById(activeScope.state.executables, onlyId)
      if (exec?.isContainer) {
        const geom = activeScope.state.layout.nodes[exec.refId] ?? activeScope.state.layout.nodes[exec.id]
        if (!geom?.collapsed) {
          const placedScene = buildControlFlowScene(
            activeScope.state.executables,
            activeScope.state.precedenceConstraints,
            activeScope.state.layout,
            activeScope.scopeKey
          )
          const placedContainer = placedScene.nodeById.get(exec.id)
          parentId = exec.id
          if (placedContainer) {
            const childJitter = (exec.executables.length % 5) * 20
            insertPos = {
              x: Math.round(placedContainer.x + 24 + childJitter),
              y: Math.round(placedContainer.y + CONTAINER_HEADER_HEIGHT + 24 + childJitter)
            }
          }
        }
      }
    }
    if (!parentId) {
      insertPos = { x: center.x + jitter, y: center.y + jitter }
    }
    return { position: insertPos, parentId }
  }, [selectedNodes, activeScope, getActiveCanvasHandle])

  const handleInsertFromToolbox = useCallback((kind: SsisExecutableKind) => {
    const { position, parentId } = computeNextToolboxInsertTarget()
    handleDropToolboxItem(kind, position, parentId)
  }, [computeNextToolboxInsertTarget, handleDropToolboxItem])

  const handleInsertExtensionFromToolbox = useCallback((extension: SsisExtensionTaskView) => {
    const { position, parentId } = computeNextToolboxInsertTarget()
    handleDropExtensionTask(extension, position, parentId)
  }, [computeNextToolboxInsertTarget, handleDropExtensionTask])

  const handleCommitDrag = useCallback((
    dx: number,
    dy: number,
    reparentTarget?: DragReparentTarget,
    draggedIds?: ReadonlySet<string>
  ) => {
    const ids = draggedIds && draggedIds.size > 0 ? draggedIds : selectedNodes
    if (ids.size === 0 || (dx === 0 && dy === 0)) return
    // A drag gives way to the nodes it is dropped on. A nudge from the keyboard goes where it is told.
    const settle = (scope: GraphScopeState, next: GraphScopeState, scopeKey: string) => draggedIds?.size ? settleDroppedNodes(scope, next, ids, scopeKey) : next
    if (reparentTarget?.reparent) {
      let refIdChanges: readonly { readonly oldRefId: string; readonly newRefId: string }[] = [], removedConstraints = 0
      commitScopeMutation(
        'logical',
        (scope, scopeKey) => {
          const res = reparentExecutables(scope, ids, reparentTarget.targetContainerId, dx, dy, scopeKey)
          refIdChanges = res.refIdChanges
          removedConstraints = res.removedConstraints
          if (res.reparentedIds.length === 0) {
            return settle(scope, {
              ...scope,
              layout: moveNodesLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, ids, dx, dy, scopeKey)
            }, scopeKey)
          }
          return settle(scope, res.state, scopeKey)
        },
        sidecar => {
          let next = sidecar
          for (const ch of refIdChanges) {
            next = rekeySidecarLayoutsOnRename(next, ch.oldRefId, ch.newRefId)
          }
          return next
        }
      )
      if (removedConstraints > 0) noticeRemovedConstraints(removedConstraints)
      return
    }
    const move = draggedIds?.size ? moveNodesLayoutOnly : nudgeNodesLayoutOnly
    commitScopeMutation('layout', (scope, scopeKey) => settle(scope, {
      ...scope,
      layout: move(scope.executables, scope.precedenceConstraints, scope.layout, ids, dx, dy, scopeKey)
    }, scopeKey))
  }, [selectedNodes, commitScopeMutation, noticeRemovedConstraints])

  const handleToggleContainerCollapse = useCallback((containerId: string) => {
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: toggleContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, containerId, scopeKey)
    }))
  }, [commitScopeMutation])

  const handleSetContainerCollapsed = useCallback((collapsed: boolean, containerId?: string) => {
    const id = containerId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id) return
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: setContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, id, collapsed, scopeKey)
    }))
  }, [selectedNodes, commitScopeMutation])

  const handleConnect = useCallback((fromNodeId: string, toNodeId: string) => {
    let createdId: string | undefined
    commitScopeMutation('logical', (scope, scopeKey) => {
      const res = addPrecedenceConstraint(scope, fromNodeId, toNodeId, 'Success', scopeKey)
      createdId = res.created?.id
      return res.state
    })
    if (createdId) {
      setSelectedNodes(new Set())
      setSelectedConstraints(new Set([createdId]))
    }
  }, [commitScopeMutation])

  const handleDeleteSelection = useCallback((targetNodeId?: string, targetConstraintId?: string) => {
    let nodesToDelete = selectedNodes
    let constraintsToDelete = selectedConstraints
    if (targetNodeId) {
      if (!(selectedNodes.size > 1 && selectedNodes.has(targetNodeId))) {
        nodesToDelete = new Set([targetNodeId])
        constraintsToDelete = new Set()
      }
    } else if (targetConstraintId) {
      if (!(selectedConstraints.size > 1 && selectedConstraints.has(targetConstraintId))) {
        nodesToDelete = new Set()
        constraintsToDelete = new Set([targetConstraintId])
      }
    }
    if (nodesToDelete.size === 0 && constraintsToDelete.size === 0 || refuseEdit()) return
    setRenamingNodeId(null)
    commitScopeMutation('logical', (scope, scopeKey) => deleteGraphSelection(scope, nodesToDelete, constraintsToDelete, scopeKey))
    setSelectedNodes(prev => {
      const next = new Set(prev)
      for (const id of nodesToDelete) next.delete(id)
      return next
    })
    setSelectedConstraints(prev => {
      const next = new Set(prev)
      for (const id of constraintsToDelete) next.delete(id)
      return next
    })
  }, [selectedNodes, selectedConstraints, commitScopeMutation, refuseEdit])

  const handleSelectAll = useCallback(() => {
    if (!activeScope) return
    setSelectedNodes(new Set(collectAllNodeIds(activeScope.state.executables)))
    setSelectedConstraints(new Set())
  }, [activeScope])

  const handleAutoLayout = useCallback(() => {
    if (refuseEdit()) return
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: autoLayoutCanvasOnly(scope.executables, scope.precedenceConstraints, scope.layout, scopeKey)
    }))
    requestAnimationFrame(() => getActiveCanvasHandle()?.zoomToFit())
  }, [commitScopeMutation, getActiveCanvasHandle, refuseEdit])

  // M-15: Right-clicking a node that is part of a multi-selection acts on the whole selection.
  const resolveNodeActionTargets = useCallback((targetNodeId?: string): ReadonlySet<string> => {
    if (targetNodeId) {
      if (selectedNodes.size > 1 && selectedNodes.has(targetNodeId)) return selectedNodes
      return new Set([targetNodeId])
    }
    return selectedNodes
  }, [selectedNodes])

  const handleUpdateConstraint = useCallback((constraintId: string, patch: ConstraintPatch) => {
    commitScopeMutation('logical', scope => updatePrecedenceConstraint(scope, constraintId, patch))
  }, [commitScopeMutation])

  const handleToggleDisable = useCallback((targetNodeId?: string, targetConstraintId?: string) => {
    const constraintId = targetConstraintId ?? (!targetNodeId && selectedNodes.size === 0 && selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
    if (constraintId && activeScope) {
      const pc = findConstraintById(activeScope.state.executables, activeScope.state.precedenceConstraints, constraintId)
      if (pc) handleUpdateConstraint(constraintId, { disabled: !pc.disabled })
      return
    }
    const ids = resolveNodeActionTargets(targetNodeId)
    if (ids.size === 0) return
    commitScopeMutation('logical', scope => toggleExecutablesDisabled(scope, ids))
  }, [activeScope, selectedNodes, selectedConstraints, handleUpdateConstraint, resolveNodeActionTargets, commitScopeMutation])

  const handleSetDisabled = useCallback((disabled: boolean, targetNodeId?: string, targetConstraintId?: string) => {
    const constraintId = targetConstraintId ?? (!targetNodeId && selectedNodes.size === 0 && selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
    if (constraintId) {
      handleUpdateConstraint(constraintId, { disabled })
      return
    }
    const ids = resolveNodeActionTargets(targetNodeId)
    if (ids.size === 0) return
    commitScopeMutation('logical', scope => setExecutablesDisabled(scope, ids, disabled))
  }, [selectedNodes, selectedConstraints, handleUpdateConstraint, resolveNodeActionTargets, commitScopeMutation])

  const handleSetConstraintLogicalAnd = useCallback((logicalAnd: boolean, constraintId?: string) => {
    const id = constraintId ?? (selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
    if (!id) return
    handleUpdateConstraint(id, { logicalAnd })
  }, [selectedConstraints, handleUpdateConstraint])

  const runEditorRequestRef = useRef<(request: PackageEditorRequest) => void>(() => {})
  const leaveEditor = useEditorHandover<PackageEditorRequest>(ssisStudio, packageId, controlFlowEditorKinds, request => runEditorRequestRef.current(request))

  /** The task the editor was opened on, by its id now: one without a DTSID gets another when the package is read after a rename. */
  const editedTaskRef = useRef<{ id: string } | null>(null)

  const editedTask = (opened: SsisExecutableDto) =>
    (historyRef.current && editedTaskRef.current && findExecutableAnywhere(historyRef.current.current, editedTaskRef.current.id)?.executable) ?? opened

  /** Finds the task again after the open editor was applied: the package may have been read again, which can give a task without a DTSID another id. */
  const followTask = useCallback((exec: SsisExecutableDto) => {
    const edited = editedTaskRef.current?.id === exec.id ? editedTaskRef.current : null, asked = historyRef.current
    return (): SsisExecutableDto | undefined => {
      const now = historyRef.current?.current
      if (!now) return undefined
      const known = findExecutableAnywhere(now, edited?.id ?? exec.id)?.executable
      // Ids stay while the canvas keeps its model. By its name another task could be found, which took it from this one meanwhile.
      if (edited && known || historyRef.current === asked) return known
      return findSavedExecutable(now, (asked && findExecutableAnywhere(asked.current, exec.id)?.executable) ?? exec) ?? known
    }
  }, [])

  /** The same for a precedence constraint. Its tasks are followed too, as the applied editor can have renamed one of them. */
  const followConstraint = useCallback((pc: SsisPrecedenceConstraintDto) => {
    const asked = historyRef.current
    const ends = asked && [pc.fromRefId, pc.toRefId].map(refId => findSavedExecutable(asked.current, { dtsId: '', refId })).map(task => task && followTask(task))
    return (): SsisPrecedenceConstraintDto | undefined => {
      const now = historyRef.current?.current
      if (!now) return undefined
      const known = findConstraintAnywhere(now, pc.id)?.constraint
      if (historyRef.current === asked) return known
      const last = (asked && findConstraintAnywhere(asked.current, pc.id)?.constraint) ?? pc
      return findSavedConstraint(now, { ...last, fromRefId: ends?.[0]?.()?.refId ?? last.fromRefId, toRefId: ends?.[1]?.()?.refId ?? last.toRefId }) ?? known
    }
  }, [followTask])

  const openExecutableEditor = useCallback((nodeId?: string, options?: { readonly forceModal?: boolean; readonly forceGeneric?: boolean }) => {
    const id = nodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec) return

    const route = resolveExecutableEditorRoute(exec, { forceModal: options?.forceModal })
    if (route.editor === 'dataFlowCanvas') {
      setActiveDataFlowId(exec.id)
      setSubTab('dataFlow')
      return
    }

    if (refuseEdit() || !leaveEditor({ kind: 'executable', task: followTask(exec), options }, options?.forceGeneric ? undefined : `exec:${exec.id || exec.refId}`)) return
    const edited = { id: exec.id }
    editedTaskRef.current = edited
    let base = exec
    const live = () => historyRef.current ? findExecutableAnywhere(historyRef.current.current, edited.id)?.executable : undefined
    setEditorTarget(shown => ({
      kind: 'executable',
      opening: nextOpening(shown),
      executable: exec,
      current: () => {
        const executable = live()
        return executable && { executable }
      },
      onFollow: () => { base = live() ?? base },
      forceGeneric: options?.forceGeneric,
      nameProblem: name => {
        // The name it was opened with changes nothing, whatever the canvas calls it now.
        if (!historyRef.current || name.trim() === base.objectName.trim()) return null
        return executableNameProblem(historyRef.current.current, edited.id, name)
      },
      onApply: (updated, opened) => {
        let found = false
        let oldRefId = ''
        let newRefId = ''
        commitScopeMutation(
          'logical',
          scope => {
            const before = findExecutableById(scope.executables, edited.id)
            found = !!before
            const next = before ? replaceExecutableInScope(scope, mergeExecutableEdit(before, { base, opened, updated })) : scope
            if (next !== scope && before) {
              const after = findExecutableById(next.executables, edited.id)
              oldRefId = before.refId
              newRefId = after?.refId ?? ''
            }
            return next
          },
          sidecar => rekeySidecarLayoutsOnRename(sidecar, oldRefId, newRefId)
        )
        if (found) base = updated
        return found
      }
    }))
  }, [selectedNodes, activeScope, commitScopeMutation, followTask, leaveEditor, refuseEdit])

  // Open pending ScriptTask / executable editor triggered from ScriptEditorTab's "Task Settings…" navigation.
  useEffect(() => {
    const targetId = pendingOpenEditorNodeRef.current
    if (!targetId || subTab !== 'controlFlow' || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, targetId)
    if (!exec) return
    pendingOpenEditorNodeRef.current = null
    openExecutableEditor(exec.id, { forceModal: true })
  }, [subTab, activeScope, openExecutableEditor])

  // Load package variables & project parameters whenever an editor that names variables opens.
  const editingWithVariables = editorTarget?.kind === 'executable' && ['ScriptTask', 'ExecuteSql', 'ForEachLoop'].includes(editorTarget.executable.kind)
    ? editorTarget.executable
    : null
  const editingWithVariablesId = editingWithVariables?.id ?? null
  const readsSavedVariables = editingWithVariables?.kind === 'ScriptTask'
  useEffect(() => {
    setAvailableScriptVariables(undefined)
    if (!editingWithVariablesId) return
    let cancelled = false
    void ssisStudio.getPackageVariables(projectId, packageId).catch(() => null).then(pkgVars => {
      if (cancelled || !mountedRef.current || !pkgVars) return
      // A script is built from the saved package; a mapping may name a variable that is about to be saved with it.
      const unsaved = readsSavedVariables ? undefined : ssisDocuments?.variables.get(packageId)
      setAvailableScriptVariables(packageVariableOptions(pkgVars, unsaved?.dirty ? unsaved.rows : undefined))
    })
    return () => { cancelled = true }
  }, [editingWithVariablesId, readsSavedVariables, projectId, packageId, ssisStudio, ssisDocuments])

  // Transactional Edit Script flow: save dirty .dtsx first (abort on error), ensure externalized, reconcile, open Monaco C# editor.
  const handleEditScriptTask = useCallback(async (
    targetNodeId?: string,
    opts?: SsisEditScriptRequest,
    options?: { readonly throwOnError?: boolean }
  ) => {
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    // Linking a script may just have read the package again, which this render does not have yet.
    const live = (taskId: string) => historyRef.current ? findExecutableAnywhere(historyRef.current.current, taskId)?.executable : undefined
    const exec = id ? live(id) : undefined
    if (!exec || exec.kind !== 'ScriptTask' || !graphMeta) {
      if (options?.throwOnError) throw new Error('This task is no longer on the canvas. Undo its deletion there to open the script.')
      return
    }
    setSaveError('')
    try {
      const saved = await ensureAllPackageChangesSaved()
      if (!saved) {
        const msg = 'Could not save package changes before opening Script Editor. Fix the save error and try again.'
        if (options?.throwOnError) throw new Error(msg)
        return
      }
      if (!mountedRef.current) return
      const liveExec = live(exec.id) ?? exec
      const targetId = liveExec.dtsId || liveExec.refId || liveExec.id
      const ext = await ssisStudio.ensureScriptExternalized({
        ...(projectId ? { projectId } : {}),
        packageId,
        targetId,
        ...(opts?.tier ? { tier: opts.tier } : {}),
        ...(opts?.initialPackages ? { initialPackages: [...opts.initialPackages] } : {}),
        ...(opts?.initialSharedLibraries ? { initialSharedLibraries: [...opts.initialSharedLibraries] } : {}),
        cleanGitMode: !(historyRef.current?.current.layout.seededFromDesignTime ?? false)
      })
      if (!mountedRef.current) return
      if (ext.created || ext.extracted || ext.strippedSourceBinary) {
        await reloadPackageGraph().catch(() => {})
        if (!mountedRef.current) return
      }
      await ssisDocuments.openScript({
        ...(solutionId ? { solutionId } : {}),
        ...(projectId ? { projectId } : {}),
        packageId,
        sourcePath: ext.sourcePath,
        scriptName: liveExec.objectName,
        packageName: graphMeta.packageName,
        targetId,
        kind: 'scriptTask'
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not open Script Editor for this Script Task.'
      if (mountedRef.current) setSaveError(msg)
      if (options?.throwOnError) throw (error instanceof Error ? error : new Error(msg))
    }
  }, [selectedNodes, graphMeta, ensureAllPackageChangesSaved, ssisStudio, ssisDocuments, solutionId, projectId, packageId, reloadPackageGraph])

  const handleLinkSharedScriptTask = useCallback((sharedSourcePath: string, isOpen: () => boolean): Promise<SsisExecutableDto> => {
    const edited = editedTaskRef.current
    return packageLinks.run(packageId, async () => {
      // Nothing is saved for a task that is not there to take the script, and nothing is linked once its editor was closed.
      const task = (): SsisExecutableDto => {
        if (!isOpen()) throw new Error('The editor was closed before the script was linked.')
        const found = edited && historyRef.current && findExecutableAnywhere(historyRef.current.current, edited.id)?.executable
        if (!found) throw new Error('This task is no longer on the canvas. Undo its deletion there to link the script.')
        return found
      }
      task()
      setSaveError('')
      if (!await savePackageForLink()) throw new Error('Could not save package changes before linking shared script.')
      const { id } = task(), history = historyRef.current!, before = await ssisStudio.loadPackageGraph(packageId)
      history.takeSavedIds(before)
      const saved = findSavedExecutable(before, task()), cleanGitMode = !(history.current.layout.seededFromDesignTime ?? false)
      if (!saved) throw new Error('This task was not found in the saved package, so nothing was linked.')
      await ssisStudio.linkSharedScript({
        ...(projectId ? { projectId } : {}),
        packageId,
        targetId: saved.dtsId || saved.refId || saved.id,
        sharedSourcePath,
        cleanGitMode
      })
      // The link writes the package, so the canvas and the editor go on from the script that is in it now. Without it a save would undo the link.
      const file = await ssisStudio.loadPackageGraph(packageId), linked = findSavedExecutable(file, saved)
      const outside = await ssisStudio.packageChangedOutside(packageId, durableStore ? durableStore.get(packageId)?.graphMeta?.fileSha256 : fileSha256Ref.current)
      let nowId = id
      if (outside && mountedRef.current) {
        showPackageGraph(file)
        nowId = linked?.id ?? id
      } else {
        // The canvas stays based on the version it was read from: the link counts as Varia's own write on top of that.
        if (linked) history.updateExecutableInPlace(id, item => takeLinkedTaskProject(item, linked))
        if (durableStore) durableStore.notify(packageId)
        setModel(history.current)
        setRevisionTick(t => t + 1)
      }
      // Without a name: the editor applies a new one only after this.
      if (mountedRef.current) setWinFormsNotice(`Linked the Script Task to shared script ${sharedSourcePath}.`)
      if (edited) edited.id = nowId
      return findExecutableAnywhere((outside && mountedRef.current ? historyRef.current! : history).current, nowId)?.executable ?? saved
    })
  }, [packageLinks, savePackageForLink, ssisStudio, projectId, packageId, durableStore, showPackageGraph])

  const handleExtractProtectedScriptTask = useCallback(async (exec: SsisExecutableDto): Promise<boolean> => {
    setSaveError('')
    const saved = await ensureAllPackageChangesSaved()
    if (!saved || !mountedRef.current) return false
    const targetId = exec.dtsId || exec.refId || exec.id
    await ssisStudio.ensureScriptExternalized({
      ...(projectId ? { projectId } : {}),
      packageId,
      targetId,
      stripSourceBinaries: true,
      cleanGitMode: true
    })
    if (!mountedRef.current) return false
    await reloadPackageGraph()
    if (!mountedRef.current) return false
    const refreshedExec = findExecutableById(historyRef.current?.current.executables ?? [], exec.id)
      ?? (exec.dtsId ? findExecutableById(historyRef.current?.current.executables ?? [], exec.dtsId) : undefined)
    if (refreshedExec) {
      setEditorTarget(prev => (prev && prev.kind === 'executable' ? { ...prev, executable: refreshedExec } : prev))
    }
    setWinFormsNotice(`Extracted "${exec.objectName}" to Clean-Git source files.`)
    return true
  }, [ensureAllPackageChangesSaved, ssisStudio, projectId, packageId, reloadPackageGraph])

  // Promoting takes the editor's place, with the task as it is once the editor's changes are applied or dropped.
  const promoteScript = useCallback((exec: SsisExecutableDto) => {
    if (refuseEdit() || !leaveEditor({ kind: 'promote', exec, task: followTask(exec) })) return
    setEditorTarget(null)
    setPromoteScriptExec(findExecutableById(activeScope?.state.executables ?? [], exec.id) ?? exec)
  }, [activeScope, followTask, leaveEditor, refuseEdit])

  // Opening the script may write the package and read it again, so an editor open on the task before that would undo it.
  const editScriptOf = useCallback((targetNodeId?: string) => {
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    const exec = id && activeScope ? findExecutableById(activeScope.state.executables, id) : undefined
    if (exec?.kind !== 'ScriptTask' || refuseEdit() || !leaveEditor({ kind: 'editScript', task: followTask(exec) })) return
    setEditorTarget(null)
    void handleEditScriptTask(exec.id)
  }, [activeScope, selectedNodes, followTask, leaveEditor, handleEditScriptTask, refuseEdit])

  const handleOpenPromoteScriptTask = useCallback((targetNodeId?: string) => {
    if (!activeScope) return
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || exec.kind !== 'ScriptTask') return
    promoteScript(exec)
  }, [activeScope, selectedNodes, promoteScript])

  const handleOpenLinkSharedForTask = useCallback((targetNodeId?: string) => {
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id) return
    openExecutableEditor(id, { forceModal: true })
  }, [selectedNodes, openExecutableEditor])

  const openConstraintEditor = useCallback((constraintId?: string) => {
    const id = constraintId ?? (selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
    if (!id || !activeScope) return
    const pc = findConstraintById(activeScope.state.executables, activeScope.state.precedenceConstraints, id)
    if (!pc) return
    const findLabel = (executables: readonly SsisExecutableDto[], refId: string): string => {
      const walk = (list: readonly SsisExecutableDto[]): string | undefined => {
        for (const e of list) {
          if (e.refId === refId || e.id === refId) return e.objectName
          const nested = walk(e.executables)
          if (nested) return nested
        }
        return undefined
      }
      return walk(executables) ?? refId
    }
    if (refuseEdit() || !leaveEditor({ kind: 'constraint', constraint: followConstraint(pc) }, `pc:${pc.id || pc.refId}`)) return
    const shownConstraint = (executables: readonly SsisExecutableDto[], constraint: SsisPrecedenceConstraintDto) => ({
      constraint,
      fromLabel: findLabel(executables, constraint.fromRefId),
      toLabel: findLabel(executables, constraint.toRefId)
    })
    const live = () => {
      const model = historyRef.current?.current, found = model && findConstraintAnywhere(model, pc.id)
      return found && shownConstraint((found.eventHandler?.eventHandler ?? model).executables, found.constraint)
    }
    let base = pc
    setEditorTarget(shown => ({
      kind: 'constraint',
      opening: nextOpening(shown),
      ...shownConstraint(activeScope.state.executables, pc),
      current: live,
      onFollow: () => { base = live()?.constraint ?? base },
      onApply: (updated, opened) => {
        let found = false
        commitScopeMutation('logical', scope => {
          const live = findConstraintById(scope.executables, scope.precedenceConstraints, pc.id)
          found = !!live
          return live ? replaceConstraintInScope(scope, mergeConstraintEdit(live, { base, opened, updated })) : scope
        })
        return found
      }
    }))
  }, [selectedConstraints, activeScope, commitScopeMutation, followConstraint, leaveEditor, refuseEdit])

  runEditorRequestRef.current = request => {
    if (request.kind === 'constraint') {
      const pc = request.constraint()
      if (pc) openConstraintEditor(pc.id)
      return
    }
    const task = request.task()
    if (request.kind === 'promote') promoteScript(task ?? request.exec)
    else if (!task) return
    else if (request.kind === 'executable') openExecutableEditor(task.id, request.options)
    else if (request.kind === 'editScript') editScriptOf(task.id)
    else void handleDetachScriptNode(task.id, { saveFirst: true })
  }

  const handleControlFlowViewportChanged = useCallback((camera: CanvasCamera, scopeKey?: string) => {
    const hist = historyRef.current
    if (!hist || !graphMeta) return
    durableSession?.cameras.set(scopeKey || graphMeta.refId || 'Package', camera)
    const cur = hist.current
    const authDataFlows = authoritativeLayoutRef.current?.dataFlows ?? cur.layout.dataFlows
    const vp = { x: Math.round(camera.x), y: Math.round(camera.y), zoom: Math.round(camera.scale * 1000) / 1000 }
    const nextLayout: SsisLayoutSidecarDto = {
      ...cur.layout,
      dataFlows: authDataFlows,
      controlFlow: { ...cur.layout.controlFlow, viewport: vp }
    }
    hist.replaceLayoutInPlace(nextLayout)
    scheduleLayoutSave(nextLayout)
  }, [durableSession, graphMeta, scheduleLayoutSave])

  const handleEventHandlerViewportChanged = useCallback((camera: CanvasCamera, targetScopeKey: string) => {
    const hist = historyRef.current
    if (!hist || !graphMeta || !targetScopeKey) return
    durableSession?.cameras.set(targetScopeKey, camera)
    const cur = hist.current
    const authDataFlows = authoritativeLayoutRef.current?.dataFlows ?? cur.layout.dataFlows
    const vp = { x: Math.round(camera.x), y: Math.round(camera.y), zoom: Math.round(camera.scale * 1000) / 1000 }
    const sameActiveScope = activeScope?.scopeKey === targetScopeKey
    const existing = cur.layout.eventHandlers[targetScopeKey]
      ?? (sameActiveScope && activeScope.handlerId ? cur.layout.eventHandlers[activeScope.handlerId] : undefined)
      ?? emptyCanvasLayout
    const nextLayout: SsisLayoutSidecarDto = {
      ...cur.layout,
      dataFlows: authDataFlows,
      eventHandlers: { ...cur.layout.eventHandlers, [targetScopeKey]: { ...existing, viewport: vp } }
    }
    hist.replaceLayoutInPlace(nextLayout)
    scheduleLayoutSave(nextLayout)
  }, [durableSession, graphMeta, activeScope, scheduleLayoutSave])

  const handleCameraLiveChanged = useCallback((camera: CanvasCamera, scopeKey: string) => {
    durableSession?.cameras.set(scopeKey, camera)
  }, [durableSession])

  const handleCreateEventHandler = useCallback((targetId: string, targetRefId: string, eventName: string) => {
    const hist = historyRef.current
    if (!hist || refuseEdit()) return
    const cur = hist.current
    const created = createEventHandler(targetRefId, eventName)

    const addToExec = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
      list.map(exec => {
        if (exec.id === targetId) return { ...exec, eventHandlers: [...exec.eventHandlers, created] }
        if (exec.executables.length > 0) {
          const nextChildren = addToExec(exec.executables)
          if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
        }
        return exec
      })

    const nextModel: PackageDesignerModel = targetId === '__package__'
      ? { ...cur, eventHandlers: [...cur.eventHandlers, created] }
      : { ...cur, executables: addToExec(cur.executables) }

    hist.pushLogical(nextModel)
    setModel(nextModel)
    setSelectedNodes(new Set())
    setSelectedConstraints(new Set())
    setRevisionTick(t => t + 1)
  }, [refuseEdit])

  const handleDeleteEventHandler = useCallback((targetId: string, eventName: string) => {
    const hist = historyRef.current
    if (!hist || refuseEdit()) return
    const cur = hist.current
    const drop = (list: readonly SsisEventHandlerDto[]) =>
      list.filter(eh => eh.eventName.toLowerCase() !== eventName.toLowerCase())
    const dropFromExec = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
      list.map(exec => {
        if (exec.id === targetId) return { ...exec, eventHandlers: drop(exec.eventHandlers) }
        if (exec.executables.length > 0) {
          const nextChildren = dropFromExec(exec.executables)
          if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
        }
        return exec
      })

    const nextModel: PackageDesignerModel = targetId === '__package__'
      ? { ...cur, eventHandlers: drop(cur.eventHandlers) }
      : { ...cur, executables: dropFromExec(cur.executables) }

    hist.pushLogical(nextModel)
    setModel(nextModel)
    setSelectedNodes(new Set())
    setSelectedConstraints(new Set())
    setRevisionTick(t => t + 1)
  }, [refuseEdit])

  const startRename = useCallback((targetNodeId?: string) => {
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || refuseEdit()) return
    const ancestors = findAncestorContainerIds(activeScope.state.executables, exec.id)
    if (ancestors.length > 0) {
      commitScopeMutation('layout', (scope, scopeKey) => {
        let nextLayout = scope.layout
        for (const ancestorId of ancestors) {
          nextLayout = setContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, nextLayout, ancestorId, false, scopeKey)
        }
        return nextLayout === scope.layout ? scope : { ...scope, layout: nextLayout }
      })
    }
    setSelectedNodes(new Set([exec.id]))
    setSelectedConstraints(new Set())
    setRenamingNodeId(exec.id)
  }, [selectedNodes, activeScope, commitScopeMutation, refuseEdit])

  const commitRename = useCallback((nodeId: string, nextName: string): boolean => {
    const trimmed = nextName.trim()
    if (trimmed && refuseEdit()) return false
    if (trimmed) {
      let oldRefId = ''
      let newRefId = ''
      commitScopeMutation(
        'logical',
        scope => {
          const before = findExecutableById(scope.executables, nodeId)
          const next = renameExecutable(scope, nodeId, trimmed)
          if (next !== scope && before) {
            const after = findExecutableById(next.executables, nodeId)
            oldRefId = before.refId
            newRefId = after?.refId ?? ''
          }
          return next
        },
        sidecar => rekeySidecarLayoutsOnRename(sidecar, oldRefId, newRefId)
      )
    }
    setRenamingNodeId(null)
    return true
  }, [commitScopeMutation, refuseEdit])

  const cancelRename = useCallback(() => {
    setRenamingNodeId(null)
  }, [])

  const projectTrusted = ownerProject ? ownerProject.trusted : workspaceTrusted
  const localWinFormsSupported = platform === 'win32' && hostSupported
  const remoteWinFormsAvailable = useMemo(
    () => hasRemoteWinFormsSupport(executionTargets, remoteHosts),
    [executionTargets, remoteHosts]
  )
  const winFormsSupported = localWinFormsSupported || remoteWinFormsAvailable
  const activePackageWinFormsSession = useMemo(() => {
    const list = winFormsSessions ?? (winFormsSession ? [winFormsSession] : [])
    return list.find(s => s.packageId === packageId) ?? null
  }, [winFormsSessions, winFormsSession, packageId])
  const [winFormsOpening, setWinFormsOpening] = useState(false)
  const winFormsOpeningRef = useRef(false)

  // Lazy non-blocking scan of installed SSIS extensions when opening a Package Designer on a Trusted Windows workspace
  // (honors 0 MB Standby idle guarantee when no package designer is open, stays manual in Restricted Mode,
  // and switches bands automatically when opening a package in a project targeting a different SQL Server version).
  const expectedExtensionsTargetKey = useMemo(
    () => (ownerProject?.targetServerVersion
      ? `version:${ownerProject.targetServerVersion}`
      : projectId
        ? `project:${projectId}`
        : 'default'),
    [ownerProject?.targetServerVersion, projectId]
  )
  const autoScannedTargetKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!localWinFormsSupported || !projectTrusted) return
    if (autoScannedTargetKeyRef.current === expectedExtensionsTargetKey) return
    if (extensions !== null && extensionsTargetKey === expectedExtensionsTargetKey) {
      autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
      return
    }
    autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
    void ssisStudio.listExtensions(projectId ? { projectId } : undefined).catch(() => {})
  }, [
    localWinFormsSupported,
    projectTrusted,
    extensions,
    extensionsTargetKey,
    expectedExtensionsTargetKey,
    ssisStudio,
    projectId
  ])

  const handleScanExtensions = useCallback((forceRefresh = false) => {
    void ssisStudio.listExtensions({
      ...(projectId ? { projectId } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {})
    }).catch(() => {})
  }, [ssisStudio, projectId])

  const extensionIconIndex = useMemo(
    () => buildExtensionIconIndex(extensions),
    [extensions]
  )
  const resolveTaskIcon = useCallback(
    (exec: SsisExecutableDto) => resolveExtensionTaskIcon(extensionIconIndex, exec),
    [extensionIconIndex]
  )
  const winFormsDisabledReason = !winFormsSupported
    ? 'Windows SSIS editors (IDtsTaskUI) require Windows with Varia.SsisHost or a paired Remote Windows host.'
    : !projectTrusted
      ? 'This workspace is in Restricted Mode. Trust the folder before opening Windows SSIS editors.'
      : winFormsOpening
        ? 'Opening the Windows SSIS editor…'
        : activePackageWinFormsSession
          ? 'A Windows SSIS editor is already open for this package. Close it before opening another.'
          : undefined

  const execStatus = execState?.status ?? 'idle'
  const attachedViewers = useMemo(() => attachedViewersSlice ?? [], [attachedViewersSlice])
  const liveViewers = liveViewersSlice ?? noLiveViewers
  const liveViewerCount = Object.keys(liveViewers).length
  const totalViewerCount = Math.max(attachedViewers.length, liveViewerCount)

  // Automatically surface the Data Viewer panel as soon as live viewer batches stream in.
  const prevLiveViewerCountRef = useRef(0)
  useEffect(() => {
    if (liveViewerCount > 0 && prevLiveViewerCountRef.current === 0) {
      setDataViewerOpen(true)
    }
    prevLiveViewerCountRef.current = liveViewerCount
  }, [liveViewerCount])

  const handleCloseDataViewers = useCallback(() => {
    prevLiveViewerCountRef.current = 0
    setDataViewerOpen(false)
    ssisStudio.detachActiveDataViewers(packageId)
    ssisStudio.scrubDataViewers(packageId)
  }, [ssisStudio, packageId])
  const linterDiagnostics = diagState?.linterDiagnostics ?? []
  const buildFailure = diagState?.buildFailure
  const validationDiagnostics = useMemo(() => buildFailure
    ? [...buildFailure.items, ...(diagState?.validationDiagnostics ?? [])]
    : diagState?.validationDiagnostics ?? [], [buildFailure, diagState?.validationDiagnostics])
  const problemSummary = useMemo(() => {
    const merged = mergeSsisDiagnostics(validationDiagnostics, linterDiagnostics, graphMeta?.packageName || packageName)
    return countMergedDiagnostics(merged)
  }, [linterDiagnostics, validationDiagnostics, graphMeta?.packageName, packageName])

  const resolvedExecTarget = useMemo(() => {
    if (!executionTargets) return undefined
    return executionTargets.targets.find(t => t.targetId === executionTargets.resolvedTargetId)
  }, [executionTargets])
  const selectedTargetUnavailableReason = resolvedExecTarget && !resolvedExecTarget.available
    ? (resolvedExecTarget.unavailableReason ?? `Selected target '${resolvedExecTarget.label}' is unavailable.`)
    : undefined

  const runDisabledReason = !projectTrusted
    ? 'This workspace is in Restricted Mode. Trust the workspace folder before running packages locally.'
    : selectedTargetUnavailableReason
  const validateDisabledReason = !projectTrusted
    ? 'This workspace is in Restricted Mode. Trust the workspace folder before running live COM Validate Package.'
    : selectedTargetUnavailableReason

  const handleRefreshLint = useCallback(() => {
    void ssisStudio.lintPackage(packageId)
  }, [ssisStudio, packageId])

  const handleValidatePackage = useCallback(async () => {
    if (!model || !graphMeta) return
    setSaveError('')
    setExecNotice('')
    if (!projectTrusted) {
      setSaveError('This SSIS workspace is in Restricted Mode. Trust the workspace folder before running live COM validation.')
      return
    }
    try {
      if (!await prepareExecution('validate')) return
      setActiveDockTab('problems')
      setOutputOpen(true)
      await ssisStudio.validatePackage(packageId)
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError(error instanceof Error ? error.message : 'Could not validate SSIS package.')
    }
  }, [model, graphMeta, projectTrusted, prepareExecution, ssisStudio, packageId])

  const availableConnections = useMemo(() => {
    const key = projectId ?? packageId
    const list = connectionsByProject[key]
      ?? (solutionId ? connectionsByProject[solutionId] : undefined)
      ?? []
    return list.filter(c => c.scope === 'project' || !c.packageId || c.packageId === packageId)
  }, [connectionsByProject, solutionId, projectId, packageId])

  const problemTargetOf = useMemo(() => model && graphMeta
    ? problemTargets({ model, packageName: graphMeta.packageName, packageRefId: graphMeta.refId, packageDtsId: model.packageProperties?.dtsId, connections: availableConnections })
    : undefined, [model, graphMeta, availableConnections])
  const canJumpToDiagnostic = useCallback((diag: SsisDiagnosticItem) =>
    diag.source === 'build' ? !!(diag.scriptLocation && ssisDocuments) : !!problemTargetOf?.(diag), [problemTargetOf, ssisDocuments])
  const handleJumpToDiagnostic = useCallback((diag: SsisDiagnosticItem) => {
    if (diag.scriptLocation && ssisDocuments) {
      void ssisDocuments.openScriptDiagnostic(diag.scriptLocation, solutionId).catch(error => {
        if (mountedRef.current) setSaveError(error instanceof Error ? error.message : 'Could not open the script.')
      })
      return
    }
    const target = problemTargetOf?.(diag)
    if (!target || !graphMeta) return
    switch (target.kind) {
      case 'connections':
        if (projectId) ssisStudio.openNode(`folder:${projectId}:connections`)
        ssisStudio.openConnectionsTab()
        return
      case 'variable':
        ssisStudio.requestOpenPackageVariables(projectId, packageId, packageName, target.name)
        return
      case 'package':
        setSubTab('controlFlow')
        setSelectedNodes(new Set())
        setSelectedConstraints(new Set())
        ssisDocuments?.properties.open({ kind: 'package', packageId, ...(projectId ? { projectId } : {}), packageName: graphMeta.packageName }, { focus: false })
        return
      case 'dataFlow': {
        setActiveDataFlowId(target.taskId)
        setSubTab('dataFlow')
        const { componentId } = target
        if (componentId) setDfFocusTarget(prev => ({ componentId, seq: (prev?.seq ?? 0) + 1 }))
        return
      }
      case 'handlerTask':
        setEhTargetId(target.ownerId)
        setEhEventName(target.eventName)
    }
    setSubTab(target.kind === 'handlerTask' ? 'eventHandlers' : 'controlFlow')
    setSelectedNodes(new Set([target.taskId]))
    setSelectedConstraints(new Set())
    requestAnimationFrame(() => {
      (target.kind === 'handlerTask' ? ehCanvasHandleRef : cfCanvasHandleRef).current?.panToNode(target.taskId)
    })
  }, [problemTargetOf, graphMeta, projectId, packageId, packageName, ssisStudio, ssisDocuments, solutionId])

  const buildEntries = useMemo(() => buildFailure?.outputCleared ? [] : buildFailure?.items.map((item, seq) => ({
    seq, timestamp: buildFailure.timestamp, level: item.severity, source: item.objectName ?? 'Script build',
    message: `${item.code} ${item.message}`,
    ...(canJumpToDiagnostic(item) ? { openScript: () => handleJumpToDiagnostic(item) } : {})
  })), [buildFailure, canJumpToDiagnostic, handleJumpToDiagnostic])

  const selectedTargetId = executionTargets?.selectedTargetId
  const resolvedTargetId = executionTargets?.resolvedTargetId
  const portabilityTargetWatchKey = selectedTargetId ? `${selectedTargetId}:${resolvedTargetId ?? ''}` : undefined
  const lastPortabilityTargetRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!model || !portabilityTargetWatchKey) return
    if (lastPortabilityTargetRef.current === undefined) {
      lastPortabilityTargetRef.current = portabilityTargetWatchKey
      return
    }
    if (lastPortabilityTargetRef.current !== portabilityTargetWatchKey) {
      lastPortabilityTargetRef.current = portabilityTargetWatchKey
      schedulePortabilityAnalyze(selectedTargetId, 80)
    }
  }, [model, portabilityTargetWatchKey, selectedTargetId, schedulePortabilityAnalyze])

  const handleSelectExecutionTarget = useCallback((targetId: string) => {
    void ssisStudio.selectExecutionTarget(targetId, packageId).then(selected => {
      if (selected && mountedRef.current) {
        const latestTargets = executionTargetsForSolution(selected, solutionId)
        lastPortabilityTargetRef.current = `${latestTargets?.selectedTargetId ?? targetId}:${latestTargets?.resolvedTargetId ?? ''}`
        schedulePortabilityAnalyze(latestTargets?.selectedTargetId ?? targetId, 0)
      }
    }).catch(err => {
      if (mountedRef.current) {
        setSaveError(err instanceof Error ? err.message : 'Could not switch SSIS execution target.')
      }
    })
  }, [ssisStudio, schedulePortabilityAnalyze, packageId, solutionId])

  const handleRefreshExecutionTargets = useCallback(() => {
    void ssisStudio.refreshExecutionTargets(true).then(() => {
      if (mountedRef.current) schedulePortabilityAnalyze(undefined, 0)
    })
  }, [ssisStudio, schedulePortabilityAnalyze])

  const handleJumpToPortabilityFinding = useCallback((finding: SsisPortabilityFinding) => {
    if (!model) return
    if (finding.surface === 'connection' || finding.surface === 'connections') {
      if (projectId) ssisStudio.openNode(`folder:${projectId}:connections`)
      ssisStudio.openConnectionsTab()
      return
    }

    const norm = (v: string) => v.trim().replace(/^\{|\}$/g, '').toLowerCase()
    const matchesExec = (exec: SsisExecutableDto, target: string): boolean => {
      const t = norm(target)
      if (!t) return false
      return norm(exec.id) === t || norm(exec.dtsId) === t || norm(exec.refId) === t || norm(exec.objectName) === t
    }
    const findMatchingExec = (list: readonly SsisExecutableDto[], candidates: readonly string[]): SsisExecutableDto | undefined => {
      for (const exec of list) {
        if (candidates.some(c => matchesExec(exec, c))) return exec
        const nested = findMatchingExec(exec.executables, candidates)
        if (nested) return nested
      }
      return undefined
    }

    if (finding.surface === 'dataFlow' || finding.dataFlowTaskId) {
      const taskCandidates = [finding.dataFlowTaskId, finding.nodeId, finding.nodeName].filter((s): s is string => !!s)
      const matchedTask = findMatchingExec(model.executables, taskCandidates)
      if (matchedTask && (matchedTask.hasDataFlow || matchedTask.kind === 'DataFlow')) {
        setActiveDataFlowId(matchedTask.id)
        setSubTab('dataFlow')
        const nodeIdPointsToParentTask = !!finding.nodeId && (
          (!!finding.dataFlowTaskId && norm(finding.nodeId) === norm(finding.dataFlowTaskId))
          || matchesExec(matchedTask, finding.nodeId)
        )
        const compKey = (!nodeIdPointsToParentTask && finding.nodeId) ? finding.nodeId : finding.nodeName
        if (compKey) {
          setDfFocusTarget(prev => ({ componentId: compKey, seq: (prev?.seq ?? 0) + 1 }))
        }
        return
      }
    }

    const candidates = [finding.nodeId, finding.nodeName].filter((s): s is string => !!s)
    const matched = candidates.length > 0 ? findMatchingExec(model.executables, candidates) : undefined
    if (matched) {
      setSubTab('controlFlow')
      setSelectedNodes(new Set([matched.id]))
      setSelectedConstraints(new Set())
      requestAnimationFrame(() => {
        cfCanvasHandleRef.current?.panToNode(matched.id)
      })
    }
  }, [model, projectId, ssisStudio])

  const effectivePortabilityProjectId = projectId ?? packageId

  const handlePreviewTierBMigration = useCallback(async (sourcePath: string, finding?: SsisPortabilityFinding): Promise<SsisTierBMigrationPreview> => {
    return ssisStudio.previewTierBMigration({
      projectId: effectivePortabilityProjectId,
      packageId,
      sourcePath,
      ...(finding ? { kind: finding.surface === 'dataFlow' ? 'scriptComponent' : 'scriptTask' } : {})
    })
  }, [effectivePortabilityProjectId, packageId, ssisStudio])

  const handleApplyTierBMigration = useCallback(async (preview: SsisTierBMigrationPreview) => {
    const updatedSourceFiles: Record<string, string> = {}
    for (const file of preview.files) {
      if (file.changed) {
        updatedSourceFiles[file.relativePath] = file.migratedContent
      }
    }
    const result = await ssisStudio.applyTierBMigration({
      projectId: preview.projectId,
      sourcePath: preview.sourcePath,
      previewToken: preview.previewToken,
      updatedSourceFiles
    })
    return result
  }, [ssisStudio])

  const handleToggleOutputDock = useCallback(() => {
    if (outputOpen && activeDockTab === 'output') {
      setOutputOpen(false)
    } else {
      setActiveDockTab('output')
      setOutputOpen(true)
    }
  }, [outputOpen, activeDockTab])

  const handleToggleProblemsDock = useCallback(() => {
    if (outputOpen && activeDockTab === 'problems') {
      setOutputOpen(false)
    } else {
      setActiveDockTab('problems')
      setOutputOpen(true)
    }
  }, [outputOpen, activeDockTab])

  const handleToggleTimelineDock = useCallback(() => {
    if (outputOpen && activeDockTab === 'timeline') {
      setOutputOpen(false)
    } else {
      setActiveDockTab('timeline')
      setOutputOpen(true)
    }
  }, [outputOpen, activeDockTab])

  // A short run can end before the reply to its start is here.
  const isStartingNewRun = startingRun !== null && execState?.runId === startingRun.previousRunId && (execStatus === 'idle' || execStatus === 'succeeded' || execStatus === 'failed' || execStatus === 'cancelled')
  // An imported SSISDB run is not the last run's, so it stays.
  const shownPerf = isStartingNewRun && perfSnapshot?.source !== 'ssisdb' ? null : perfSnapshot
  const activeHeatMapMetrics = heatMapEnabled && shownPerf ? shownPerf.heatMapByNodeId : undefined
  const perfSourceLabel = perfSnapshot
    ? (perfSnapshot.source === 'ssisdb' && perfSnapshot.executionId !== undefined
      ? `SSISDB #${perfSnapshot.executionId}`
      : perfSnapshot.isLive
        ? 'Live'
        : 'Local')
    : undefined

  const handleToggleHeatMap = useCallback(() => {
    ssisStudio.setHeatMapEnabled(packageId, !heatMapEnabled)
  }, [ssisStudio, packageId, heatMapEnabled])

  const handleSelectPerfNode = useCallback((
    nodeId: string,
    surface: 'controlFlow' | 'dataFlow',
    dataFlowTaskId?: string,
    fallbackCandidates?: readonly string[]
  ) => {
    if (!model) return
    if (!nodeId.trim() && !(fallbackCandidates && fallbackCandidates.length > 0)) return

    if (surface === 'dataFlow') {
      const dfTasks = collectDataFlowTasks(model.executables, model.eventHandlers)
      const scopedTaskPrefix = nodeId.includes('::') ? nodeId.slice(0, nodeId.lastIndexOf('::')) : undefined
      const parentKey = dataFlowTaskId ?? scopedTaskPrefix
      const parentCandidates = [
        dataFlowTaskId,
        scopedTaskPrefix,
        ...(fallbackCandidates ?? []),
        ...collectPerfFallbackCandidates(perfSnapshot, parentKey)
      ]
      const matchedTask = findControlFlowExecutableMatchByCandidates(dfTasks, parentCandidates)
      if (matchedTask) setActiveDataFlowId(matchedTask.id)
      const componentId = nodeId.includes('::') ? nodeId.slice(nodeId.lastIndexOf('::') + 2) : nodeId
      setSubTab('dataFlow')
      setDfFocusTarget(prev => ({ componentId, seq: (prev?.seq ?? 0) + 1 }))
      return
    }

    const matched = findControlFlowExecutableMatchByCandidates(model.executables, [
      nodeId,
      ...(fallbackCandidates ?? []),
      ...collectPerfFallbackCandidates(perfSnapshot, nodeId)
    ])
    if (matched) {
      setSubTab('controlFlow')
      setSelectedNodes(new Set([matched.id]))
      setSelectedConstraints(new Set())
      requestAnimationFrame(() => {
        cfCanvasHandleRef.current?.panToNode(matched.id)
      })
    }
  }, [model, perfSnapshot])

  const currentProjectName = ownerProject?.name ?? ''

  const handleListPerfCatalog = useCallback(async (connId: string) => {
    const res = await ssisStudio.listCatalog({ connectionId: connId })
    return res.folders
  }, [ssisStudio])

  const handleListPerfRuns = useCallback(
    (input: Parameters<typeof ssisStudio.listPerfRuns>[0]) => ssisStudio.listPerfRuns(input),
    [ssisStudio]
  )

  const handleLoadPerfRun = useCallback(
    (input: Parameters<typeof ssisStudio.loadPerfRun>[0], serverLabel?: string) => ssisStudio.loadPerfRun(input, { serverLabel }),
    [ssisStudio]
  )

  const handlePerfImported = useCallback((snapshot: { readonly executionId?: number; readonly matchedNodeCount: number; readonly criticalPathMs: number }) => {
    setActiveDockTab('timeline')
    setOutputOpen(true)
    setExecNotice(`Imported SSISDB execution #${snapshot.executionId} (${snapshot.matchedNodeCount} matched nodes, critical path ${Math.round(snapshot.criticalPathMs)}ms).`)
  }, [])

  const handleClosePerfImport = useCallback(() => setPerfImportOpen(false), [])

  // A run can end before the canvas saw a task of it running; the next one must not move the diagram for it.
  const runOver = ssisRunIsOver(execState?.status ?? 'idle')
  const runActive = startingExecution || (!!execState && execState.status !== 'idle' && !runOver)
  useEffect(() => {
    if (runOver) cfCanvasHandleRef.current?.cancelRunReveal()
  }, [runOver, execState?.runId])

  const handleStartExecution = useCallback(async (mode: 'package' | 'selected') => {
    if (!model || !graphMeta || startingExecutionRef.current) return
    setExecNotice('')
    setSaveError('')
    if (!projectTrusted) {
      setSaveError('This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages locally.')
      return
    }
    launchAbortedRef.current = false
    startingExecutionRef.current = true
    setStartingExecution(true)
    let started = false
    try {
      const saved = await prepareExecution('run')
      if (!saved || !mountedRef.current || launchAbortedRef.current) return

      let scope: 'package' | 'container' | 'subset' = 'package'
      let targetExecutableId: string | undefined
      let selectedExecutableIds: string[] | undefined

      if (mode === 'selected') {
        const ids = [...selectedNodes]
        if (ids.length === 0) return
        const resolved = ids
          .map(id => findExecutableById(model.executables, id))
          .filter((exec): exec is SsisExecutableDto => !!exec)
        if (resolved.length === 0) return
        if (resolved.length === 1 && resolved[0]!.isContainer) {
          scope = 'container'
          targetExecutableId = resolved[0]!.dtsId || resolved[0]!.refId || resolved[0]!.objectName
        } else {
          scope = 'subset'
          selectedExecutableIds = resolved.map(exec => exec.dtsId || exec.refId || exec.objectName)
        }
      }

      if (launchAbortedRef.current) return
      const requestedAtMs = Date.now()
      setStartingRun({ requestedAtMs, previousRunId: ssisStudio.getSnapshot().executionsByPackage[packageId]?.runId })
      if (activeDockTab !== 'timeline') setActiveDockTab('output')
      if (!outputOpen) cfCanvasHandleRef.current?.revealNextRunningTask()
      setOutputOpen(true)
      const res = await ssisStudio.startLocalExecution({
        packageId,
        scope,
        ...(targetExecutableId ? { targetExecutableId } : {}),
        ...(selectedExecutableIds ? { selectedExecutableIds } : {}),
        pauseAtStart
      }, graphMeta.packageName || packageName, requestedAtMs)
      if (launchAbortedRef.current) {
        if (res.supported && res.runId) {
          void ssisStudio.stopLocalExecution(res.runId).catch(() => {})
        }
        return
      }
      started = res.supported
      if (!mountedRef.current) return
      if (!res.supported) {
        notifications?.notify({ key: `ssis:exec:${packageId}`, severity: 'error', message: res.message })
      }
    } catch (error) {
      if (!mountedRef.current) return
      if (ssisStudio.getSnapshot().diagnosticsByPackage[packageId]?.buildFailure) setActiveDockTab('output')
      setSaveError(error instanceof Error ? error.message : 'Could not start local SSIS execution.')
    } finally {
      if (!started) cfCanvasHandleRef.current?.cancelRunReveal()
      startingExecutionRef.current = false
      launchAbortedRef.current = false
      if (mountedRef.current) {
        setStartingExecution(false)
        setStartingRun(null)
      }
    }
  }, [model, graphMeta, projectTrusted, prepareExecution, selectedNodes, ssisStudio, packageId, packageName, pauseAtStart, activeDockTab, outputOpen, notifications])

  const handleResumeExecution = useCallback(async (runId: string) => {
    setExecActionBusy(true)
    try {
      await ssisStudio.resumeLocalExecution(runId)
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(error instanceof Error ? error.message : 'Could not resume local SSIS execution.')
      }
    } finally {
      if (mountedRef.current) setExecActionBusy(false)
    }
  }, [ssisStudio])

  const handleStopExecution = useCallback(async (runId?: string) => {
    // P1-23: If user clicks Stop during launch before a new runId exists, abort the launch instead of stopping an old completed runId.
    if (startingExecutionRef.current && !runId) {
      launchAbortedRef.current = true
      setExecNotice('Canceling package launch…')
      return
    }
    const id = runId ?? execState?.runId
    if (!id) return
    setExecActionBusy(true)
    try {
      await ssisStudio.stopLocalExecution(id)
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(error instanceof Error ? error.message : 'Could not stop local SSIS execution.')
      }
    } finally {
      if (mountedRef.current) setExecActionBusy(false)
    }
  }, [execState?.runId, ssisStudio])

  const handleOpenWinFormsEditor = useCallback(async (
    nodeId?: string,
    hooks?: { readonly onOpeningStarted?: () => void; readonly ignoreDirtyDocId?: string }
  ) => {
    const id = nodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || exec.isContainer || refuseEdit()) return
    if (winFormsOpeningRef.current) return

    setWinFormsNotice('')
    setSaveError('')

    if (!winFormsSupported) {
      setWinFormsNotice('Windows SSIS editors (IDtsTaskUI) require Windows with Varia.SsisHost or a paired Remote Windows host.')
      return
    }
    if (!projectTrusted) {
      setSaveError('This SSIS workspace is in Restricted Mode. Trust the workspace folder before opening Windows SSIS editors.')
      return
    }
    if (activePackageWinFormsSession) {
      setWinFormsNotice('A Windows SSIS editor is already open for this package. Close it before opening another.')
      return
    }

    winFormsOpeningRef.current = true
    setWinFormsOpening(true)
    try {
      const live = await saveForEditorOf(exec, hooks?.ignoreDirtyDocId)
      if (!live) return
      hooks?.onOpeningStarted?.()
      const result = await ssisStudio.openWinFormsEditor({
        packageId,
        targetKind: 'task',
        ...(live.dtsId ? { taskId: live.dtsId } : {}),
        ...(live.refId ? { taskRefId: live.refId } : {}),
        taskName: live.objectName,
        targetTypeLabel: toolboxItemForKind(exec.kind).label,
        cleanGitMode: !(historyRef.current?.current.layout.seededFromDesignTime ?? false)
      })
      if (!mountedRef.current) return
      if (!result.supported) {
        setWinFormsNotice(result.message)
        return
      }
      if (result.forced) {
        setWinFormsNotice('Windows SSIS host was force-closed. Package XML was left unchanged.')
        return
      }
      if (result.outsideChange?.answer === 'cancel') setWinFormsNotice(ssisNotSavedMessage)
      if (result.changed) {
        await reloadPackageGraph()
        if (!mountedRef.current) return
        // H-12: Signal DataFlowView to clear cached sessions and reload updated .dtsx from disk after WinForms edits.
        setWinFormsReloadSeq(s => s + 1)
        setWinFormsNotice(`Applied Windows SSIS editor changes for "${exec.objectName}" and saved canonical .dtsx XML.`)
      }
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError(error instanceof Error ? error.message : 'Could not open the Windows SSIS editor.')
    } finally {
      winFormsOpeningRef.current = false
      if (mountedRef.current) setWinFormsOpening(false)
    }
  }, [
    selectedNodes,
    activeScope,
    winFormsSupported,
    projectTrusted,
    activePackageWinFormsSession,
    saveForEditorOf,
    ssisStudio,
    packageId,
    reloadPackageGraph,
    refuseEdit
  ])

  const handleDataFlowWinFormsPackageChanged = useCallback(async () => {
    await reloadPackageGraph()
    if (mountedRef.current) setWinFormsReloadSeq(s => s + 1)
  }, [reloadPackageGraph])

  const handleOpenRemoteExtensionEditor = useCallback(async (exec: SsisExecutableDto) => {
    if (refuseEdit()) return
    setSaveError('')
    try {
      // M-15 + H-12: Flush dirty Control Flow & Data Flow edits before launching remote extension reflection.
      const live = await saveForEditorOf(exec)
      if (!live) return
      await ssisStudio.openRemoteExtensionEditor({
        packageId,
        targetKind: 'task',
        taskId: live.dtsId || live.refId || live.id,
        taskRefId: live.refId,
        taskName: live.objectName
      })
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(error instanceof Error ? error.message : 'Could not open extension properties editor.')
      }
    }
  }, [saveForEditorOf, ssisStudio, packageId, refuseEdit])

  const handleRefreshLibrary = useCallback(() => {
    void ssisStudio.refreshSharedScripts()
    void ssisStudio.refreshBlueprints()
  }, [ssisStudio])

  const openBindingInspectorForScript = useCallback((targetId: string, scriptName: string, sourcePath: string, isLinked: boolean) => {
    setBindingDrawer({
      targetId,
      scriptName,
      sourcePath,
      isLinked,
      scan: null,
      loading: true,
      saving: false,
      detaching: false
    })
    if (!projectId) {
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, loading: false } : prev))
      return
    }
    void ssisStudio.scanScriptContract({ projectId, packageId, sourcePath, targetId }).then(scan => {
      if (!mountedRef.current) return
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, scan, loading: false } : prev))
    }).catch(() => {
      if (!mountedRef.current) return
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, loading: false } : prev))
    })
  }, [projectId, packageId, ssisStudio])

  const activeScopeKeyRef = useRef<string>('')
  activeScopeKeyRef.current = activeScope?.scopeKey ?? ''

  const insertSharedScriptAt = useCallback((
    entry: { readonly name: string; readonly sourcePath: string },
    mode: SsisLibraryInsertMode,
    position: Point,
    parentContainerId: string | null
  ): Promise<void> => withoutLink(async () => {
    if (!graphMeta || subTab !== 'controlFlow') return
    const targetSubTab = subTab
    const targetScopeKey = activeScopeKeyRef.current
    const targetHistory = historyRef.current
    const targetGen = scopeMutationGenRef.current
    setSaveError('')
    try {
      const prepared = await ssisStudio.insertSharedScript({
        packageId,
        kind: 'scriptTask',
        sharedSourcePath: entry.sourcePath,
        mode,
        displayName: entry.name
      })
      // H-13: Abort if user switched sub-tab, scope, or reloaded while insertSharedScript was in flight.
      if (
        !mountedRef.current
        || historyRef.current !== targetHistory
        || scopeMutationGenRef.current !== targetGen
        || subTabRef.current !== targetSubTab
        || activeScopeKeyRef.current !== targetScopeKey
      ) {
        return
      }
      let createdId = prepared.dtsId
      commitScopeMutation('logical', (scope, scopeKey) => {
        const res = addLibraryScriptTaskToScope(scope, {
          dtsId: prepared.dtsId,
          displayName: prepared.displayName,
          objectDataXml: prepared.objectDataXml
        }, position, parentContainerId, scopeKey)
        createdId = res.createdId
        return res.state
      })
      selectAdded([createdId])
      if (prepared.isLinked) {
        openBindingInspectorForScript(prepared.targetId, prepared.displayName, prepared.sourcePath, true)
      } else {
        setWinFormsNotice(`Inserted local script copy "${prepared.displayName}" (${prepared.sourcePath}).`)
      }
    } catch (error) {
      if (mountedRef.current && scopeMutationGenRef.current === targetGen) {
        setSaveError(error instanceof Error ? error.message : 'Could not insert shared script.')
      }
    }
  }), [graphMeta, subTab, packageId, ssisStudio, commitScopeMutation, selectAdded, openBindingInspectorForScript, withoutLink])

  const handleInsertSharedScriptFromToolbox = useCallback((entry: SsisSharedScriptIndexEntry, mode: SsisLibraryInsertMode) => {
    if (refuseEdit()) return
    const { position, parentId } = computeNextToolboxInsertTarget()
    void insertSharedScriptAt(entry, mode, position, parentId)
  }, [computeNextToolboxInsertTarget, insertSharedScriptAt, refuseEdit])

  const handleDropSharedScript = useCallback((payload: SsisSharedScriptDragPayload, position: Point, parentContainerId: string | null) => {
    if (!refuseEdit()) void insertSharedScriptAt({ name: payload.name, sourcePath: payload.sourcePath }, payload.mode, position, parentContainerId)
  }, [insertSharedScriptAt, refuseEdit])

  const openBlueprintInstantiateModal = useCallback((
    blueprint: SsisBlueprintSummaryView,
    position?: Point,
    targetContainerId: string | null = null
  ) => {
    // H-18: Never open Control Flow blueprint instantiation from Event Handlers.
    if (subTabRef.current !== 'controlFlow' || refuseEdit()) return
    const pos = position ?? getActiveCanvasHandle()?.getViewportCenterWorld() ?? { x: 140, y: 120 }
    setInstantiateRequest({ blueprint, position: pos, targetContainerId })
  }, [getActiveCanvasHandle, refuseEdit])

  const handleInsertBlueprintFromToolbox = useCallback((bp: SsisBlueprintSummaryView) => {
    openBlueprintInstantiateModal(bp)
  }, [openBlueprintInstantiateModal])

  const handleDropBlueprint = useCallback((payload: SsisBlueprintDragPayload, position: Point, parentContainerId: string | null) => {
    if (subTabRef.current !== 'controlFlow') return
    const found = blueprints.find(bp => bp.name.toLowerCase() === payload.name.toLowerCase() && bp.kind === 'controlFlow')
    if (found) {
      openBlueprintInstantiateModal(found, position, parentContainerId)
    } else {
      void ssisStudio.getBlueprint(payload.name).then(res => {
        if (!mountedRef.current || subTabRef.current !== 'controlFlow') return
        if (res.blueprint.kind === 'controlFlow') {
          openBlueprintInstantiateModal(res.blueprint, position, parentContainerId)
        }
      }).catch(err => {
        if (mountedRef.current) setSaveError(err instanceof Error ? err.message : 'Could not load blueprint.')
      })
    }
  }, [blueprints, ssisStudio, openBlueprintInstantiateModal])

  const handleOpenSaveBlueprint = useCallback((targetNodeId?: string) => {
    // H-18: Save as Blueprint is Control-Flow-only and must not run on Event Handlers.
    if (subTabRef.current !== 'controlFlow' || !activeScope) return
    const ids = targetNodeId && !selectedNodes.has(targetNodeId)
      ? [targetNodeId]
      : (selectedNodes.size > 0 ? [...selectedNodes] : (targetNodeId ? [targetNodeId] : []))
    if (ids.length === 0) return
    setSaveBlueprintIds(ids)
    setSaveBlueprintOpen(true)
  }, [activeScope, selectedNodes])

  const handleOpenInsertBlueprintByName = useCallback((blueprintName?: string) => {
    // H-18: Insert Blueprint is Control-Flow-only and must not run on Event Handlers.
    if (subTabRef.current !== 'controlFlow') return
    const cfBlueprints = blueprints.filter(bp => bp.kind === 'controlFlow')
    const chosen = blueprintName
      ? cfBlueprints.find(bp => bp.name.toLowerCase() === blueprintName.toLowerCase())
      : cfBlueprints[0]
    if (chosen) {
      openBlueprintInstantiateModal(chosen)
      return
    }
    if (blueprintName) {
      void ssisStudio.getBlueprint(blueprintName).then(res => {
        if (!mountedRef.current || subTabRef.current !== 'controlFlow') return
        if (res.blueprint.kind === 'controlFlow') {
          openBlueprintInstantiateModal(res.blueprint)
        } else {
          setWinFormsNotice(`"${res.blueprint.name}" is a Data Flow blueprint. Switch to the Data Flow tab to insert it.`)
        }
      }).catch(err => {
        if (mountedRef.current) setSaveError(err instanceof Error ? err.message : 'Could not load blueprint.')
      })
    } else {
      setWinFormsNotice('No Control Flow blueprints found yet. Right-click tasks or containers and choose "Save as Blueprint…".')
    }
  }, [blueprints, openBlueprintInstantiateModal, ssisStudio])

  const handleCanDetachScript = useCallback((targetNodeId?: string): boolean => {
    if (!activeScope || !projectId) return false
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id) return false
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || exec.kind !== 'ScriptTask') return false
    return sharedScripts.some(s =>
      s.usages.some(u => u.isLinked && (u.targetId === exec.id || u.targetId === exec.dtsId || u.targetId === exec.refId))
    )
  }, [activeScope, projectId, selectedNodes, sharedScripts])

  /** `saveFirst` after an editor closed for this: the detached task is read back from the file, which needs what it applied. */
  const handleDetachScriptNode = useCallback(async (targetNodeId?: string, options?: { readonly saveFirst?: boolean }) => {
    if (!activeScope || !projectId) return
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || refuseEdit() || !leaveEditor({ kind: 'detach', task: followTask(exec) })) return
    setEditorTarget(null)
    if (options?.saveFirst && (!await ensureAllPackageChangesSaved() || !mountedRef.current)) return
    setBindingDrawer(prev => (prev && (prev.targetId === exec.id || prev.targetId === exec.dtsId) ? { ...prev, detaching: true } : prev))
    const targetSubTab = subTabRef.current
    const targetScopeKey = activeScopeKeyRef.current
    const targetHistory = historyRef.current
    const targetGen = scopeMutationGenRef.current
    void withoutLink(() => ssisStudio.detachSharedScript({
      projectId,
      packageId,
      targetId: exec.dtsId || exec.id,
      writeUpdatedPackage: true
    }).then(async res => {
      if (
        !mountedRef.current
        || historyRef.current !== targetHistory
        || scopeMutationGenRef.current !== targetGen
        || subTabRef.current !== targetSubTab
        || activeScopeKeyRef.current !== targetScopeKey
      ) {
        return
      }
      setWinFormsNotice(`Detached "${exec.objectName}" to local copy (${res.newSourcePath}).`)
      if (bindingDrawer && (bindingDrawer.targetId === exec.id || bindingDrawer.targetId === exec.dtsId)) {
        setBindingDrawer(prev => (prev ? { ...prev, isLinked: false, sourcePath: res.newSourcePath, detaching: false } : null))
      }
      // H-13: Preserve unsaved edits & Undo history if the user has pending history; otherwise reload cleanly.
      if (targetHistory && (targetHistory.isLogicalDirty || targetHistory.canUndo)) {
        const loaded = await ssisStudio.loadPackageGraph(packageId)
        if (
          !mountedRef.current
          || historyRef.current !== targetHistory
          || scopeMutationGenRef.current !== targetGen
          || subTabRef.current !== targetSubTab
          || activeScopeKeyRef.current !== targetScopeKey
        ) {
          return
        }
        const detachedExec = findExecutableById(loaded.executables, exec.id)
          ?? (exec.dtsId ? findExecutableById(loaded.executables, exec.dtsId) : undefined)
        if (detachedExec) {
          commitScopeMutation('logical', scope => replaceExecutableInScope(scope, { ...detachedExec, id: exec.id }))
        }
      } else {
        await reloadPackageGraph()
      }
    })).catch(err => {
      if (mountedRef.current && scopeMutationGenRef.current === targetGen) {
        setBindingDrawer(prev => (prev ? { ...prev, detaching: false } : null))
        setSaveError(err instanceof Error ? err.message : 'Could not detach linked script to local copy.')
      }
    })
  }, [activeScope, projectId, packageId, selectedNodes, ssisStudio, bindingDrawer, commitScopeMutation, reloadPackageGraph, leaveEditor, ensureAllPackageChangesSaved, refuseEdit, withoutLink])

  // Register active canvas controller for Varia's KeybindingService & MenuService commands.
  // P1-05 + H-09: Keep registration stable via ref (never re-registering on background slice updates!) and guard with subTab !== 'dataFlow'.
  const ready = !loading && !loadError && !!model && !!graphMeta
  const controllerActionsRef = useRef({
    ready,
    runActive,
    handleUndo,
    handleRedo,
    saveOpenEditorsAndPackage,
    handleDeleteSelection,
    handleSelectAll,
    handleSelectBeside,
    handleCommitDrag,
    handleStartExecution,
    handleStopExecution,
    handleAutoLayout,
    startRename,
    handleToggleDisable,
    handleSetDisabled,
    handleToggleContainerCollapse,
    handleSetContainerCollapsed,
    handleUpdateConstraint,
    handleSetConstraintLogicalAnd,
    openExecutableEditor,
    openConstraintEditor,
    editScriptOf,
    handleOpenLinkSharedForTask,
    handleOpenPromoteScriptTask,
    handleOpenWinFormsEditor,
    handleOpenSaveBlueprint,
    handleOpenInsertBlueprintByName,
    handleCanDetachScript,
    handleDetachScriptNode,
    selectedNodes,
    selectedConstraints,
    activeScope,
    getActiveCanvasHandle,
    openPropertiesForTarget: undefined as ((nodeId?: string, constraintId?: string) => void) | undefined
  })
  controllerActionsRef.current = {
    ready,
    runActive,
    handleUndo,
    handleRedo,
    saveOpenEditorsAndPackage,
    handleDeleteSelection,
    handleSelectAll,
    handleSelectBeside,
    handleCommitDrag,
    handleStartExecution,
    handleStopExecution,
    handleAutoLayout,
    startRename,
    handleToggleDisable,
    handleSetDisabled,
    handleToggleContainerCollapse,
    handleSetContainerCollapsed,
    handleUpdateConstraint,
    handleSetConstraintLogicalAnd,
    openExecutableEditor,
    openConstraintEditor,
    editScriptOf,
    handleOpenLinkSharedForTask,
    handleOpenPromoteScriptTask,
    handleOpenWinFormsEditor,
    handleOpenSaveBlueprint,
    handleOpenInsertBlueprintByName,
    handleCanDetachScript,
    handleDetachScriptNode,
    selectedNodes,
    selectedConstraints,
    activeScope,
    getActiveCanvasHandle,
    openPropertiesForTarget: undefined
  }

  useEffect(() => {
    const returnedFromDataFlow = prevSubTabRef.current === 'dataFlow' && subTab !== 'dataFlow'
    prevSubTabRef.current = subTab
    if (!active) return
    if (subTab === 'dataFlow') return
    const isEventHandlers = subTab === 'eventHandlers'
    return registerSsisCanvasController({
      packageId,
      undo: () => controllerActionsRef.current.handleUndo(),
      redo: () => controllerActionsRef.current.handleRedo(),
      save: () => { void controllerActionsRef.current.saveOpenEditorsAndPackage() },
      deleteSelection: (nodeId, constraintId) => controllerActionsRef.current.handleDeleteSelection(nodeId, constraintId),
      selectAll: () => controllerActionsRef.current.handleSelectAll(),
      zoomFit: () => controllerActionsRef.current.getActiveCanvasHandle()?.zoomToFit(),
      zoomIn: () => controllerActionsRef.current.getActiveCanvasHandle()?.zoomIn(),
      zoomOut: () => controllerActionsRef.current.getActiveCanvasHandle()?.zoomOut(),
      resetZoom: () => controllerActionsRef.current.getActiveCanvasHandle()?.resetZoom(),
      nudgeSelection: (dx, dy, repeat) => {
        const { selectedNodes: nodes, selectedConstraints: constraints, handleCommitDrag: move, handleSelectBeside: select } = controllerActionsRef.current
        if (repeat && pressSelectedRef.current) return
        pressSelectedRef.current = nodes.size === 0 && constraints.size === 0
        if (pressSelectedRef.current) select(1)
        else move(dx, dy)
      },
      selectBeside: step => controllerActionsRef.current.handleSelectBeside(step),
      runPackage: () => { void controllerActionsRef.current.handleStartExecution('package') },
      isReady: () => controllerActionsRef.current.ready,
      isRunning: () => startingExecutionRef.current || controllerActionsRef.current.runActive,
      stopExecution: () => { void controllerActionsRef.current.handleStopExecution() },
      autoLayout: () => controllerActionsRef.current.handleAutoLayout(),
      renameSelected: nodeId => controllerActionsRef.current.startRename(nodeId),
      toggleDisable: (nodeId, constraintId) => controllerActionsRef.current.handleToggleDisable(nodeId, constraintId),
      setDisabled: (disabled, nodeId, constraintId) => controllerActionsRef.current.handleSetDisabled(disabled, nodeId, constraintId),
      toggleCollapse: nodeId => {
        const cur = controllerActionsRef.current
        const id = nodeId ?? (cur.selectedNodes.size === 1 ? [...cur.selectedNodes][0] : undefined)
        if (id) cur.handleToggleContainerCollapse(id)
      },
      setCollapsed: (collapsed, nodeId) => controllerActionsRef.current.handleSetContainerCollapsed(collapsed, nodeId),
      setConstraintValue: (value, constraintId) => {
        const cur = controllerActionsRef.current
        const id = constraintId ?? (cur.selectedConstraints.size === 1 ? [...cur.selectedConstraints][0] : undefined)
        if (id) cur.handleUpdateConstraint(id, { value })
      },
      toggleConstraintLogicalAnd: constraintId => {
        const cur = controllerActionsRef.current
        const id = constraintId ?? (cur.selectedConstraints.size === 1 ? [...cur.selectedConstraints][0] : undefined)
        if (!id || !cur.activeScope) return
        const pc = findConstraintById(cur.activeScope.state.executables, cur.activeScope.state.precedenceConstraints, id)
        if (pc) cur.handleUpdateConstraint(id, { logicalAnd: !pc.logicalAnd })
      },
      setConstraintLogicalAnd: (logicalAnd, constraintId) => controllerActionsRef.current.handleSetConstraintLogicalAnd(logicalAnd, constraintId),
      openEventHandlers: targetNodeId => {
        if (subTabRef.current === 'eventHandlers') return
        setSubTab('eventHandlers')
        setSelectedNodes(new Set())
        setSelectedConstraints(new Set())
        if (targetNodeId) setEhTargetId(targetNodeId)
        setEhEventName('OnError')
      },
      editScript: targetNodeId => {
        controllerActionsRef.current.editScriptOf(targetNodeId)
      },
      linkSharedScript: targetNodeId => {
        controllerActionsRef.current.handleOpenLinkSharedForTask(targetNodeId)
      },
      promoteScriptToShared: targetNodeId => {
        controllerActionsRef.current.handleOpenPromoteScriptTask(targetNodeId)
      },
      editSelected: (targetNodeId, targetConstraintId) => {
        const cur = controllerActionsRef.current
        if (targetConstraintId) cur.openConstraintEditor(targetConstraintId)
        else if (targetNodeId) cur.openExecutableEditor(targetNodeId, { forceModal: true })
        else if (cur.selectedConstraints.size === 1) cur.openConstraintEditor()
        else if (cur.selectedNodes.size === 1) cur.openExecutableEditor(undefined, { forceModal: true })
      },
      openWinFormsEditor: targetNodeId => {
        void controllerActionsRef.current.handleOpenWinFormsEditor(targetNodeId)
      },
      ...(isEventHandlers ? {} : {
        saveAsBlueprint: (targetNodeId?: string) => controllerActionsRef.current.handleOpenSaveBlueprint(targetNodeId),
        insertBlueprint: (bpName?: string) => controllerActionsRef.current.handleOpenInsertBlueprintByName(bpName)
      }),
      canDetachScript: targetNodeId => controllerActionsRef.current.handleCanDetachScript(targetNodeId),
      detachScriptToLocalCopy: targetNodeId => { void controllerActionsRef.current.handleDetachScriptNode(targetNodeId) },
      isEventHandlerScope: () => subTabRef.current === 'eventHandlers',
      openProperties: (nodeId, constraintId) => controllerActionsRef.current.openPropertiesForTarget?.(nodeId, constraintId)
    }, returnedFromDataFlow ? { activate: true } : undefined)
  }, [active, subTab, packageId])

  const selectedSingleExec = useMemo(() => {
    if (!activeScope || selectedNodes.size !== 1) return undefined
    const id = [...selectedNodes][0]!
    return findExecutableById(activeScope.state.executables, id)
  }, [activeScope, selectedNodes])

  const selectedSingleConstraint = useMemo(() => {
    if (!activeScope || selectedConstraints.size !== 1) return undefined
    const id = [...selectedConstraints][0]!
    return findConstraintById(activeScope.state.executables, activeScope.state.precedenceConstraints, id)
  }, [activeScope, selectedConstraints])

  /** Chosen in Properties while a failed reload stood in the place of the canvas, for when Retry brings that back. */
  const revealOnceShownRef = useRef<string | null>(null)
  /** What the Properties pane's list chose. Only the shown surface follows, and an object that is elsewhere changes nothing. */
  const selectOnSurface = (target: SsisPropertyTarget) => {
    if (!active || !activeScope) return
    const { executables, precedenceConstraints } = activeScope.state
    const id = target.kind === 'executable' && findExecutableById(executables, target.executableId) ? target.executableId
      : target.kind === 'constraint' && findConstraintById(executables, precedenceConstraints, target.constraintId) ? target.constraintId
        : undefined
    // Nothing selected stands for the surface itself: the package, or the event handler.
    const surface = target.kind === 'package' ? subTab === 'controlFlow' : target.kind === 'eventHandler' && target.eventHandlerId === activeScope.handlerId
    if (!id && !surface) return
    setSelectedNodes(new Set(id && target.kind === 'executable' ? [id] : []))
    setSelectedConstraints(new Set(id && target.kind === 'constraint' ? [id] : []))
    const canvas = getActiveCanvasHandle()
    // The last choice counts: the surface itself has nothing to bring into view.
    revealOnceShownRef.current = canvas ? null : id ?? null
    if (id) canvas?.revealItem(id)
  }

  // Unified Properties Pane live source + selection publishing (Control Flow & Event Handlers)
  const propSourceListenersRef = useRef(new Set<() => void>())
  const propSourceStateRef = useRef({
    model,
    graphMeta,
    revisionTick,
    connections: availableConnections,
    projectProtectionLevel: ownerProject?.protectionLevel,
    openExecutableEditor,
    openConstraintEditor,
    selectOnSurface,
    saveOpenEditorsAndPackage
  })
  propSourceStateRef.current = {
    model,
    graphMeta,
    revisionTick,
    connections: availableConnections,
    projectProtectionLevel: ownerProject?.protectionLevel,
    openExecutableEditor,
    openConstraintEditor,
    selectOnSurface,
    saveOpenEditorsAndPackage
  }

  useEffect(() => {
    for (const listener of [...propSourceListenersRef.current]) listener()
  }, [model, graphMeta, revisionTick, availableConnections, ownerProject?.protectionLevel, hasDirtyOpenEditor])

  const packageLoaded = Boolean(model && graphMeta)
  useEffect(() => {
    if (!ssisDocuments || !packageLoaded) return
    const source = createPackageLivePropertySource({
      packageId,
      ...(projectId ? { projectId } : {}),
      getModel: () => historyRef.current?.current ?? propSourceStateRef.current.model,
      getGraphMeta: () => propSourceStateRef.current.graphMeta,
      getAuthoritativeDataFlows: () => authoritativeLayoutRef.current?.dataFlows ?? historyRef.current?.current.layout.dataFlows ?? {},
      getProjectProtectionLevel: () => propSourceStateRef.current.projectProtectionLevel,
      getConnections: () => propSourceStateRef.current.connections,
      getRevision: () => propSourceStateRef.current.revisionTick,
      subscribe: listener => {
        propSourceListenersRef.current.add(listener)
        return () => { propSourceListenersRef.current.delete(listener) }
      },
      commitModel: (nextModel, rekeyedDataFlows) => {
        const hist = historyRef.current
        if (!hist || packageLinks.refuse(packageId)) return false
        authoritativeLayoutRef.current = nextModel.layout
        if (durableSession) durableSession.authoritativeLayout = nextModel.layout
        hist.pushLogical(nextModel)
        if (durableStore) {
          durableStore.syncControlFlowDirty(packageId)
          durableStore.notify(packageId)
        }
        if (rekeyedDataFlows) {
          scheduleLayoutSave(nextModel.layout, { replaceDataFlows: true })
        }
        setModel(nextModel)
        setRevisionTick(t => t + 1)
      },
      isDirty: () => Boolean(historyRef.current?.isLogicalDirty)
        || (durableStore ? durableStore.isAnyDataFlowDirty(packageId) : false)
        || (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => isSsisEditorDirtyDoc(doc.id, packageId)) ?? false),
      save: () => propSourceStateRef.current.saveOpenEditorsAndPackage(),
      selectOnSurface: target => propSourceStateRef.current.selectOnSurface(target),
      editExecutable: id => propSourceStateRef.current.openExecutableEditor(id, { forceModal: true }),
      editConstraint: id => propSourceStateRef.current.openConstraintEditor(id)
    })
    const disp = ssisDocuments.properties.registerLiveSource(source)
    return () => disp.dispose()
  }, [ssisDocuments, ssisStudio, packageLinks, packageLoaded, packageId, projectId, durableSession, durableStore, scheduleLayoutSave])

  useEffect(() => {
    if (!ssisDocuments || packageLoaded || !loadError) return
    const failure = ssisDocuments.properties.registerLoadFailure(packageId, loadError)
    return () => failure.dispose()
  }, [ssisDocuments, packageLoaded, packageId, loadError])

  const resolveCanvasPropertyTarget = useCallback((nodeId?: string, constraintId?: string): SsisPropertyTarget | null => {
    if (!model || !graphMeta) return null
    if (constraintId) {
      const pc = findConstraintAnywhere(model, constraintId)?.constraint
      return {
        kind: 'constraint',
        packageId,
        ...(projectId ? { projectId } : {}),
        constraintId,
        constraintName: pc?.objectName || 'Precedence Constraint'
      }
    }
    if (nodeId) {
      if (selectedNodes.size > 1 && selectedNodes.has(nodeId)) {
        return { kind: 'multiExecutable', packageId, ...(projectId ? { projectId } : {}), executableIds: [...selectedNodes] }
      }
      const exec = findExecutableAnywhere(model, nodeId)?.executable
      return {
        kind: 'executable',
        packageId,
        ...(projectId ? { projectId } : {}),
        executableId: nodeId,
        executableName: exec?.objectName ?? nodeId
      }
    }
    if (selectedNodes.size > 1) {
      return { kind: 'multiExecutable', packageId, ...(projectId ? { projectId } : {}), executableIds: [...selectedNodes] }
    }
    if (selectedSingleExec) {
      return {
        kind: 'executable',
        packageId,
        ...(projectId ? { projectId } : {}),
        executableId: selectedSingleExec.id,
        executableName: selectedSingleExec.objectName
      }
    }
    if (selectedSingleConstraint) {
      return {
        kind: 'constraint',
        packageId,
        ...(projectId ? { projectId } : {}),
        constraintId: selectedSingleConstraint.id,
        constraintName: selectedSingleConstraint.objectName || 'Precedence Constraint'
      }
    }
    if (subTab === 'eventHandlers' && activeScope?.handlerId) {
      return {
        kind: 'eventHandler',
        packageId,
        ...(projectId ? { projectId } : {}),
        eventHandlerId: activeScope.handlerId,
        eventName: ehEventName
      }
    }
    return {
      kind: 'package',
      packageId,
      ...(projectId ? { projectId } : {}),
      packageName: graphMeta.packageName
    }
  }, [model, graphMeta, packageId, projectId, selectedNodes, selectedSingleExec, selectedSingleConstraint, subTab, activeScope?.handlerId, ehEventName])

  const openPropertiesForTarget = useCallback((nodeId?: string, constraintId?: string) => {
    const target = resolveCanvasPropertyTarget(nodeId, constraintId)
    ssisDocuments?.properties.open(target, { focus: true })
  }, [resolveCanvasPropertyTarget, ssisDocuments])

  controllerActionsRef.current.openPropertiesForTarget = openPropertiesForTarget

  const designerSurfaceReady = !loading && !loadError && Boolean(model && graphMeta)
  const prevPropSelectionRef = useRef<PackageCanvasSelectionSnapshot>({
    active: false,
    subTab: '',
    nodes: selectedNodes,
    constraints: selectedConstraints,
    handlerId: null
  })

  useEffect(() => {
    const curHandlerId = subTab === 'eventHandlers' ? (activeScope?.handlerId ?? null) : null
    const prev = prevPropSelectionRef.current
    const nextSnap: PackageCanvasSelectionSnapshot = {
      active: active && currentDocument,
      subTab,
      nodes: selectedNodes,
      constraints: selectedConstraints,
      handlerId: curHandlerId
    }
    prevPropSelectionRef.current = nextSnap
    if (!nextSnap.active || !ssisDocuments) return
    if (!designerSurfaceReady) {
      // Show the package while it loads. A later retry must respect a manual choice in the meantime.
      if (!prev.active) ssisDocuments.properties.select({
        kind: 'package', packageId, packageName, ...(projectId ? { projectId } : {})
      }, 'selection')
      return
    }
    if (subTab === 'dataFlow') return
    const target = resolveCanvasPropertyTarget()
    if (!target) return
    if (shouldPublishPackagePropertySelection(prev, nextSnap, ssisDocuments.properties.target, target)) {
      ssisDocuments.properties.select(target, 'selection')
    }
  }, [active, currentDocument, subTab, selectedNodes, selectedConstraints, activeScope?.handlerId, ssisDocuments, designerSurfaceReady, resolveCanvasPropertyTarget, packageId, packageName, projectId])

  const dataFlowTasks = useMemo(
    () => (model ? collectDataFlowTasks(model.executables, model.eventHandlers) : []),
    [model]
  )
  const knownOutputNodes = useMemo(
    () => (model ? collectKnownOutputNodes(model.executables) : []),
    [model]
  )

  const canUndo = historyRef.current?.canUndo ?? false
  const canRedo = historyRef.current?.canRedo ?? false
  const totalEventHandlerCount = useMemo(() => {
    if (!model) return 0
    let count = model.eventHandlers.length
    const walk = (list: readonly SsisExecutableDto[]) => {
      for (const exec of list) {
        count += exec.eventHandlers.length
        walk(exec.executables)
      }
    }
    walk(model.executables)
    return count
  }, [model])

  const connectionsPending = connectionsLoading && !connectionsByProject[projectId ?? packageId] && !(solutionId && connectionsByProject[solutionId])

  const connProjectId = workspaceKind === 'standalone'
    ? (standalonePackageId ?? solutionId ?? packageId)
    : (projectId ?? '')
  const testingConnSet = useMemo(() => new Set(testingConnectionIds), [testingConnectionIds])

  const designerRootRef = useRef<HTMLDivElement>(null)
  const headersWrapRef = useRef<HTMLDivElement>(null)
  const designerBodyRef = useRef<HTMLDivElement>(null)
  const subTabRefs = useRef<Partial<Record<(typeof packageSubTabOrder)[number], HTMLButtonElement | null>>>({})
  const selectSubTab = useCallback((next: (typeof packageSubTabOrder)[number]) => {
    setSubTab(next)
    if (next !== 'dataFlow') {
      setSelectedNodes(new Set())
      setSelectedConstraints(new Set())
    }
  }, [])
  const handleSubTabKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const index = packageSubTabOrder.indexOf(subTab)
    const next = event.key === 'Home'
      ? packageSubTabOrder[0]
      : event.key === 'End'
        ? packageSubTabOrder[packageSubTabOrder.length - 1]!
        : packageSubTabOrder[(index + (event.key === 'ArrowRight' ? 1 : -1) + packageSubTabOrder.length) % packageSubTabOrder.length]!
    if (next !== subTab) selectSubTab(next)
    subTabRefs.current[next]?.focus()
  }, [subTab, selectSubTab])
  const handleDataFlowSaved = useCallback((taskId: string, taskRefId: string | undefined, componentCount: number) => {
    const hist = historyRef.current
    if (!hist) return
    hist.updateDataFlowComponentCountInPlace(taskId, taskRefId, componentCount)
    setModel(hist.current)
    setRevisionTick(t => t + 1)
  }, [])
  const [designerMetrics, setDesignerMetrics] = useState<{
    readonly height: number | undefined
    readonly headersHeight: number
  }>({ height: undefined, headersHeight: 0 })

  useEffect(() => {
    const id = revealOnceShownRef.current
    if (!designerSurfaceReady || !id) return
    revealOnceShownRef.current = null
    // Something else, such as the project, can have been chosen after it.
    const shown = ssisDocuments?.properties.target
    if (shown?.kind === 'executable' ? shown.executableId === id : shown?.kind === 'constraint' && shown.constraintId === id) getActiveCanvasHandle()?.revealItem(id)
  }, [designerSurfaceReady, getActiveCanvasHandle, ssisDocuments])
  /** The Data Flow on view, also while the page of a failed read stands in its place. */
  const followedDataFlowRef = useRef<string | null>(null)
  useEffect(() => {
    if (!active || !currentDocument || subTab !== 'dataFlow') followedDataFlowRef.current = null
    else if (designerSurfaceReady) followedDataFlowRef.current = activeDataFlowId ?? dataFlowTasks[0]?.id ?? null
  }, [active, currentDocument, subTab, designerSurfaceReady, activeDataFlowId, dataFlowTasks])
  const bodyWidth = useDesignerWidth(designerBodyRef, designerSurfaceReady)
  useLayoutEffect(() => {
    if (!designerSurfaceReady) return
    const rootEl = designerRootRef.current
    const headersEl = headersWrapRef.current
    const disposers: Array<{ dispose: () => void }> = []
    if (rootEl && headersEl) {
      const measureVertical = () => {
        const rootH = rootEl.clientHeight
        const rectH = headersEl.getBoundingClientRect().height
        const headersH = Math.ceil(rectH > 0 ? rectH : (headersEl.offsetHeight || headersEl.clientHeight))
        const nextHeight = rootH > 0 ? rootH : undefined
        setDesignerMetrics(prev => (
          prev.height === nextHeight && prev.headersHeight === headersH
            ? prev
            : { height: nextHeight, headersHeight: headersH }
        ))
      }
      measureVertical()
      disposers.push(observeResize([rootEl, headersEl], measureVertical))
    }
    return () => {
      for (const d of disposers) d.dispose()
    }
  }, [designerSurfaceReady])

  // The surface just shown takes the keyboard that went with the one it replaced: a canvas now hidden, or a button of the bar over it.
  const shownSubTabRef = useRef(subTab)
  useLayoutEffect(() => {
    if (shownSubTabRef.current === subTab) return
    shownSubTabRef.current = subTab
    const area = designerRootRef.current, focused = area?.ownerDocument.activeElement
    if (!active || !area || !focusNowhere(focused, area) && !(focused && area.contains(focused) && focused.closest('[hidden]'))) return
    focusContent(area)
  }, [active, subTab])

  const bottomDockSpecs = useMemo(() => ([
    { id: 'dataViewer' as const, storageKey: 'ssis.pkg.dataViewer', bounds: DATA_VIEWER_BOUNDS, open: dataViewerOpen },
    { id: 'outputDock' as const, storageKey: 'ssis.pkg.outputDock', bounds: OUTPUT_DOCK_BOUNDS, open: outputOpen },
    { id: 'connTray' as const, storageKey: 'ssis.connTray', bounds: CONN_TRAY_BOUNDS, open: true, collapsed: connTrayCollapsed, collapsedSize: 30 }
  ]), [dataViewerOpen, outputOpen, connTrayCollapsed])
  // Each open, non-collapsed bottom ResizableDock mounts a horizontal .varia-sash (5 px height, -2 px vertical margin = 1 px layout height).
  const bottomDockSashOverhead = (dataViewerOpen ? 1 : 0) + (outputOpen ? 1 : 0) + (connTrayCollapsed ? 0 : 1)
  const bottomDockOverhead = designerMetrics.headersHeight + bottomDockSashOverhead
  const bottomDockMinPrimaryHeight = subTab === 'dataFlow'
    ? minPrimaryBesidePanes(designerMetrics.height, bottomDockOverhead, SSIS_DATA_FLOW_MIN_BODY_HEIGHT, SSIS_DESIGNER_MIN_BODY_HEIGHT, bottomDockSpecs)
    : SSIS_DESIGNER_MIN_BODY_HEIGHT
  const bottomDocks = useFlexPanes(designerMetrics.height, bottomDockOverhead, bottomDockMinPrimaryHeight, bottomDockSpecs)

  const toolboxRoom = toolboxHasRoom(bodyWidth === undefined ? undefined : bodyWidth - (portabilityOpen ? PORTABILITY_BOUNDS.minSize : 0))
  const toolboxShown = toolboxRoom && (showToolbox ?? toolboxFits(bodyWidth))
  const bodyRailSpecs = useMemo(() => ([
    { id: 'cfToolbox' as const, storageKey: 'ssis.cf.toolbox', bounds: CF_TOOLBOX_BOUNDS, open: subTab !== 'dataFlow' && toolboxShown },
    { id: 'portability' as const, storageKey: 'ssis.pkg.portability', bounds: PORTABILITY_BOUNDS, open: portabilityOpen }
  ]), [subTab, toolboxShown, portabilityOpen])
  const bodyRails = useFlexPanes(bodyWidth, 0, 280, bodyRailSpecs)

  const customDataFlowView = getSsisDataFlowView()

  if (loading) {
    return <div className="ssis-designer-state" role="status">
      <Icon name="loading" spin />
      <span>Loading {packageName}…</span>
    </div>
  }

  if (loadError || !model || !graphMeta) {
    return <div className="ssis-designer-state is-error" role="alert">
      <div className="ssis-designer-state-title">
        <Icon name="warning" />
        <span>{loadError || 'Package could not be loaded.'}</span>
      </div>
      {loadErrorCode && <span className="ssis-designer-state-meta">Error code: {loadErrorCode}</span>}
      <div className="ssis-designer-state-actions">
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setLoadRetrySeq(s => s + 1)}>
          <Icon name="refresh" />
          <span>Retry</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void commands.execute('help.copyDiagnostics', undefined, 'toolbar') }}>
          <Icon name="copy" />
          <span>Copy diagnostics</span>
        </button>
      </div>
    </div>
  }

  const fullGraphDto: SsisPackageGraphDto = {
    packageId,
    ...(projectId ? { projectId } : {}),
    packageName: graphMeta.packageName,
    relativePath: graphMeta.relativePath,
    dtsId: graphMeta.dtsId,
    refId: graphMeta.refId,
    protectionLevel: model.packageProperties?.protectionLevel ?? graphMeta.protectionLevel,
    packageProperties: model.packageProperties ?? graphMeta.packageProperties,
    executables: model.executables,
    precedenceConstraints: model.precedenceConstraints,
    eventHandlers: model.eventHandlers,
    layout: authoritativeLayoutRef.current ?? model.layout
  }

  const singleExecOverflowItems: readonly SelectionOverflowItem[] = selectedSingleExec
    ? buildSingleExecOverflowItems({
      isContainer: selectedSingleExec.isContainer,
      isControlFlow: subTab === 'controlFlow',
      projectTrusted,
      studioBusy,
      winFormsSupported,
      winFormsSessionActive: !!activePackageWinFormsSession || winFormsOpening,
      ...(winFormsDisabledReason ? { winFormsDisabledReason } : {}),
      onEditExtensionProperties: () => { void handleOpenRemoteExtensionEditor(selectedSingleExec) },
      onOpenWinForms: () => { void handleOpenWinFormsEditor(selectedSingleExec.id) },
      onSaveAsBlueprint: () => handleOpenSaveBlueprint(selectedSingleExec.id),
      onDelete: () => handleDeleteSelection(selectedSingleExec.id)
    })
    : []

  const multiExecOverflowItems: readonly SelectionOverflowItem[] = (selectedNodes.size > 1 && subTab === 'controlFlow') ? [{
    id: 'save-blueprint',
    label: 'Save as Blueprint…',
    icon: 'layers' as const,
    onSelect: () => handleOpenSaveBlueprint()
  }] : []

  const floatingSelectionHud = (selectedSingleExec || selectedSingleConstraint || selectedNodes.size > 1) ? <div
    className="ssis-selection-hud"
    role="region"
    data-overflow-toolbar=""
    aria-label="Selected item properties"
  >
    {selectedSingleExec && <>
      <span className="ssis-sel-icon" aria-hidden="true">
        <SsisComponentIcon
          iconDataUrl={resolveTaskIcon(selectedSingleExec)}
          fallback={toolboxItemForKind(selectedSingleExec.kind).icon}
          size={16}
        />
      </span>
      <strong className="ssis-sel-title" title={`${selectedSingleExec.objectName} (${toolboxItemForKind(selectedSingleExec.kind).label})`}>{selectedSingleExec.objectName}</strong>
      <span className="ssis-sel-kind" {...overflowText}>{toolboxItemForKind(selectedSingleExec.kind).label}</span>
      {selectedSingleExec.kind === 'ScriptTask' ? <>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => editScriptOf(selectedSingleExec.id)}>
          <Icon name="ssis-script" />
          <span>Edit Script…</span>
        </button>
        <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openExecutableEditor(selectedSingleExec.id, { forceModal: true })}>
          <Icon name="edit" />
          <span>Configure…</span>
        </button>
      </> : <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => openExecutableEditor(selectedSingleExec.id, { forceModal: true })}>
        <Icon name="edit" />
        <span>Edit…</span>
      </button>}
      {/* The bar folds from its end, so the actions used most come first. */}
      {selectedSingleExec.hasDataFlow && <button
        type="button"
        {...overflowItem}
        className="ui-button"
        data-control-variant="secondary"
        onClick={() => { setActiveDataFlowId(selectedSingleExec.id); setSubTab('dataFlow') }}
      >
        <Icon name="ssis-dataflow" />
        <span>Open Data Flow</span>
      </button>}
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openPropertiesForTarget(selectedSingleExec.id)}>
        <Icon name="list-flat" />
        <span>Properties</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => startRename(selectedSingleExec.id)}>
        <span>Rename</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleToggleDisable(selectedSingleExec.id)}>
        <Icon name={selectedSingleExec.disabled ? 'play' : 'circle-slash'} />
        <span>{selectedSingleExec.disabled ? 'Enable' : 'Disable'}</span>
      </button>
      {selectedSingleExec.kind === 'ScriptTask' && <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleOpenPromoteScriptTask(selectedSingleExec.id)}>
        <Icon name="folder-library" />
        <span>Promote…</span>
      </button>}
      {selectedSingleExec.isContainer && <button
        type="button"
        {...overflowItem}
        className="ui-button"
        data-control-variant="secondary"
        onClick={() => handleToggleContainerCollapse(selectedSingleExec.id)}
      >
        <Icon name="collapse-all" />
        <span>Toggle Collapse</span>
      </button>}
      <ToolbarOverflow selectionKey={`${subTab}:${selectedSingleExec.id}`} items={singleExecOverflowItems} />
    </>}

    {selectedNodes.size > 1 && <>
      <strong className="ssis-sel-title">{selectedNodes.size} items selected</strong>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openPropertiesForTarget()}>
        <Icon name="list-flat" />
        <span>Properties</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleToggleDisable()}>
        <Icon name="circle-slash" />
        <span>Toggle Disabled</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleDeleteSelection()}>
        <Icon name="trash" />
        <span>Delete All</span>
      </button>
      <ToolbarOverflow
        selectionKey={`${subTab}:multi:${[...selectedNodes].sort().join(',')}`}
        items={multiExecOverflowItems}
      />
    </>}

    {selectedSingleConstraint && <>
      <span className={`ssis-pill ${selectedSingleConstraint.evalOp === 'Expression' ? 'neutral' : selectedSingleConstraint.value === 'Failure' ? 'warn' : selectedSingleConstraint.value === 'Completion' ? 'info' : 'ok'}`}>
        {constraintOutcomeText(selectedSingleConstraint)}
      </span>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => openConstraintEditor(selectedSingleConstraint.id)}>
        <Icon name="edit" />
        <span>Edit…</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openPropertiesForTarget(undefined, selectedSingleConstraint.id)}>
        <Icon name="list-flat" />
        <span>Properties</span>
      </button>
      <button
        type="button"
        {...overflowItem}
        className="ui-button"
        data-control-variant="secondary"
        onClick={() => handleUpdateConstraint(selectedSingleConstraint.id, { disabled: !selectedSingleConstraint.disabled })}
      >
        <Icon name={selectedSingleConstraint.disabled ? 'play' : 'circle-slash'} />
        <span>{selectedSingleConstraint.disabled ? 'Enable' : 'Disable'}</span>
      </button>
      <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleDeleteSelection(undefined, selectedSingleConstraint.id)}>
        <Icon name="trash" />
        <span>Delete</span>
      </button>
      <ToolbarOverflow selectionKey={`${subTab}:${selectedSingleConstraint.id}`} />
    </>}
  </div> : null

  void revisionTick

  const effectiveExecStatus = isStartingNewRun ? 'starting' : execStatus
  /** The run that the bar, the canvases and the docks show: none while a new one is starting. */
  const shownExec = isStartingNewRun ? undefined : execState
  const outputExec = buildFailure ? undefined : shownExec
  const runClock = shownExec && runBarClock(shownExec)
  const anyLogicalDirty = isLogicalDirty || dataFlowDirty || hasDirtyOpenEditor

  return <div
    ref={designerRootRef}
    className="ssis-package-designer"
    data-ssis-package-id={packageId}
    data-ssis-designer="canvas"
    onFocusCapture={() => { if (subTab !== 'dataFlow') activateSsisCanvasController(packageId) }}
    onPointerDownCapture={() => { if (subTab !== 'dataFlow') activateSsisCanvasController(packageId) }}
  >
    <div ref={headersWrapRef} className="ssis-designer-headers">
    {/* 36px Calm Pro Package Sub-Tab & Action Toolbar */}
    <div className="ssis-designer-bar" role="toolbar" aria-label={`${graphMeta.packageName} designer toolbar`}>
      <div className="ssis-sub-tabs" role="tablist" aria-label="Package design surfaces" onKeyDown={handleSubTabKeyDown}>
        <button
          ref={el => { subTabRefs.current.controlFlow = el }}
          type="button"
          role="tab"
          aria-selected={subTab === 'controlFlow'}
          tabIndex={subTab === 'controlFlow' ? 0 : -1}
          title="Control Flow"
          className={`ssis-sub-tab${subTab === 'controlFlow' ? ' is-active' : ''}`}
          onClick={() => selectSubTab('controlFlow')}
        >
          <Icon name="ssis-controlflow" />
          <TabLabel text="Control Flow" />
        </button>
        <button
          ref={el => { subTabRefs.current.dataFlow = el }}
          type="button"
          role="tab"
          aria-selected={subTab === 'dataFlow'}
          tabIndex={subTab === 'dataFlow' ? 0 : -1}
          title="Data Flow"
          className={`ssis-sub-tab${subTab === 'dataFlow' ? ' is-active' : ''}`}
          onClick={() => selectSubTab('dataFlow')}
        >
          <Icon name="ssis-dataflow" />
          <TabLabel text="Data Flow" />
          {dataFlowTasks.length > 0 && <span className="ssis-sub-tab-count">{dataFlowTasks.length}</span>}
        </button>
        <button
          ref={el => { subTabRefs.current.eventHandlers = el }}
          type="button"
          role="tab"
          aria-selected={subTab === 'eventHandlers'}
          tabIndex={subTab === 'eventHandlers' ? 0 : -1}
          title="Event Handlers"
          className={`ssis-sub-tab${subTab === 'eventHandlers' ? ' is-active' : ''}`}
          onClick={() => selectSubTab('eventHandlers')}
        >
          <Icon name="zap" />
          <TabLabel text="Event Handlers" />
          {totalEventHandlerCount > 0 && <span className="ssis-sub-tab-count">{totalEventHandlerCount}</span>}
        </button>
      </div>

      {subTab !== 'dataFlow' && <>
        <span className="ssis-bar-sep" aria-hidden="true" />
        <button type="button" {...overflowItem} className="ui-button icon-button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!canUndo} onClick={handleUndo}>
          <Icon name="discard" />
        </button>
        <button type="button" {...overflowItem} className="ui-button icon-button" title="Redo (Ctrl+Y)" aria-label="Redo" disabled={!canRedo} onClick={handleRedo}>
          <Icon name="redo" />
        </button>
        <button
          type="button"
          {...overflowItem}
          className="ui-button icon-button"
          title="Delete Selected (Del)"
          aria-label="Delete Selected"
          disabled={selectedNodes.size === 0 && selectedConstraints.size === 0}
          onClick={() => handleDeleteSelection()}
        >
          <Icon name="trash" />
        </button>
        <span className="ssis-bar-sep" aria-hidden="true" />
        <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" title="Auto-Layout (writes only to .varia.json)" onClick={handleAutoLayout}>
          <Icon name="layout" />
          <span>Auto-Layout</span>
        </button>
        {/* Never folds: in a narrow designer the Toolbox starts closed, and this is how it opens. */}
        <button
          type="button"
          {...toolboxToggleProps('SSIS Toolbox', toolboxShown, toolboxRoom)}
          onClick={() => setShowToolbox(!toolboxShown)}
        >
          <Icon name="tools" />
        </button>
        <button
          type="button"
          {...overflowItem}
          {...minimapToggleProps(showMinimap, minimapHasRoom)}
          aria-label="Toggle Minimap"
          onClick={() => setShowMinimap(v => !v)}
        >
          <Icon name="window" />
        </button>
      </>}
      {subTab === 'dataFlow' && <div ref={setDfToolbarHost} className="ssis-df-toolbar-slot" />}

      <div className="ssis-bar-spacer" />

      <button
        type="button"
        {...overflowItem}
        className={`ui-button icon-button${propertiesOpen ? ' is-active' : ''}`}
        aria-pressed={propertiesOpen}
        aria-label="Toggle Properties"
        title="Toggle Properties pane (F4)"
        onClick={() => {
          if (propertiesOpen) ssisDocuments?.properties.requestClose()
          else openPropertiesForTarget()
        }}
      >
        <Icon name="list-flat" />
      </button>

      <button
        type="button"
        {...overflowItem}
        className={`ui-button${dataViewerOpen ? ' is-pressed' : ''}`}
        data-control-variant="secondary"
        aria-pressed={dataViewerOpen}
        title="Toggle Live Data Viewers panel (GridView)"
        onClick={() => {
          if (dataViewerOpen) handleCloseDataViewers()
          else setDataViewerOpen(true)
        }}
      >
        <Icon name="eye" />
        <span>Data Viewers</span>
        {totalViewerCount > 0 && <span className="ssis-sub-tab-count">{totalViewerCount}</span>}
      </button>

      <DesignerSaveState
        dirty={anyLogicalDirty}
        dirtyLabel="Unsaved .dtsx"
        dirtyTitle={hasDirtyOpenEditor && !isLogicalDirty && !dataFlowDirty ? 'Unsaved changes in an open editor' : dataFlowDirty && !isLogicalDirty ? 'Unsaved logical Data Flow changes to .dtsx XML' : 'Unsaved logical changes to .dtsx XML'}
        cleanLabel=".dtsx clean"
        cleanTitle="Clean Git: layout lives in .varia.json without dirtying .dtsx"
        layoutSaving={layoutSaving}
        linking={linking}
      />

      <button
        type="button"
        className={`ui-button${anyLogicalDirty ? ' primary' : ''}`}
        data-control-variant={anyLogicalDirty ? undefined : 'secondary'}
        disabled={saving || !anyLogicalDirty}
        title="Save logical changes to .dtsx, including all changed Data Flows"
        onClick={() => { void saveOpenEditorsAndPackage() }}
      >
        <Icon name="save" />
        <ReservedLabel text={saving ? 'Saving…' : 'Save'} options={['Saving…', 'Save']} />
      </button>
      <ToolbarOverflow />
    </div>

    {/* PR 5B + PR 7G Calm Pro Local Execution Bar (Run Package, Run Selected, Validate Package, Pause at Start, Stop, Problems, Output dock) */}
    <RunBar
      active={active}
      status={effectiveExecStatus}
      startedAtMs={isStartingNewRun ? startingRun?.requestedAtMs : runClock?.startedAtMs}
      elapsedMs={runClock?.elapsedMs}
      engineMs={runClock?.engineMs}
      selectedCount={subTab === 'controlFlow' ? selectedNodes.size : 0}
      selectedLabel={subTab === 'controlFlow' && selectedSingleExec ? selectedSingleExec.objectName : undefined}
      pauseAtStart={pauseAtStart}
      outputOpen={outputOpen}
      activeDockTab={activeDockTab}
      errorCount={shownExec?.errorCount ?? 0}
      warningCount={shownExec?.warningCount ?? 0}
      problemErrorCount={problemSummary.errors}
      problemWarningCount={problemSummary.warnings}
      problemInfoCount={problemSummary.infos}
      validating={diagState?.validating ?? false}
      validateDisabledReason={validateDisabledReason}
      disabledReason={runDisabledReason}
      hasPerfMetrics={!!perfSnapshot}
      heatMapEnabled={heatMapEnabled}
      perfImported={perfSnapshot?.source === 'ssisdb'}
      perfSourceLabel={perfSourceLabel}
      onToggleHeatMap={handleToggleHeatMap}
      onOpenImportSsisDb={() => setPerfImportOpen(true)}
      onToggleTimeline={handleToggleTimelineDock}
      onRestartWindowsHost={ownerSolution.hostState.status === 'failed' ? () => {
        void ssisStudio.restartFailedHost().then(() => {
          if (mountedRef.current) setExecNotice('The Windows SSIS host is ready to start. Run the package when you are ready.')
        }).catch(error => {
          if (mountedRef.current) setSaveError(error instanceof Error ? error.message : 'Could not restart the Windows SSIS host.')
        })
      } : undefined}
      onRunPackage={() => { void handleStartExecution('package') }}
      onRunSelected={() => { void handleStartExecution('selected') }}
      onValidatePackage={() => { void handleValidatePackage() }}
      onTogglePauseAtStart={() => setPauseAtStart(v => !v)}
      onStop={() => { void handleStopExecution() }}
      onToggleOutput={handleToggleOutputDock}
      onToggleProblems={handleToggleProblemsDock}
      executionTargets={executionTargets}
      portabilityReport={portabilityEntry?.report ?? null}
      portabilityLoading={portabilityEntry?.loading ?? false}
      portabilityOpen={portabilityOpen}
      onSelectTarget={handleSelectExecutionTarget}
      onRefreshTargets={handleRefreshExecutionTargets}
      onManageRemoteHosts={() => ssisStudio.openRemoteHostsModal()}
      onTogglePortability={() => setPortabilityOpen(v => !v)}
      debuggerBanner={execState?.status === 'paused' && execState.ssisHostPid !== undefined ? <AttachDebuggerBanner
        runId={execState.runId}
        ssisHostPid={execState.ssisHostPid}
        scriptProxyPid={execState.scriptProxyPid}
        targetBand={execState.targetBand}
        targetKind={execState.targetKind}
        message={execState.pauseMessage}
        busy={execActionBusy}
        visible={active}
        onResume={runId => { void handleResumeExecution(runId) }}
        onStop={runId => { void handleStopExecution(runId) }}
      /> : undefined}
    />

    </div>
    {/* Main Body: Toolbox + Active Sub-Tab Surface (floating selection HUD renders inside canvas shell with 0px layout shift) */}
    <div ref={designerBodyRef} className="ssis-designer-body">
      {subTab !== 'dataFlow' && toolboxShown && <>
        <Toolbox
          width={bodyRails.cfToolbox.size}
          disabled={subTab === 'eventHandlers' && !activeScope?.handlerExists}
          onInsert={handleInsertFromToolbox}
          onInsertExtension={handleInsertExtensionFromToolbox}
          onInsertSharedScript={subTab === 'controlFlow' ? handleInsertSharedScriptFromToolbox : undefined}
          onInsertBlueprint={subTab === 'controlFlow' ? handleInsertBlueprintFromToolbox : undefined}
          sharedScripts={sharedScripts}
          blueprints={blueprints}
          onRefreshLibrary={handleRefreshLibrary}
          extensions={extensions}
          extensionsLoading={extensionsLoading}
          extensionsError={extensionsError}
          onScanExtensions={handleScanExtensions}
        />
        <SplitSash
          side="left"
          label="Resize SSIS Toolbox"
          value={bodyRails.cfToolbox.size}
          bounds={CF_TOOLBOX_BOUNDS}
          effectiveMin={bodyRails.cfToolbox.effectiveMin}
          effectiveMax={bodyRails.cfToolbox.effectiveMax}
          onDragPreview={bodyRails.cfToolbox.onDragPreview}
          onCommit={bodyRails.cfToolbox.onSizeChange}
          onReset={bodyRails.cfToolbox.onSizeReset}
        />
      </>}

      <div className="ssis-designer-stage">
        {subTab === 'controlFlow' && perfSnapshot?.source === 'ssisdb' && perfSnapshot.executionId !== undefined && heatMapEnabled && (
          <SsisDbOverlayChip
            executionId={perfSnapshot.executionId}
            statusLabel={perfSnapshot.statusLabel}
            onOpenTimeline={() => { setActiveDockTab('timeline'); setOutputOpen(true) }}
            onDismiss={() => ssisStudio.setPerfSnapshot(packageId, null)}
          />
        )}
        {/* M-02: Keep ControlFlowCanvasView mounted across sub-tab switches so WebGL is never torn down & recreated */}
        <div
          className="ssis-cf-slot-host"
          style={subTab === 'controlFlow' ? { display: 'flex', flex: 1, minHeight: 0, minWidth: 0, width: '100%', height: '100%' } : { display: 'none' }}
          hidden={subTab !== 'controlFlow'}
        >
          <ControlFlowCanvasView
            packageId={packageId}
            scopeKey={graphMeta.refId || 'Package'}
            executables={model.executables}
            precedenceConstraints={model.precedenceConstraints}
            layout={model.layout.controlFlow}
            fileReads={fileReads}
            selectedNodes={selectedNodes}
            selectedConstraints={selectedConstraints}
            nodeExecutionStatuses={shownExec?.nodeStatuses}
            runActive={runActive}
            heatMapMetrics={activeHeatMapMetrics}
            portabilityTiers={portabilityEntry?.report?.nodeTiers}
            interactionMode={interactionMode}
            showMinimap={showMinimap}
            onMinimapFits={setMinimapHasRoom}
            active={active && subTab === 'controlFlow'}
            onInteractionModeChange={setInteractionMode}
            onSelectNodes={ids => { setSelectedNodes(ids); if (ids.size > 0) setSelectedConstraints(new Set()) }}
            onSelectConstraint={id => { setSelectedConstraints(id ? new Set([id]) : new Set()); if (id) setSelectedNodes(new Set()) }}
            onToggleContainerCollapse={handleToggleContainerCollapse}
            onCommitDrag={handleCommitDrag}
            onConnect={handleConnect}
            onDropToolboxItem={handleDropToolboxItem}
            onDropExtensionTask={handleDropExtensionTask}
            onDropSharedScript={subTab === 'controlFlow' ? handleDropSharedScript : undefined}
            onDropBlueprint={subTab === 'controlFlow' ? handleDropBlueprint : undefined}
            resolveTaskIcon={resolveTaskIcon}
            onDoubleClickNode={nodeId => openExecutableEditor(nodeId)}
            onDoubleClickConstraint={constraintId => {
              setSelectedNodes(new Set())
              setSelectedConstraints(new Set([constraintId]))
              openConstraintEditor(constraintId)
            }}
            onViewportChanged={handleControlFlowViewportChanged}
            initialCamera={durableSession?.cameras.get(graphMeta.refId || 'Package')}
            onCameraLiveChanged={handleCameraLiveChanged}
            canvasHandleRef={cfCanvasHandleRef}
            renamingNodeId={subTab === 'controlFlow' ? renamingNodeId : null}
            onCommitRename={commitRename}
            onCancelRename={cancelRename}
            topHud={subTab === 'controlFlow' ? floatingSelectionHud : null}
            emptyMessage="Drag tasks or containers from the SSIS Toolbox onto the canvas, or double-click any item to insert."
          />
        </div>

        {(subTab === 'eventHandlers' || eventHandlersEverOpened) && <div
          className="ssis-eh-slot-host"
          style={subTab === 'eventHandlers' ? { display: 'flex', flex: 1, minHeight: 0, minWidth: 0, width: '100%', height: '100%' } : { display: 'none' }}
          hidden={subTab !== 'eventHandlers'}
        >
          <EventHandlersView
            packageId={packageId}
            packageName={graphMeta.packageName}
            packageRefId={graphMeta.refId || 'Package'}
            packageEventHandlers={model.eventHandlers}
            executables={model.executables}
            selectedTargetId={ehTargetId}
            selectedEventName={ehEventName}
            eventHandlerLayouts={model.layout.eventHandlers}
            fileReads={fileReads}
            selectedNodes={selectedNodes}
            selectedConstraints={selectedConstraints}
            interactionMode={interactionMode}
            showMinimap={showMinimap}
            onMinimapFits={setMinimapHasRoom}
            active={active && subTab === 'eventHandlers'}
            onSelectTargetId={id => { setEhTargetId(id); setSelectedNodes(new Set()); setSelectedConstraints(new Set()) }}
            onSelectEventName={name => { setEhEventName(name); setSelectedNodes(new Set()); setSelectedConstraints(new Set()) }}
            onCreateHandler={handleCreateEventHandler}
            onDeleteHandler={handleDeleteEventHandler}
            onInteractionModeChange={setInteractionMode}
            onSelectNodes={ids => { setSelectedNodes(ids); if (ids.size > 0) setSelectedConstraints(new Set()) }}
            onSelectConstraint={id => { setSelectedConstraints(id ? new Set([id]) : new Set()); if (id) setSelectedNodes(new Set()) }}
            onToggleContainerCollapse={handleToggleContainerCollapse}
            onCommitDrag={handleCommitDrag}
            onConnect={handleConnect}
            onDropToolboxItem={handleDropToolboxItem}
            onDropExtensionTask={handleDropExtensionTask}
            resolveTaskIcon={resolveTaskIcon}
            onDoubleClickNode={nodeId => openExecutableEditor(nodeId)}
            onDoubleClickConstraint={constraintId => {
              setSelectedNodes(new Set())
              setSelectedConstraints(new Set([constraintId]))
              openConstraintEditor(constraintId)
            }}
            onViewportChanged={handleEventHandlerViewportChanged}
            getInitialCamera={scopeKey => durableSession?.cameras.get(scopeKey)}
            onCameraLiveChanged={handleCameraLiveChanged}
            canvasHandleRef={ehCanvasHandleRef}
            renamingNodeId={subTab === 'eventHandlers' ? renamingNodeId : null}
            onCommitRename={commitRename}
            onCancelRename={cancelRename}
            topHud={subTab === 'eventHandlers' ? floatingSelectionHud : null}
          />
        </div>}

        {/* P0-02: Keep DataFlowView mounted once opened so unsaved Data Flow work & Undo history survive sub-tab switches */}
        {(subTab === 'dataFlow' || dataFlowEverOpened) && <div
          className="ssis-df-slot-host"
          style={subTab === 'dataFlow' ? { display: 'flex', flex: 1, minHeight: 0, minWidth: 0, width: '100%', height: '100%' } : { display: 'none' }}
          hidden={subTab !== 'dataFlow'}
        >
          {customDataFlowView ? customDataFlowView({
            packageGraph: fullGraphDto,
            dataFlowTasks,
            activeTaskId: activeDataFlowId,
            followedTaskId: followedDataFlowRef.current,
            onSelectTask: setActiveDataFlowId,
            active: active && subTab === 'dataFlow',
            currentDocument,
            packageDirty: isLogicalDirty,
            onEnsurePackageSaved: saveLogicalPackage,
            getAuthoritativeSidecar,
            onSidecarLayoutUpdated: handleDataFlowSidecarLayoutUpdated,
            heatMapMetrics: activeHeatMapMetrics,
            portabilityTiers: portabilityEntry?.report?.nodeTiers,
            runActive,
            startingNewRun: isStartingNewRun,
            focusComponentId: dfFocusTarget?.componentId ?? null,
            focusComponentSeq: dfFocusTarget?.seq ?? 0,
            focusOpenEditor: dfFocusTarget?.openEditor ?? false,
            onDirtyStateChange: setDataFlowDirty,
            onDataFlowSaved: handleDataFlowSaved,
            flushDirtySessionsRef: flushDataFlowDirtyRef,
            externalReloadSeq: winFormsReloadSeq,
            onWinFormsPackageChanged: handleDataFlowWinFormsPackageChanged,
            onRunPackage: () => { void handleStartExecution('package') },
            onStopExecution: () => { void handleStopExecution() },
            ...(durableStore ? { sessionStore: durableStore } : {}),
            toolbarHost: subTab === 'dataFlow' ? dfToolbarHost : null,
            overlayChip: subTab === 'dataFlow' && perfSnapshot?.source === 'ssisdb' && perfSnapshot.executionId !== undefined && heatMapEnabled
              ? <SsisDbOverlayChip
                  executionId={perfSnapshot.executionId}
                  statusLabel={perfSnapshot.statusLabel}
                  onOpenTimeline={() => { setActiveDockTab('timeline'); setOutputOpen(true) }}
                  onDismiss={() => ssisStudio.setPerfSnapshot(packageId, null)}
                />
              : null
          }) : <div className="ssis-eh-empty">
            <div className="ssis-eh-empty-card">
              <div className="ssis-eh-empty-icon" aria-hidden="true">
                <Icon name="ssis-dataflow" />
              </div>
              <h3>Data Flow designer extension slot</h3>
              {dataFlowTasks.length > 0 ? <>
                <label className="ssis-eh-field">
                  <span>Data Flow Task</span>
                  <select
                    aria-label="Data Flow Task"
                    title={dataFlowTaskText(dataFlowTasks.find(task => task.id === activeDataFlowId) ?? dataFlowTasks[0]!)}
                    value={activeDataFlowId ?? dataFlowTasks[0]!.id}
                    onChange={event => setActiveDataFlowId(event.target.value)}
                  >
                    {dataFlowTasks.map(task => <option key={task.id} value={task.id}>
                      {dataFlowTaskText(task)}
                    </option>)}
                  </select>
                </label>
                <p>
                  The PixiJS Data Flow canvas and interactive Column Lineage engine connect to this extension slot in PR 3B.
                </p>
              </> : <p>
                This package has no Data Flow Tasks yet. Add a <strong>Data Flow Task</strong> from the SSIS Toolbox on the Control Flow tab.
              </p>}
            </div>
          </div>}
        </div>}
      </div>

      {portabilityOpen && <SplitSash
        side="right"
        label="Resize Portability Report"
        value={bodyRails.portability.size}
        bounds={PORTABILITY_BOUNDS}
        effectiveMin={bodyRails.portability.effectiveMin}
        effectiveMax={bodyRails.portability.effectiveMax}
        onDragPreview={bodyRails.portability.onDragPreview}
        onCommit={bodyRails.portability.onSizeChange}
        onReset={bodyRails.portability.onSizeReset}
      />}

      <PortabilityDrawer
        open={portabilityOpen}
        width={bodyRails.portability.size}
        report={portabilityEntry?.report ?? null}
        loading={portabilityEntry?.loading ?? false}
        error={portabilityEntry?.error}
        projectId={effectivePortabilityProjectId}
        packageId={packageId}
        workspaceTrusted={projectTrusted}
        targets={executionTargets}
        onReanalyze={() => schedulePortabilityAnalyze(undefined, 0)}
        onSelectTarget={handleSelectExecutionTarget}
        onJumpToNode={handleJumpToPortabilityFinding}
        onPreviewTierBMigration={handlePreviewTierBMigration}
        onApplyTierBMigration={handleApplyTierBMigration}
        onOpenPlugins={() => ssisStudio.openPluginsModal()}
        onClose={() => setPortabilityOpen(false)}
      />

      {bindingDrawer && <CanvasBindingDrawer
        title={bindingDrawer.scriptName}
        containerWidth={bodyWidth}
        getContainerWidth={() => designerBodyRef.current?.clientWidth || bodyWidth}
        onClose={() => setBindingDrawer(null)}
      >
        <ScriptBindingInspector
          scriptName={bindingDrawer.scriptName}
          sourcePath={bindingDrawer.sourcePath}
          kind="scriptTask"
          isLinked={bindingDrawer.isLinked}
          trusted={projectTrusted}
          usageSummary={sharedScripts.find(s => s.sourcePath === bindingDrawer.sourcePath)?.usageSummary}
          usages={sharedScripts.find(s => s.sourcePath === bindingDrawer.sourcePath)?.usages}
          contractScan={bindingDrawer.scan}
          loading={bindingDrawer.loading}
          saving={bindingDrawer.saving}
          detaching={bindingDrawer.detaching}
          canEditBindings={!!projectId}
          canDetach={!!projectId && bindingDrawer.isLinked}
          onSaveBindings={async next => {
            if (!projectId || refuseEdit()) return false
            setBindingDrawer(prev => (prev ? { ...prev, saving: true } : null))
            try {
              await ssisStudio.updateScriptBindings({
                projectId,
                packageId,
                targetId: bindingDrawer.targetId,
                sourcePath: bindingDrawer.sourcePath,
                isLinked: bindingDrawer.isLinked,
                variableBindings: next.variableBindings,
                inputColumnBindings: next.inputColumnBindings,
                outputColumnBindings: next.outputColumnBindings
              })
              const refreshed = await ssisStudio.scanScriptContract({
                projectId,
                packageId,
                sourcePath: bindingDrawer.sourcePath,
                targetId: bindingDrawer.targetId
              })
              if (mountedRef.current) {
                setBindingDrawer(prev => (prev ? { ...prev, scan: refreshed, saving: false } : null))
              }
              return true
            } catch (err) {
              if (mountedRef.current) {
                setSaveError(err instanceof Error ? err.message : 'Could not update script bindings.')
                setBindingDrawer(prev => (prev ? { ...prev, saving: false } : null))
              }
              return false
            }
          }}
          onDetach={() => { void handleDetachScriptNode(bindingDrawer.targetId) }}
        />
      </CanvasBindingDrawer>}
    </div>

    <DataViewerPanel
      open={dataViewerOpen}
      packageId={packageId}
      dockLayout={bottomDocks.dataViewer}
      packageName={graphMeta.packageName || packageName}
      runId={execState?.runId}
      executionActive={effectiveExecStatus === 'starting' || effectiveExecStatus === 'paused' || effectiveExecStatus === 'running'}
      runStatus={effectiveExecStatus}
      viewersClosed={ssisStudio.dataViewersClosed?.(packageId)}
      attachedSpecs={attachedViewers}
      liveViewers={liveViewers}
      onControl={async (runId, viewerId, action) => {
        await ssisStudio.controlDataViewer({ runId, viewerId, action })
      }}
      onExport={async opts => ssisStudio.exportDataViewer(opts)}
      onDetachAttachedSpec={pathId => ssisStudio.detachAttachedDataViewer(packageId, pathId)}
      onClose={handleCloseDataViewers}
    />

    <ExecutionOutputDock
      open={outputOpen}
      dockLayout={bottomDocks.outputDock}
      activeTab={activeDockTab}
      onSelectTab={setActiveDockTab}
      status={buildFailure ? 'failed' : effectiveExecStatus}
      packageName={graphMeta.packageName || packageName}
      ssisHostPid={outputExec?.ssisHostPid}
      scriptProxyPid={outputExec?.scriptProxyPid}
      entries={buildEntries ?? outputExec?.logs ?? []}
      nodeStatuses={outputExec?.nodeStatuses}
      knownNodes={knownOutputNodes}
      errorCount={buildEntries?.filter(entry => entry.level === 'error').length ?? outputExec?.errorCount ?? 0}
      warningCount={buildEntries?.filter(entry => entry.level === 'warning').length ?? outputExec?.warningCount ?? 0}
      droppedCount={outputExec?.droppedCount ?? 0}
      trimmedCount={outputExec?.trimmedCount}
      summary={outputExec?.summary}
      linterDiagnostics={linterDiagnostics}
      validationDiagnostics={validationDiagnostics}
      linting={diagState?.linting ?? false}
      validating={diagState?.validating ?? false}
      lintError={diagState?.lintError}
      validationSummary={diagState?.validationSummary}
      validationStatus={diagState?.validationStatus ?? 'idle'}
      validationMode={diagState?.validationMode}
      validationElapsedMs={diagState?.validationElapsedMs}
      validationStale={diagState?.validationStale}
      lintConfigLoaded={diagState?.lintConfigLoaded ?? false}
      diagnosticsTruncated={(diagState?.lintTruncated ?? false) || (diagState?.validationTruncated ?? false)}
      validateDisabledReason={validateDisabledReason}
      perfSnapshot={shownPerf}
      selectedNodeId={selectedNodes.size === 1 ? [...selectedNodes][0] : null}
      heatMapEnabled={heatMapEnabled}
      onToggleHeatMap={handleToggleHeatMap}
      onOpenImportSsisDb={() => setPerfImportOpen(true)}
      onClearPerf={() => ssisStudio.setPerfSnapshot(packageId, null)}
      onSelectPerfNode={handleSelectPerfNode}
      onJumpToOutputNode={handleSelectPerfNode}
      onRefreshLint={handleRefreshLint}
      onValidatePackage={() => { void handleValidatePackage() }}
      onClearValidation={() => ssisStudio.clearValidationDiagnostics(packageId)}
      canJumpToDiagnostic={canJumpToDiagnostic}
      onJumpToDiagnostic={handleJumpToDiagnostic}
      onClear={() => ssisStudio.clearExecutionOutput(packageId)}
      onClose={() => setOutputOpen(false)}
    />

    <ConnectionManagersTray
      projectName={ownerProject?.name}
      dockLayout={bottomDocks.connTray}
      connections={availableConnections}
      extensions={extensions}
      testResults={testResults}
      testingIds={testingConnSet}
      trusted={projectTrusted}
      loading={connectionsPending}
      collapsed={connTrayCollapsed}
      onToggleCollapse={() => setConnTrayCollapsed(prev => !prev)}
      onOpenStudioTab={() => {
        if (ssisDocuments && connProjectId) {
          ssisDocuments.openConnections(connProjectId, ownerProject?.name ?? packageName, solutionId)
          void ssisStudio.refreshConnections(connProjectId)
        } else {
          ssisStudio.openConnectionsTab()
        }
      }}
      onNewConnection={() => {
        if (connProjectId) {
          ssisStudio.openConnectionEditor({
            mode: 'create',
            projectId: connProjectId,
            initialPackageId: packageId,
            initialScope: workspaceKind === 'standalone' ? 'package' : 'project'
          })
        }
      }}
      onSelectConnection={conn => ssisDocuments?.properties.select({
        kind: 'connection',
        projectId: conn.projectId,
        connectionId: conn.id,
        connectionName: conn.name,
        ...(conn.packageId ? { packageId: conn.packageId } : {})
      })}
      onInspectConnection={conn => ssisDocuments?.properties.open({
        kind: 'connection',
        projectId: conn.projectId,
        connectionId: conn.id,
        connectionName: conn.name,
        ...(conn.packageId ? { packageId: conn.packageId } : {})
      })}
      onEditConnection={conn => ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })}
      onTestConnection={conn => {
        void ssisStudio.testConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        }).catch(() => {})
      }}
      onTestAll={() => { void ssisStudio.testAllConnections(connProjectId || undefined) }}
      onOpenExpression={(conn, prop, expr) => { void ssisStudio.editConnectionExpression(conn, prop, expr) }}
      onOpenInSqlWorkbench={conn => {
        void ssisStudio.openInSqlWorkbench({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        })
      }}
    />

    {perfImportOpen && <ModalPortal><SsisPerfImportModal
      open={perfImportOpen}
      packageId={packageId}
      packageName={graphMeta.packageName || packageName}
      defaultProjectName={currentProjectName}
      connections={sqlServerConnections}
      onListCatalog={handleListPerfCatalog}
      onListRuns={handleListPerfRuns}
      onLoadRun={handleLoadPerfRun}
      onImported={handlePerfImported}
      onClose={handleClosePerfImport}
    /></ModalPortal>}

    {editorTarget && <SsisEditorModal
      target={editorTarget}
      projectId={projectId}
      packageId={packageId}
      connections={availableConnections}
      trusted={projectTrusted}
      availableVariables={availableScriptVariables}
      sharedScripts={sharedScripts}
      onClose={() => setEditorTarget(null)}
      onEditScript={editorTarget.kind === 'executable' && editorTarget.executable.kind === 'ScriptTask'
        ? async opts => {
            await handleEditScriptTask(editedTaskRef.current?.id ?? editorTarget.executable.id, opts, { throwOnError: true })
          }
        : undefined}
      onLinkSharedTaskScript={editorTarget.kind === 'executable' && editorTarget.executable.kind === 'ScriptTask'
        ? handleLinkSharedScriptTask
        : undefined}
      onPromoteScript={editorTarget.kind === 'executable' && editorTarget.executable.kind === 'ScriptTask'
        ? () => promoteScript(editedTask(editorTarget.executable))
        : undefined}
      onExtractProtectedScript={editorTarget.kind === 'executable' && editorTarget.executable.kind === 'ScriptTask'
        ? () => handleExtractProtectedScriptTask(editedTask(editorTarget.executable))
        : undefined}
      onOpenInSqlWorkbench={async (conn, initialSql?: string) => {
        const plan = await ssisStudio.openInSqlWorkbench({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id,
          ...(initialSql !== undefined ? { initialSql } : {})
        })
        if (mountedRef.current && plan && ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, packageId, controlFlowEditorKinds).length === 0) {
          setEditorTarget(null)
        }
      }}
      onOpenWinForms={editorTarget.kind === 'executable' && !editorTarget.executable.isContainer
        ? hooks => handleOpenWinFormsEditor(editedTask(editorTarget.executable).id, hooks)
        : undefined}
      winFormsDisabledReason={winFormsDisabledReason}
      winFormsOpening={winFormsOpening}
    />}

    {promoteScriptExec && <ModalPortal><PromoteSharedScriptModal
      scriptName={promoteScriptExec.objectName}
      kind="scriptTask"
      packageName={graphMeta.packageName}
      solutionName={workspaceSolutionName || undefined}
      defaultSharedName={promoteScriptExec.objectName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'SharedScript'}
      existingSharedNames={sharedScripts.map(s => s.name)}
      onPromote={payload => withoutLink(async () => {
        const saved = await savePackageForLink()
        if (!saved) {
          return { ok: false, error: 'Could not save package changes before promoting to a shared script.' }
        }
        const targetId = promoteScriptExec.dtsId || promoteScriptExec.refId || promoteScriptExec.id
        const cleanGitMode = !(historyRef.current?.current.layout.seededFromDesignTime ?? false)
        try {
          await ssisStudio.ensureScriptExternalized({
            ...(projectId ? { projectId } : {}),
            packageId,
            targetId,
            cleanGitMode
          })
          const res = await ssisStudio.promoteScriptToShared({
            ...(projectId ? { projectId } : {}),
            packageId,
            targetId,
            sharedName: payload.sharedName,
            removeLocalFolder: payload.removeLocalFolder,
            cleanGitMode
          })
          if (mountedRef.current) {
            await reloadPackageGraph().catch(() => {})
            setPromoteScriptExec(null)
            setWinFormsNotice(`Promoted "${promoteScriptExec.objectName}" to shared script ${res.newSourcePath}.`)
          }
          return { ok: true }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Could not promote script to shared library.'
          return {
            ok: false,
            error: message,
            ...(/already exists/i.test(message) ? { code: 'ALREADY_EXISTS' } : {})
          }
        }
      })}
      onClose={() => setPromoteScriptExec(null)}
    /></ModalPortal>}
    {subTab === 'controlFlow' && saveBlueprintOpen && model && <ModalPortal><SaveBlueprintModal
      kind="controlFlow"
      selectedLabels={saveBlueprintIds.map(id => findExecutableById(model.executables, id)?.objectName ?? id)}
      defaultName={saveBlueprintIds.length === 1 ? (findExecutableById(model.executables, saveBlueprintIds[0]!)?.objectName ?? '') : ''}
      onSave={async ({ name, version, description }) => {
        await ssisStudio.saveBlueprint({
          packageId,
          kind: 'controlFlow',
          name,
          version,
          description,
          selectedIds: saveBlueprintIds,
          executables: model.executables,
          precedenceConstraints: model.precedenceConstraints,
          eventHandlers: model.eventHandlers
        })
        if (mountedRef.current) {
          setWinFormsNotice(`Saved Control Flow blueprint "${name}" (v${version}) to blueprints/${name}/.`)
        }
      }}
      onClose={() => setSaveBlueprintOpen(false)}
    /></ModalPortal>}

    {subTab === 'controlFlow' && instantiateRequest && model && <ModalPortal><BlueprintInstantiateModal
      blueprint={instantiateRequest.blueprint}
      availableBlueprints={blueprints.filter(bp => bp.kind === 'controlFlow')}
      onSelectBlueprint={name => {
        const next = blueprints.find(bp => bp.name === name && bp.kind === 'controlFlow')
        if (next) setInstantiateRequest(prev => (prev ? { ...prev, blueprint: next } : null))
      }}
      connections={availableConnections}
      onInstantiate={bindings => withoutLink(async () => {
        const targetSubTab = subTab
        const targetScopeKey = activeScopeKeyRef.current
        const targetHistory = historyRef.current
        const targetGen = scopeMutationGenRef.current
        const dropPos = instantiateRequest.position
        const targetContainer = instantiateRequest.targetContainerId
        const result = await ssisStudio.instantiateBlueprint({
          packageId,
          blueprintName: bindings.blueprintName,
          dropX: dropPos.x,
          dropY: dropPos.y,
          ...(targetContainer ? { targetContainerId: targetContainer } : {}),
          ...(bindings.namePrefix ? { namePrefix: bindings.namePrefix } : {}),
          connectionBindings: bindings.connectionBindings,
          parameterBindings: bindings.parameterBindings,
          variableBindings: bindings.variableBindings,
          executables: targetHistory?.current.executables ?? model.executables,
          precedenceConstraints: targetHistory?.current.precedenceConstraints ?? model.precedenceConstraints,
          eventHandlers: targetHistory?.current.eventHandlers ?? model.eventHandlers
        })
        // H-13 + H-18: Never inject Control Flow blueprint nodes after switching sub-tab or reloading.
        if (
          !mountedRef.current
          || targetSubTab !== 'controlFlow'
          || historyRef.current !== targetHistory
          || scopeMutationGenRef.current !== targetGen
          || subTabRef.current !== 'controlFlow'
          || activeScopeKeyRef.current !== targetScopeKey
        ) {
          return
        }
        const addedExecs = result.addedExecutables ?? []
        const addedConstraints = result.addedConstraints ?? []
        commitScopeMutation('logical', (scope, scopeKey) => mergeBlueprintIntoControlFlowScope(
          scope,
          addedExecs,
          addedConstraints,
          result.addedLayoutNodes,
          targetContainer,
          scopeKey
        ))
        if (addedExecs.length > 0) selectAdded(addedExecs.map(e => e.id))
        setWinFormsNotice(`Inserted blueprint "${bindings.blueprintName}" (${addedExecs.length} ${addedExecs.length === 1 ? 'node' : 'nodes'}) as a single undoable operation.`)
      })}
      onClose={() => setInstantiateRequest(null)}
    /></ModalPortal>}
  </div>
}
