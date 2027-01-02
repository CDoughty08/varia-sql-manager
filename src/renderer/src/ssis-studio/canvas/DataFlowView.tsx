// Calm Pro PixiJS Data Flow Designer & Interactive Column Lineage View (PR 3B).
// Hooks into PR 3A's `registerSsisDataFlowView` slot in PackageDesignerTab.tsx.
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  dataFlowToolboxItemForKind,
  ssisDataFlowComponentKinds,
  type SsisColumnTraceDto,
  type SsisDataFlowComponentDto,
  type SsisDataFlowComponentKind,
  type SsisDataFlowDiagnosticDto,
  type SsisDataFlowGraphDto,
  type SsisRefreshMetadataResult,
  type SsisSchemaColumnSnapshotDto,
  type SsisSchemaPropagationPlanDto
} from '../../../../shared/ssis-studio/dataflow'
import { buildDataViewerId } from '../../../../shared/ssis-studio/execution'
import type { SsisCanvasLayoutDto, SsisLayoutSidecarDto } from '../../../../shared/ssis-studio/graph'
import { ssisNotSavedMessage } from '../../../../shared/ssis-studio/package-files'
import { hasRemoteWinFormsSupport } from '../../../../shared/ssis-studio/winforms'
import {
  buildExtensionIconIndex,
  parseExtensionComponentDragPayload,
  resolveExtensionComponentIcon,
  type SsisExtensionComponentView
} from '../../../../shared/ssis-studio/extensions'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../../core/WorkbenchContext'
import ModalPortal from '../../kit/ModalPortal'
import ReservedLabel from '../../kit/ReservedLabel'
import { SplitSash } from '../../kit/ResizableSplit'
import type { SplitSizeBounds } from '../../kit/resizable-split'
import CanvasBindingDrawer from '../layout/CanvasBindingDrawer'
import { useFlexPanes } from '../layout/useFlexPanes'
import Icon from '../../Icon'
import SsisComponentIcon from '../SsisComponentIcon'
import ToolbarOverflow, { overflowItem, overflowText } from '../ToolbarOverflow'
import {
  activeWorkspacesFromSnapshot,
  blueprintsForSolution,
  projectByIdInWorkspaces,
  sharedScriptsForSolution,
  solutionForPackage,
  solutionForProject,
  solutionDisplayName
} from '../services/workspace-collection'
import TrustBanner from '../TrustBanner'
import type { SsisCanvasTarget } from '../../menus/targets'
import { useMenuTarget } from '../../menus/useMenuTarget'
import type { Camera } from '../../plans/geometry'
import { isBigQueryConnection, isLiveConnection } from '../../services/connection-availability'
import {
  activateSsisCanvasController,
  registerSsisCanvasController,
  registerSsisDataFlowView,
  type SsisDataFlowSlotProps
} from './canvas-registry'
import {
  liveSourceKeyForDataFlow,
  samePropertyTarget
} from '../properties/properties-store'
import {
  createDataFlowLivePropertySource,
  resolveDataFlowOpenPropertiesTarget,
  resolveDataFlowPropertySelection,
  type DataFlowLivePropertySourceHandle
} from './dataflow-properties'
import { itemBeside } from './canvas-selection'
import { CANVAS_TOP_INSET, computeRevealItemsCamera, computeRevealLineCamera, measureCanvasOverlays, showsNone, type CanvasCamera } from './canvas-overlays'
import CanvasInlineRename, { computeSafeRenamePan, type CanvasInlineRenameTarget } from './CanvasInlineRename'
import type { SelectionOverflowItem } from './CanvasSelectionOverflow'
import { componentCount } from './lineage-count'
import DesignerSaveState from './DesignerSaveState'
import { CanvasZoomPercentButton, useSsisCanvasColors } from './ControlFlowCanvasView'
import {
  DataFlowHistory,
  addDataFlowComponentFromToolbox,
  addDataFlowExtensionFromToolbox,
  addDataFlowPath,
  addLibraryScriptComponentToDataFlow,
  applyPropagationSnapshotToModel,
  autoLayoutDataFlowOnly,
  buildDataFlowScene,
  collectUpstreamColumns,
  dataFlowOfOpenTask,
  deleteDataFlowSelection,
  moveComponentsLayoutOnly,
  pathPillRoom,
  remapTaskRefId,
  settleDroppedComponents,
  followLineageId,
  refIdRenamer,
  withRenamedReferences,
  renameDataFlowComponent,
  findSavedComponent,
  rekeyedIds,
  rekeyDataFlowComponentForTaskRename,
  replaceDataFlowComponent,
  toComponentEdits,
  toPathEdits,
  type DataFlowModelState,
  type DataFlowScene,
  type ComponentIdRekey
} from './DataFlowGraph'
import DataFlowToolbox, {
  SSIS_DF_TOOLBOX_BLUEPRINT_MIME,
  SSIS_DF_TOOLBOX_EXT_MIME,
  SSIS_DF_TOOLBOX_MIME,
  SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME
} from './DataFlowToolbox'
import {
  parseBlueprintDragPayload,
  parseSharedScriptDragPayload,
  type SsisBlueprintDragPayload,
  type SsisBlueprintSummaryView,
  type SsisLibraryInsertMode,
  type SsisSharedScriptDragPayload
} from '../../../../shared/ssis-studio/blueprints'
import type {
  SsisScriptScanContractView,
  SsisScriptTier,
  SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import { useDesignerWidth } from './useDesignerWidth'
import { useCanvasReveal } from './useCanvasReveal'
import { minimapToggleProps, useMinimapFits } from './useMinimapFits'
import Minimap, { type MinimapCameraSource } from './Minimap'
import { componentNameProblem } from './name-problem'
import type { SsisCanvasEngine } from './SsisCanvasEngine'
import { getLoadedCanvasEngine, loadCanvasEngine, type SsisCanvasEngineClass } from './canvas-engine-loader'
import type { DataFlowTaskSession } from './PackageDesignerSessionStore'
import { dataFlowPlace, toolboxFits, toolboxHasRoom, toolboxToggleProps, type DataFlowPlace } from './package-designer-session-types'
import type { ControlFlowScene, Point } from './ControlFlowGraph'
import SsisEditorModal, {
  type SsisEditScriptRequest,
  type SsisEditorModalTarget,
  type SsisScriptVariableOption
} from '../editors/SsisEditorModal'
import { packageVariableOptions } from '../editors/variable-options'
import SelectScriptComponentTypeModal, { type SelectScriptComponentTypeResult } from '../editors/SelectScriptComponentTypeModal'
import PromoteSharedScriptModal from '../PromoteSharedScriptModal'
import SchemaPropagationDrawer from '../SchemaPropagationDrawer'
import SaveBlueprintModal from '../SaveBlueprintModal'
import BlueprintInstantiateModal, { type UpstreamColumnOption } from '../BlueprintInstantiateModal'
import ScriptBindingInspector from '../ScriptBindingInspector'
import { isSsisEditorDirtyDoc, saveFailureText, ssisEditorsWithChanges, type SsisEditorKind } from '../services/changed-files'
import { mergeComponentEdit, takeLinkedComponentProject } from '../editors/editor-merge'
import { nextOpening, useEditorHandover } from './editor-handover'

const dataFlowEditorKinds: readonly SsisEditorKind[] = ['comp']
/** What waits for the open editor's changes to be applied or dropped. */
type ComponentEditorRequest =
  | { readonly kind: 'component'; readonly live: () => SsisDataFlowComponentDto | undefined; readonly forceGeneric: boolean }
  | { readonly kind: 'promote'; readonly comp: SsisDataFlowComponentDto; readonly live: () => SsisDataFlowComponentDto | undefined }
  | { readonly kind: 'editScript' | 'detach'; readonly askedId: string; readonly live: () => SsisDataFlowComponentDto | undefined }

const emptyControlFlowScene: ControlFlowScene = {
  nodes: [],
  nodeById: new Map(),
  nodeByRefId: new Map(),
  constraints: [],
  constraintById: new Map(),
  bounds: { x: 0, y: 0, width: 0, height: 0 },
  shifts: new Map(),
  wrappedScopes: new Set()
}

const DF_TOOLBOX_BOUNDS: SplitSizeBounds = {
  defaultSize: 224,
  minSize: 168,
  maxSize: 420,
  minOtherSize: 280,
  maxShare: 0.4
}

/** After the name of a Data Flow with unsaved changes. */
const unsavedMark = ' •'
const emptyLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }
const dfComponentKindSet = new Set<string>(ssisDataFlowComponentKinds)

function engineDisplayLabel(engine: SsisRefreshMetadataResult['engine']): string {
  switch (engine) {
    case 'ssishost': return 'SSIS Host ReinitializeMetaData'
    case 'sp_describe_first_result_set': return 'SQL Server sp_describe_first_result_set'
    case 'flatfile': return 'Flat File Column Inference'
    default: return 'Metadata Refresh'
  }
}

function captureComponentOutputSnapshot(comp: SsisDataFlowComponentDto | undefined): readonly SsisSchemaColumnSnapshotDto[] {
  if (!comp) return []
  const outDetails = comp.outputDetails?.filter(o => !o.isErrorOut) ?? []
  if (outDetails.length > 0) {
    const snaps: SsisSchemaColumnSnapshotDto[] = []
    for (const o of outDetails) {
      for (const col of o.outputColumns) {
        if (!col.lineageId || !col.name) continue
        snaps.push({
          lineageId: col.lineageId,
          name: col.name,
          ...(col.dataType ? { dataType: col.dataType } : {}),
          ...(col.length !== undefined ? { length: col.length } : {}),
          ...(col.precision !== undefined ? { precision: col.precision } : {}),
          ...(col.scale !== undefined ? { scale: col.scale } : {}),
          ...(col.codePage !== undefined ? { codePage: col.codePage } : {})
        })
      }
    }
    if (snaps.length > 0) return snaps
  }
  return comp.columns
    .filter(c => !c.isErrorColumn && c.lineageId && c.name)
    .map(c => ({
      lineageId: c.lineageId,
      name: c.name,
      ...(c.dataType ? { dataType: c.dataType } : {}),
      ...(c.length !== undefined ? { length: c.length } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined ? { scale: c.scale } : {}),
      ...(c.codePage !== undefined ? { codePage: c.codePage } : {})
    }))
}

export default function DataFlowView({
  packageGraph,
  dataFlowTasks,
  activeTaskId,
  followedTaskId = null,
  currentDocument = true,
  onSelectTask,
  active = true,
  packageDirty = false,
  onEnsurePackageSaved,
  getAuthoritativeSidecar,
  onSidecarLayoutUpdated,
  heatMapMetrics: heatMapMetricsProp,
  portabilityTiers: portabilityTiersProp,
  runActive = false,
  startingNewRun = false,
  focusComponentId,
  focusComponentSeq,
  focusOpenEditor = false,
  onDirtyStateChange,
  onDataFlowSaved,
  flushDirtySessionsRef,
  externalReloadSeq = 0,
  onWinFormsPackageChanged,
  onRunPackage,
  onStopExecution,
  sessionStore,
  overlayChip,
  toolbarHost
}: SsisDataFlowSlotProps) {
  const { platform, gestures, ssisStudio, ssisDocuments, ssisPanes, connections, commands, notifications } = useWorkbench()
  const durableStore = sessionStore ?? ssisDocuments?.packages
  const durableSession = useMemo(
    () => (durableStore ? durableStore.ensure(packageGraph.packageId, packageGraph.packageName, packageGraph.projectId) : null),
    [durableStore, packageGraph.packageId, packageGraph.packageName, packageGraph.projectId]
  )
  const ownerSolution = useServiceSelector(ssisStudio, s => {
    const wsList = activeWorkspacesFromSnapshot(s)
    return (packageGraph.projectId ? solutionForProject(wsList, packageGraph.projectId) : undefined)
      ?? solutionForPackage(wsList, packageGraph.packageId)
      ?? s.workspace
  })
  const ownerProject = useServiceSelector(ssisStudio, s => (
    packageGraph.projectId ? projectByIdInWorkspaces(activeWorkspacesFromSnapshot(s), packageGraph.projectId) : undefined
  ))
  const workspaceTrustedGlobal = ownerSolution.trusted
  const hostSupported = ownerSolution.hostState.supported
  const solutionId = ownerSolution.solutionId
  const pathRowCounts = useServiceSelector(ssisStudio, s => startingNewRun ? undefined : s.executionsByPackage[packageGraph.packageId]?.pathRowCounts)
  const attachedViewersSlice = useServiceSelector(ssisStudio, s => s.attachedViewersByPackage[packageGraph.packageId])
  const perfSnapshot = useServiceSelector(ssisStudio, s => s.perfByPackage[packageGraph.packageId] ?? null)
  const heatMapEnabled = useServiceSelector(ssisStudio, s => s.heatMapEnabledByPackage[packageGraph.packageId] === true)
  const portabilityNodeTiers = useServiceSelector(ssisStudio, s => s.portabilityByPackage[packageGraph.packageId]?.report?.nodeTiers)
  const rawPackageReloadSeq = useServiceSelector(ssisStudio, s => s.packageReloadSeqByPackage[packageGraph.packageId] ?? 0)
  const packageReloadSeq = rawPackageReloadSeq + externalReloadSeq
  const extensions = useServiceSelector(ssisStudio, s => s.extensions)
  const extensionsTargetKey = useServiceSelector(ssisStudio, s => s.extensionsTargetKey)
  const extensionsLoading = useServiceSelector(ssisStudio, s => s.extensionsLoading)
  const extensionsError = useServiceSelector(ssisStudio, s => s.extensionsError)
  const winFormsSession = useServiceSelector(ssisStudio, s => s.winFormsSession)
  const winFormsSessions = useServiceSelector(ssisStudio, s => s.winFormsSessions)
  const executionTargets = useServiceSelector(ssisStudio, s => s.executionTargets)
  const remoteHosts = useServiceSelector(ssisStudio, s => s.remoteHosts)
  const [winFormsOpening, setWinFormsOpening] = useState(false)
  const winFormsOpeningRef = useRef(false)
  const openWinFormsComponentRef = useRef<((nodeId?: string) => void) | null>(null)
  const onWinFormsPackageChangedRef = useRef(onWinFormsPackageChanged)
  onWinFormsPackageChangedRef.current = onWinFormsPackageChanged
  const sharedScripts = useServiceSelector(ssisStudio, s => sharedScriptsForSolution(s, solutionId))
  const hasDirtyComponentEditor = useServiceSelector(
    ssisStudio,
    s => ssisEditorsWithChanges(s.dirtyDocuments, packageGraph.packageId, dataFlowEditorKinds).length > 0
  )
  const hasDirtyAnyEditor = useServiceSelector(
    ssisStudio,
    s => s.dirtyDocuments?.some(doc => isSsisEditorDirtyDoc(doc.id, packageGraph.packageId)) ?? false
  )
  const blueprints = useServiceSelector(ssisStudio, s => blueprintsForSolution(s, solutionId))
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const studioBusy = useServiceSelector(ssisStudio, s => s.busy)
  const { packageLinks } = ssisStudio
  const linking = useServiceSelector(packageLinks, links => links.has(packageGraph.packageId))
  /** Whether the package cannot be changed now, because a shared script is being linked in it. The user is then told. */
  const refuseEdit = useCallback(() => packageLinks.refuse(packageGraph.packageId), [packageLinks, packageGraph.packageId])
  /** Runs what reads or writes the package file and then changes the canvas, with no link in between. The change belongs in `work`: a link that waits begins right after it. */
  const withoutLink = useCallback(<T,>(work: () => Promise<T>): Promise<T> => packageLinks.after(packageGraph.packageId, work), [packageLinks, packageGraph.packageId])

  const liveConnections = useServiceSnapshot(connections).filter(isLiveConnection)
  const sqlServerConnections = useMemo(
    () => liveConnections.filter(c => !isBigQueryConnection(c)),
    [liveConnections]
  )
  const palette = useSsisCanvasColors()

  const resolvedTaskId = useMemo(() => {
    if (activeTaskId && dataFlowTasks.some(t => t.id === activeTaskId)) return activeTaskId
    return dataFlowTasks[0]?.id ?? null
  }, [activeTaskId, dataFlowTasks])

  const activeTask = useMemo(
    () => dataFlowTasks.find(t => t.id === resolvedTaskId) ?? null,
    [dataFlowTasks, resolvedTaskId]
  )

  // P1-48: Check per-project trust matching PackageDesignerTab.
  const workspaceTrusted = ownerProject ? ownerProject.trusted : workspaceTrustedGlobal
  const attachedViewers = useMemo(() => attachedViewersSlice ?? [], [attachedViewersSlice])
  const heatMapMetrics = heatMapMetricsProp ?? (heatMapEnabled && perfSnapshot && (!startingNewRun || perfSnapshot.source === 'ssisdb') ? perfSnapshot.heatMapByNodeId : undefined)
  const portabilityTiers = portabilityTiersProp ?? portabilityNodeTiers

  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [loadErrorCode, setLoadErrorCode] = useState('')
  const [loadRetrySeq, setLoadRetrySeq] = useState(0)
  const setSaveError = useCallback((message: string) => {
    if (message) notifications?.notify({ key: `ssis:df-save:${packageGraph.packageId}`, severity: 'error', message })
    else notifications?.dismissByKey(`ssis:df-save:${packageGraph.packageId}`, { silent: true })
  }, [notifications, packageGraph.packageId])
  const [saving, setSaving] = useState(() => durableSession?.dfSaving ?? false)
  const [layoutSaving, setLayoutSaving] = useState(() => durableSession?.dfLayoutSaving ?? false)
  const [taskMeta, setTaskMeta] = useState<{ readonly taskId: string; readonly taskName: string; readonly taskRefId: string } | null>(null)
  const attachedViewerPathIds = useMemo(() => {
    const ids = new Set<string>()
    for (const v of attachedViewers) {
      if (!resolvedTaskId || v.taskId === resolvedTaskId || v.taskId === taskMeta?.taskRefId || v.taskId === taskMeta?.taskName) {
        ids.add(v.pathId)
      }
    }
    return ids
  }, [attachedViewers, resolvedTaskId, taskMeta?.taskRefId, taskMeta?.taskName])
  const [tracesByLineageId, setTracesByLineageId] = useState<Readonly<Record<string, SsisColumnTraceDto>>>({})
  const [diagnostics, setDiagnostics] = useState<readonly SsisDataFlowDiagnosticDto[]>([])

  const historyRef = useRef<DataFlowHistory | null>(null)
  const [model, setModel] = useState<DataFlowModelState | null>(null)
  const [revisionTick, setRevisionTick] = useState(0)

  const [selectedComponents, setSelectedComponents] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(() => new Set())
  const [activeLineageId, setActiveLineageId] = useState<string | null>(null)
  const [interactionMode, setInteractionMode] = useState<'select' | 'pan'>('select')
  const [showToolbox, setShowToolbox] = useState(() => durableSession?.dfShowToolbox ?? null)
  const [showMinimap, setShowMinimap] = useState(() => durableSession?.dfShowMinimap ?? true)
  const lineagePaneLocation = useServiceSelector(ssisPanes, () => ssisPanes.location('columnLineage'))
  const isLineageOpen = lineagePaneLocation !== 'closed'
  const showLineagePrefRef = useRef<boolean>(durableSession?.dfShowLineagePanel ?? false)
  const lastDurableSessionRef = useRef(durableSession)
  if (lastDurableSessionRef.current !== durableSession) {
    lastDurableSessionRef.current = durableSession
    showLineagePrefRef.current = durableSession?.dfShowLineagePanel ?? false
  }

  useEffect(() => {
    if (!durableSession) return
    durableSession.dfShowToolbox = showToolbox
    durableSession.dfShowMinimap = showMinimap
  }, [durableSession, showToolbox, showMinimap])

  const revealLineagePane = useCallback(() => {
    showLineagePrefRef.current = true
    if (durableSession) durableSession.dfShowLineagePanel = true
    ssisDocuments.columnLineage.requestReveal()
  }, [durableSession, ssisDocuments])
  // A column chosen on the canvas, or found schema changes, bring the pane up by themselves: leaving the Data Flow still
  // gives its place back. What finishes after that is shown when the user is back.
  const lineageTaskActiveRef = useRef(false)
  const raiseLineagePane = useCallback(() => {
    showLineagePrefRef.current = true
    if (durableSession) durableSession.dfShowLineagePanel = true
    if (lineageTaskActiveRef.current) ssisDocuments.columnLineage.show(packageGraph.packageId)
  }, [durableSession, packageGraph.packageId, ssisDocuments])

  const closeLineagePane = useCallback(() => {
    showLineagePrefRef.current = false
    if (durableSession) durableSession.dfShowLineagePanel = false
    ssisDocuments.columnLineage.requestClose()
  }, [durableSession, ssisDocuments])

  const prevLineageLocationRef = useRef(lineagePaneLocation)
  useEffect(() => {
    const prev = prevLineageLocationRef.current
    prevLineageLocationRef.current = lineagePaneLocation
    if (!active) return
    if (prev !== 'closed' && lineagePaneLocation === 'closed') {
      showLineagePrefRef.current = false
      if (durableSession) durableSession.dfShowLineagePanel = false
    } else if (prev === 'closed' && lineagePaneLocation !== 'closed') {
      showLineagePrefRef.current = true
      if (durableSession) durableSession.dfShowLineagePanel = true
    }
  }, [active, lineagePaneLocation, durableSession])

  const hasActiveLineageTask = active && Boolean(resolvedTaskId)
  useEffect(() => {
    if (!hasActiveLineageTask) return
    lineageTaskActiveRef.current = true
    if (showLineagePrefRef.current) ssisDocuments.columnLineage.show(packageGraph.packageId)
    return () => {
      lineageTaskActiveRef.current = false
      ssisDocuments.columnLineage.leave(packageGraph.packageId)
    }
  }, [hasActiveLineageTask, packageGraph.packageId, ssisDocuments])

  // Inline on-canvas rename state
  const [renamingCompId, setRenamingCompId] = useState<string | null>(null)
  /** The component being renamed when a save gave it another id: that id, and the one the rename began with. */
  const movedRenameRef = useRef<{ readonly id: string; readonly startedAs: string } | null>(null)
  useEffect(() => {
    setRenamingCompId(null)
  }, [resolvedTaskId, packageReloadSeq])
  useEffect(() => {
    if (!active) setRenamingCompId(null)
  }, [active])
  // Active PR 3C-1 Data Flow component native editor modal target
  const [editorTarget, setEditorTarget] = useState<SsisEditorModalTarget | null>(null)
  const [pendingScriptDrop, setPendingScriptDrop] = useState<{ readonly position: Point } | null>(null)
  const [promoteScriptComp, setPromoteScriptComp] = useState<SsisDataFlowComponentDto | null>(null)
  const [availableScriptVariables, setAvailableScriptVariables] = useState<readonly SsisScriptVariableOption[]>([])
  const initialTierByCompRef = useRef<Map<string, SsisScriptTier>>(new Map())
  const workspaceSolutionName = useServiceSelector(ssisStudio, s => solutionDisplayName(s.workspace))

  // Explicit user-triggered Metadata Refresh drawer state (NEVER auto-runs on package/task open!)
  const [refreshOpen, setRefreshOpen] = useState(false)
  const [refreshTargetCompId, setRefreshTargetCompId] = useState('')
  const [refreshConnectionId, setRefreshConnectionId] = useState('')
  const [refreshSqlCommand, setRefreshSqlCommand] = useState('')
  const [refreshTableName, setRefreshTableName] = useState('')
  const [refreshFlatFilePath, setRefreshFlatFilePath] = useState('')
  const [refreshBusy, setRefreshBusy] = useState(false)

  // A form belongs to one saved task. Another task can reuse the same component id.
  useLayoutEffect(() => {
    setRefreshOpen(false)
    setRefreshTargetCompId('')
    setRefreshConnectionId('')
    setRefreshBusy(false)
  }, [packageGraph.packageId, resolvedTaskId, packageReloadSeq, loadRetrySeq])

  // Never let the select display a fallback while the request still names a deleted component.
  useLayoutEffect(() => {
    if (refreshOpen && refreshTargetCompId && !model?.components.some(c => c.id === refreshTargetCompId)) {
      setRefreshOpen(false)
      setRefreshTargetCompId('')
    }
  }, [model, refreshOpen, refreshTargetCompId])

  // PR 7A: Downstream Schema Propagation state (strictly in-memory, single atomic DataFlowHistory Undo/Redo step)
  const [propagationPlan, setPropagationPlan] = useState<SsisSchemaPropagationPlanDto | null>(null)
  const [propagationDrawerOpen, setPropagationDrawerOpen] = useState(false)
  const [propagationBusy, setPropagationBusy] = useState(false)
  const [propagationError, setPropagationError] = useState('')
  const propagationPrevColsRef = useRef<readonly SsisSchemaColumnSnapshotDto[]>([])
  const setRefreshNotice = useCallback((
    notice: { readonly kind: 'ok' | 'err'; readonly text: string; readonly propagationCount?: number } | null
  ) => {
    const key = `ssis:df-refresh:${packageGraph.packageId}`
    if (!notice) {
      notifications?.dismissByKey(key, { silent: true })
      return
    }
    const actions = notice.kind === 'ok' && (notice.propagationCount ?? 0) > 0
      ? [{
          label: `Review & propagate (${notice.propagationCount})`,
          run: () => {
            setRefreshOpen(false)
            setPropagationDrawerOpen(true)
          }
        }]
      : undefined
    notifications?.notify({
      key,
      severity: notice.kind === 'err' ? 'error' : 'success',
      message: notice.text,
      ...(actions ? { actions } : {})
    })
  }, [notifications, packageGraph.packageId])

  useEffect(() => {
    if (!active || !propagationPlan || propagationPlan.totalCount === 0) {
      notifications?.dropActions(`ssis:df-refresh:${packageGraph.packageId}`)
    }
  }, [active, notifications, packageGraph.packageId, propagationPlan])

  useEffect(() => {
    const key = `ssis:df-refresh:${packageGraph.packageId}`
    return () => {
      notifications?.dropActions(key)
    }
  }, [notifications, packageGraph.packageId, resolvedTaskId])

  // PR 6B: Data Flow Blueprint Save & Instantiate modals + Linked Shared Script Binding Inspector drawer
  const [saveBlueprintOpen, setSaveBlueprintOpen] = useState(false)
  const [saveBlueprintIds, setSaveBlueprintIds] = useState<readonly string[]>([])
  const [instantiateRequest, setInstantiateRequest] = useState<{
    readonly blueprint: SsisBlueprintSummaryView
    readonly position: Point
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

  // PixiJS engine & canvas viewport state (M-01: keep pan/zoom camera out of React state)
  const hostRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<SsisCanvasEngine | undefined>(undefined)
  const [engineReadyTick, setEngineReadyTick] = useState(0)
  const reveal = useCanvasReveal(hostRef, active, dataFlowTasks.length > 0, loading)
  const pendingZoomToFitRef = useRef(false)
  /** Set by a read of the package file until its diagram, which follows `from`, is on the canvas. */
  const pendingFitIfLostRef = useRef<{ readonly from: DataFlowScene } | null>(null)
  const pendingRevealRef = useRef<{ readonly ids: readonly string[]; readonly pathId?: string } | null>(null)
  /** The selection a read of the package brought back while Properties showed something else, which stays there. */
  const keptSelectionRef = useRef<Pick<DataFlowTaskSession, 'selectedComponents' | 'selectedPaths'> | null>(null)
  const pendingInitCameraRef = useRef<CanvasCamera | null>(null)
  const lastHandledFocusSeqRef = useRef(0)
  const cameraRef = useRef<CanvasCamera>({ x: 0, y: 0, scale: 1 })
  const viewportSizeRef = useRef<{ readonly width: number; readonly height: number }>({ width: 960, height: 600 })
  const cameraListenersRef = useRef<Set<() => void>>(new Set())
  const viewportDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingViewportCameraRef = useRef<CanvasCamera | null>(null)
  const notifyCameraListeners = useCallback(() => {
    for (const listener of cameraListenersRef.current) listener()
  }, [])
  const cameraSource = useMemo<MinimapCameraSource>(() => ({
    getCamera: () => cameraRef.current,
    getViewportSize: () => viewportSizeRef.current,
    subscribe: listener => {
      cameraListenersRef.current.add(listener)
      return () => { cameraListenersRef.current.delete(listener) }
    }
  }), [])
  const [failed, setFailed] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [dropActive, setDropActive] = useState(false)

  // P0-02: Per-task in-memory session cache preserving unsaved Data Flow edits & Undo history across task picker & sub-tab switches
  const taskSessionsRef = useRef<Map<string, DataFlowTaskSession>>(durableSession ? durableSession.dataFlows : new Map())
  if (durableSession && taskSessionsRef.current !== durableSession.dataFlows) {
    taskSessionsRef.current = durableSession.dataFlows
  }
  const ownPlacesRef = useRef<Map<string, DataFlowPlace>>(new Map())
  const placesRef = useRef(ownPlacesRef.current)
  placesRef.current = durableSession?.dataFlowPlaces ?? ownPlacesRef.current
  const dirtyDisposersRef = useRef<Map<string, { readonly revision: number; readonly dispose: () => void }>>(new Map())
  const currentSessionTaskIdRef = useRef<string | null>(null)
  const activeTaskRef = useRef(activeTask)
  activeTaskRef.current = activeTask
  const dataFlowTasksRef = useRef(dataFlowTasks)
  dataFlowTasksRef.current = dataFlowTasks
  // Main reads the saved package, so all it returns goes through this before it meets the open one.
  const ofOpenTask = useCallback((graph: SsisDataFlowGraphDto) => dataFlowOfOpenTask(graph, dataFlowTasksRef.current.find(task => task.id === graph.taskId)), [])
  const packageDirtyRef = useRef(packageDirty)
  packageDirtyRef.current = packageDirty
  const onEnsurePackageSavedRef = useRef(onEnsurePackageSaved)
  onEnsurePackageSavedRef.current = onEnsurePackageSaved
  const getAuthoritativeSidecarRef = useRef(getAuthoritativeSidecar)
  getAuthoritativeSidecarRef.current = getAuthoritativeSidecar
  const onSidecarLayoutUpdatedRef = useRef(onSidecarLayoutUpdated)
  onSidecarLayoutUpdatedRef.current = onSidecarLayoutUpdated
  const onDirtyStateChangeRef = useRef(onDirtyStateChange)
  onDirtyStateChangeRef.current = onDirtyStateChange
  const lastReportedDirtyRef = useRef<boolean | null>(null)

  const layoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingLayoutRef = useRef<SsisLayoutSidecarDto | null>(null)
  const loadGenerationRef = useRef(0)
  const sidecarRef = useRef<SsisLayoutSidecarDto>(packageGraph.layout)
  const mountedRef = useRef(true)
  // C-10: Serialize in-flight Data Flow saves per package and deduplicate rapid Ctrl+S
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const inFlightTaskSaveRef = useRef<Map<string, { readonly logicalRev: number; readonly layoutRev: number; readonly promise: Promise<boolean> }>>(new Map())

  const controllerKey = `df:${packageGraph.packageId}`

  const readAuthoritativeSidecar = useCallback((): SsisLayoutSidecarDto => {
    return getAuthoritativeSidecarRef.current?.() ?? sidecarRef.current
  }, [])

  const mergeTaskLayoutIntoSidecar = useCallback((
    taskKey: string,
    taskLayout: SsisCanvasLayoutDto,
    seededFromDesignTime?: boolean
  ): SsisLayoutSidecarDto => {
    if (onSidecarLayoutUpdatedRef.current) {
      const merged = onSidecarLayoutUpdatedRef.current(taskKey, taskLayout, seededFromDesignTime)
      sidecarRef.current = merged
      return merged
    }
    const base = sidecarRef.current
    const merged: SsisLayoutSidecarDto = {
      ...base,
      ...(seededFromDesignTime !== undefined ? { seededFromDesignTime } : {}),
      dataFlows: {
        ...base.dataFlows,
        [taskKey]: taskLayout
      }
    }
    sidecarRef.current = merged
    return merged
  }, [])

  const snapshotActiveUiToSession = useCallback(() => {
    const tid = currentSessionTaskIdRef.current
    if (!tid) return
    const sess = taskSessionsRef.current.get(tid)
    if (!sess) return
    sess.tracesByLineageId = uiStateRef.current.tracesByLineageId
    sess.diagnostics = uiStateRef.current.diagnostics
    sess.selectedComponents = uiStateRef.current.selectedComponents
    sess.selectedPaths = uiStateRef.current.selectedPaths
    sess.activeLineageId = uiStateRef.current.activeLineageId
    sess.propagationPlan = uiStateRef.current.propagationPlan
    sess.propagationPrevCols = propagationPrevColsRef.current
    if (engineRef.current) {
      sess.camera = engineRef.current.getCamera()
    }
  }, [])

  const uiStateRef = useRef({
    tracesByLineageId,
    diagnostics,
    selectedComponents,
    selectedPaths,
    activeLineageId,
    propagationPlan,
    renamingCompId
  })
  uiStateRef.current = {
    tracesByLineageId,
    diagnostics,
    selectedComponents,
    selectedPaths,
    activeLineageId,
    propagationPlan,
    renamingCompId
  }

  /** Keeps what the canvas names by id with its components, in the same render as the model in which a save gave them other ids. */
  const followSavedIds = useCallback((taskId: string, rekey: ComponentIdRekey) => {
    if (taskId !== currentSessionTaskIdRef.current) return
    const { selectedComponents: shown, selectedPaths: paths, renamingCompId: renaming } = uiStateRef.current, moved = rekeyedIds(shown, rekey)
    if (moved !== shown) {
      setSelectedComponents(prev => prev === shown ? moved : rekeyedIds(prev, rekey))
      // It is no choice of the user, so it does not replace what they chose in Properties.
      keptSelectionRef.current = { selectedComponents: moved, selectedPaths: paths }
    }
    if (renaming && rekey(renaming) !== renaming) {
      movedRenameRef.current = { id: rekey(renaming), startedAs: movedRenameRef.current?.id === renaming ? movedRenameRef.current.startedAs : renaming }
    }
    setRenamingCompId(id => id && rekey(id))
    setRefreshTargetCompId(rekey)
    const reveal = pendingRevealRef.current
    if (reveal) pendingRevealRef.current = { ...reveal, ids: reveal.ids.map(rekey) }
  }, [])

  const saveTaskSessionRef = useRef<(taskId: string) => Promise<boolean>>(async () => true)

  const syncDirtyRegistrations = useCallback(() => {
    if (durableStore) {
      const anyDirty = durableStore.syncDataFlowDirty(packageGraph.packageId)
      if (lastReportedDirtyRef.current !== anyDirty) {
        lastReportedDirtyRef.current = anyDirty
        onDirtyStateChangeRef.current?.(anyDirty)
      }
      return
    }
    const disposers = dirtyDisposersRef.current
    const seenDocIds = new Set<string>()
    let anyDirty = false
    for (const [tid, sess] of taskSessionsRef.current.entries()) {
      const docId = `df:${packageGraph.packageId}:${tid}`
      seenDocIds.add(docId)
      if (sess.history.isLogicalDirty) {
        anyDirty = true
        const rev = sess.history.logicalRevision
        const existing = disposers.get(docId)
        if (!existing || existing.revision !== rev) {
          existing?.dispose()
          const disp = ssisStudio.registerDirtyDocument({
            id: docId,
            name: `${packageGraph.packageName}.dtsx — ${sess.taskMeta.taskName}`,
            ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
            revision: rev
          }, () => saveTaskSessionRef.current(tid))
          disposers.set(docId, { revision: rev, dispose: () => disp.dispose() })
        }
      } else {
        const existing = disposers.get(docId)
        if (existing) {
          existing.dispose()
          disposers.delete(docId)
        }
        ssisStudio.markDocumentClean(docId)
      }
    }
    for (const [docId, entry] of [...disposers.entries()]) {
      if (!seenDocIds.has(docId)) {
        entry.dispose()
        disposers.delete(docId)
      }
    }
    // H-12: Keep PackageDesignerTab's `.dtsx Clean` pill & Run/Validate/WinForms dirty guard in sync.
    if (lastReportedDirtyRef.current !== anyDirty) {
      lastReportedDirtyRef.current = anyDirty
      onDirtyStateChangeRef.current?.(anyDirty)
    }
  }, [durableStore, packageGraph.packageId, packageGraph.packageName, packageGraph.projectId, ssisStudio])

  useEffect(() => {
    if (!durableStore || !durableSession) return
    return durableStore.subscribe(packageGraph.packageId, moved => {
      if (!mountedRef.current || durableSession.disposed) return
      if (moved) followSavedIds(moved.taskId, moved.rekey)
      setSaving(durableSession.dfSaving)
      setLayoutSaving(durableSession.dfLayoutSaving)
      if (durableSession.dfSaveError) setSaveError(durableSession.dfSaveError)
      const activeTid = currentSessionTaskIdRef.current
      if (activeTid) {
        const liveSess = durableSession.dataFlows.get(activeTid)
        if (liveSess) {
          setTaskMeta(liveSess.taskMeta)
          setModel(liveSess.history.current)
          setTracesByLineageId(liveSess.tracesByLineageId)
          setDiagnostics(liveSess.diagnostics)
        }
      }
      const anyDirty = durableStore.isAnyDataFlowDirty(packageGraph.packageId)
      if (lastReportedDirtyRef.current !== anyDirty) {
        lastReportedDirtyRef.current = anyDirty
        onDirtyStateChangeRef.current?.(anyDirty)
      }
      setRevisionTick(t => t + 1)
    })
  }, [durableStore, durableSession, followSavedIds, packageGraph.packageId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (viewportDebounceTimerRef.current) {
        clearTimeout(viewportDebounceTimerRef.current)
        viewportDebounceTimerRef.current = null
      }
      if (pendingViewportCameraRef.current) {
        const vpCam = pendingViewportCameraRef.current
        pendingViewportCameraRef.current = null
        const tid = currentSessionTaskIdRef.current
        const sess = tid ? taskSessionsRef.current.get(tid) : undefined
        if (sess) {
          sess.camera = vpCam
          const vp = { x: Math.round(vpCam.x), y: Math.round(vpCam.y), zoom: Math.round(vpCam.scale * 1000) / 1000 }
          const nextLayout: SsisCanvasLayoutDto = { ...sess.history.current.layout, viewport: vp }
          sess.history.replaceLayoutInPlace(nextLayout)
          if (durableStore) {
            durableStore.scheduleDataFlowLayoutSave(packageGraph.packageId, sess.taskMeta.taskRefId || tid!, nextLayout, { taskId: tid! })
          }
        }
      }
      snapshotActiveUiToSession()
      if (durableStore) {
        // Durable PackageDesignerSessionStore owns dirty registrations and pending layout saves across unmount.
        return
      }
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
        const pending = pendingLayoutRef.current
        pendingLayoutRef.current = null
        if (pending) {
          const auth = readAuthoritativeSidecar()
          const merged: SsisLayoutSidecarDto = {
            ...auth,
            dataFlows: { ...auth.dataFlows, ...pending.dataFlows }
          }
          void ssisStudio.savePackageLayout({
            packageId: packageGraph.packageId,
            layout: merged
          }).catch(() => {})
        }
      }
      for (const entry of dirtyDisposersRef.current.values()) {
        entry.dispose()
      }
      dirtyDisposersRef.current.clear()
      if (lastReportedDirtyRef.current !== false) {
        lastReportedDirtyRef.current = false
        onDirtyStateChangeRef.current?.(false)
      }
    }
  }, [durableStore, packageGraph.packageId, ssisStudio, readAuthoritativeSidecar, snapshotActiveUiToSession])

  const activateSession = useCallback((tid: string, sess: DataFlowTaskSession) => {
    // It keeps its place, but not where nothing of it would be in view.
    pendingFitIfLostRef.current = sess.unseen ? { from: latestRef.current.scene } : null
    delete sess.unseen
    const shown = ssisDocuments.properties.target
    const elsewhere = shown !== null && !(shown.kind === 'executable' ? shown.packageId === packageGraph.packageId && shown.executableId === tid
      : (shown.kind === 'dfComponent' || shown.kind === 'dfPath') && shown.packageId === packageGraph.packageId && shown.taskId === tid)
    keptSelectionRef.current = elsewhere ? { selectedComponents: sess.selectedComponents, selectedPaths: sess.selectedPaths } : null
    // An item chosen there earlier is no longer the last choice.
    if (elsewhere) pendingRevealRef.current = null
    currentSessionTaskIdRef.current = tid
    historyRef.current = sess.history
    setTaskMeta(sess.taskMeta)
    setModel(sess.history.current)
    setTracesByLineageId(sess.tracesByLineageId)
    setDiagnostics(sess.diagnostics)
    setSelectedComponents(sess.selectedComponents)
    setSelectedPaths(sess.selectedPaths)
    setActiveLineageId(sess.activeLineageId && sess.tracesByLineageId[sess.activeLineageId] ? sess.activeLineageId : null)
    setPropagationPlan(sess.propagationPlan)
    setPropagationDrawerOpen(false)
    setPropagationError('')
    propagationPrevColsRef.current = sess.propagationPrevCols
    const vp = sess.camera ?? (sess.history.current.layout.viewport
      ? { x: sess.history.current.layout.viewport.x, y: sess.history.current.layout.viewport.y, scale: sess.history.current.layout.viewport.zoom }
      : undefined)
    if (vp) {
      // M-04: Never leave pendingZoomToFitRef armed when a saved viewport exists; preserve camera if engine is still booting.
      pendingZoomToFitRef.current = false
      cameraRef.current = vp
      notifyCameraListeners()
      if (engineRef.current?.isReady()) {
        pendingInitCameraRef.current = null
        engineRef.current.setCamera(vp, false)
      } else {
        pendingInitCameraRef.current = vp
      }
    } else if (sess.history.current.components.length > 0) {
      pendingInitCameraRef.current = null
      pendingZoomToFitRef.current = true
    } else {
      // M-04: Do not arm pendingZoomToFitRef on empty Data Flow tasks so the first dropped component doesn't hijack camera.
      pendingInitCameraRef.current = null
      pendingZoomToFitRef.current = false
      // Nor may it take over the view of the task shown before it.
      const reset: CanvasCamera = { x: 0, y: 0, scale: 1 }
      cameraRef.current = reset
      notifyCameraListeners()
      engineRef.current?.setCamera(reset, false)
    }
    setRevisionTick(t => t + 1)
    syncDirtyRegistrations()
  }, [syncDirtyRegistrations, notifyCameraListeners, packageGraph.packageId, ssisDocuments])

  /** What the canvas showed of the same task before a reload gives it its place and what is still there of its selection. */
  const openLoadedGraph = useCallback((saved: SsisDataFlowGraphDto): DataFlowTaskSession => {
    const loaded = ofOpenTask(saved)
    const shown = placesRef.current.get(loaded.taskId)
    placesRef.current.delete(loaded.taskId)
    // The rename has already moved the layout to the new RefId, where the saved package's own does not find it.
    const taskLayout = (loaded === saved ? undefined : readAuthoritativeSidecar().dataFlows[loaded.taskRefId]) ?? loaded.taskLayout
    const initial: DataFlowModelState = {
      components: loaded.components,
      paths: loaded.paths,
      layout: taskLayout,
      tracesByLineageId: loaded.tracesByLineageId,
      diagnostics: loaded.diagnostics
    }
    const layoutKey = loaded.taskRefId || loaded.taskId
    mergeTaskLayoutIntoSidecar(layoutKey, taskLayout, loaded.layout.seededFromDesignTime)
    const sess: DataFlowTaskSession = {
      history: new DataFlowHistory(initial),
      taskMeta: {
        taskId: loaded.taskId,
        taskName: loaded.taskName,
        taskRefId: loaded.taskRefId
      },
      tracesByLineageId: loaded.tracesByLineageId,
      diagnostics: loaded.diagnostics,
      selectedComponents: new Set(loaded.components.flatMap(item => shown?.selectedComponents.has(item.id) ? item.id : [])),
      selectedPaths: new Set(loaded.paths.flatMap(item => shown?.selectedPaths.has(item.id) ? item.id : [])),
      activeLineageId: null,
      propagationPlan: null,
      propagationPrevCols: [],
      ...(shown?.camera ? { camera: shown.camera } : taskLayout.viewport ? {
        camera: {
          x: taskLayout.viewport.x,
          y: taskLayout.viewport.y,
          scale: taskLayout.viewport.zoom
        }
      } : {}),
      unsavedNewTask: false,
      unseen: true,
      ...(loaded.fileSha256 ? { fileSha256: loaded.fileSha256 } : {})
    }
    taskSessionsRef.current.set(loaded.taskId, sess)
    // An open editor finds its component in what was read, before a new one on the canvas can take the id.
    editedComponentRef.current?.live()
    return sess
  }, [mergeTaskLayoutIntoSidecar, ofOpenTask, readAuthoritativeSidecar])

  const applyLoadedGraph = useCallback((saved: SsisDataFlowGraphDto) => {
    const sess = openLoadedGraph(saved)
    activateSession(sess.taskMeta.taskId, sess)
  }, [activateSession, openLoadedGraph])

  // Keep cached taskSessionsRef in sync when Control Flow renames, reparents, or deletes Data Flow tasks (H-10 / H-11).
  useEffect(() => {
    const byId = new Map(dataFlowTasks.map(t => [t.id, t]))
    let dirtyChanged = false
    for (const [tid, sess] of [...taskSessionsRef.current.entries()]) {
      const liveTask = byId.get(tid)
      if (!liveTask) {
        taskSessionsRef.current.delete(tid)
        dirtyChanged = true
      } else {
        const oldTaskRefId = sess.taskMeta.taskRefId
        const nextTaskRefId = liveTask.refId || liveTask.id
        if (sess.taskMeta.taskName !== liveTask.objectName || oldTaskRefId !== nextTaskRefId) {
          sess.taskMeta = {
            taskId: liveTask.id,
            taskName: liveTask.objectName,
            taskRefId: nextTaskRefId
          }
          if (oldTaskRefId && nextTaskRefId && oldTaskRefId !== nextTaskRefId) {
            sess.history.rekeyTaskRefIdInPlace(oldTaskRefId, nextTaskRefId)
            if (sess.history.current.tracesByLineageId) {
              sess.tracesByLineageId = sess.history.current.tracesByLineageId
            }
            if (sess.history.current.diagnostics) {
              sess.diagnostics = sess.history.current.diagnostics
            }
            sess.selectedComponents = new Set([...sess.selectedComponents].map(id => remapTaskRefId(id, oldTaskRefId, nextTaskRefId)))
            sess.selectedPaths = new Set([...sess.selectedPaths].map(id => remapTaskRefId(id, oldTaskRefId, nextTaskRefId)))
            if (sess.activeLineageId) {
              sess.activeLineageId = remapTaskRefId(sess.activeLineageId, oldTaskRefId, nextTaskRefId)
            }
          }
          if (tid === currentSessionTaskIdRef.current) {
            setTaskMeta(sess.taskMeta)
            if (oldTaskRefId && nextTaskRefId && oldTaskRefId !== nextTaskRefId) {
              setModel(sess.history.current)
              setTracesByLineageId(sess.tracesByLineageId)
              setDiagnostics(sess.diagnostics)
              setSelectedComponents(new Set(sess.selectedComponents))
              setSelectedPaths(new Set(sess.selectedPaths))
              setActiveLineageId(sess.activeLineageId)
              setRefreshTargetCompId(id => remapTaskRefId(id, oldTaskRefId, nextTaskRefId))
            }
          }
          dirtyChanged = true
        }
      }
    }
    if (dirtyChanged) syncDirtyRegistrations()
  }, [dataFlowTasks, syncDirtyRegistrations])

  /** Shows the package in Properties, even while it is pinned, once its component or path is not in the Data Flow just read. */
  const leaveGoneTarget = useCallback((taskId: string, saved: SsisDataFlowGraphDto) => {
    const loaded = ofOpenTask(saved)
    ssisDocuments.properties.replaceTargetIf(
      target => (target.kind === 'dfComponent' || target.kind === 'dfPath') && target.packageId === packageGraph.packageId && target.taskId === taskId
        && !(target.kind === 'dfComponent' ? loaded.components.some(item => item.id === target.componentId) : loaded.paths.some(item => item.id === target.pathId)),
      { kind: 'package', packageId: packageGraph.packageId, ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}), packageName: loaded.packageName }
    )
  }, [ofOpenTask, packageGraph.packageId, packageGraph.projectId, ssisDocuments])

  // Load Data Flow graph & column lineage ONLY (NEVER auto-runs metadata refresh!)
  useEffect(() => {
    // Save current task's UI state into its in-memory session before switching tasks (P0-02).
    if (viewportDebounceTimerRef.current) {
      clearTimeout(viewportDebounceTimerRef.current)
      viewportDebounceTimerRef.current = null
    }
    if (pendingViewportCameraRef.current) {
      const vpCam = pendingViewportCameraRef.current
      pendingViewportCameraRef.current = null
      const prevHist = historyRef.current
      const prevTid = currentSessionTaskIdRef.current
      const prevSess = prevTid ? taskSessionsRef.current.get(prevTid) : undefined
      if (prevHist && prevSess) {
        const vp = { x: Math.round(vpCam.x), y: Math.round(vpCam.y), zoom: Math.round(vpCam.scale * 1000) / 1000 }
        const nextLayout: SsisCanvasLayoutDto = { ...prevHist.current.layout, viewport: vp }
        prevHist.replaceLayoutInPlace(nextLayout)
        pendingLayoutRef.current = mergeTaskLayoutIntoSidecar(prevSess.taskMeta.taskRefId || prevTid!, nextLayout)
      }
    }
    snapshotActiveUiToSession()

    // Flush & cancel any pending debounced layout save from the previous Data Flow task before switching tasks
    // so an older timer can never overwrite the newly loaded task's sidecar state.
    loadGenerationRef.current += 1
    if (layoutTimerRef.current) {
      clearTimeout(layoutTimerRef.current)
      layoutTimerRef.current = null
    }
    const pendingBeforeSwitch = pendingLayoutRef.current
    pendingLayoutRef.current = null
    const flushPendingSidecar = (): Promise<void> => {
      if (durableStore) {
        return durableStore.flushPendingDataFlowLayout(packageGraph.packageId)
      }
      if (!pendingBeforeSwitch) return Promise.resolve()
      const auth = readAuthoritativeSidecar()
      const merged: SsisLayoutSidecarDto = {
        ...auth,
        dataFlows: {
          ...auth.dataFlows,
          ...pendingBeforeSwitch.dataFlows
        }
      }
      return ssisStudio.savePackageLayout({
        packageId: packageGraph.packageId,
        layout: merged
      }).then(() => undefined).catch(() => {})
    }

    if (!resolvedTaskId) {
      void flushPendingSidecar()
      currentSessionTaskIdRef.current = null
      historyRef.current = null
      setModel(null)
      setTaskMeta(null)
      setTracesByLineageId({})
      setDiagnostics([])
      setLoadError('')
      setLoadErrorCode('')
      setLoading(false)
      return
    }

    // P0-02: Restore cached in-memory session immediately if already loaded/edited (zero unsaved work loss!)
    const cachedSession = taskSessionsRef.current.get(resolvedTaskId)
    if (cachedSession) {
      void flushPendingSidecar()
      setLoadError('')
      setLoadErrorCode('')
      setSaveError('')
      setLoading(false)
      activateSession(resolvedTaskId, cachedSession)
      return
    }

    let cancelled = false
    setLoading(true)
    setLoadError('')
    setLoadErrorCode('')
    setSaveError('')
    setRefreshNotice(null)
    const flushPrevious = flushPendingSidecar()
    void withoutLink(async () => {
      await flushPrevious
      if (cancelled) return
      const loaded = await ssisStudio.loadDataFlow({
        packageId: packageGraph.packageId,
        taskId: resolvedTaskId
      })
      if (cancelled) return
      applyLoadedGraph(loaded)
      leaveGoneTarget(resolvedTaskId, loaded)
      setLoading(false)
    }).catch(error => {
      if (cancelled) return
      // P0-02: Newly added unsaved Data Flow tasks don't exist on disk yet — open cleanly in memory!
      const candidateTask = activeTaskRef.current
      const errMsg = error instanceof Error ? error.message : ''
      if (candidateTask && candidateTask.id === resolvedTaskId && (packageDirtyRef.current || /not found|missing|could not find|no data flow/i.test(errMsg))) {
        const auth = readAuthoritativeSidecar()
        const taskRefId = candidateTask.refId || candidateTask.id
        const existingTaskLayout = auth.dataFlows[taskRefId] ?? auth.dataFlows[candidateTask.id] ?? emptyLayout
        const initial: DataFlowModelState = {
          components: [],
          paths: [],
          layout: existingTaskLayout,
          tracesByLineageId: {},
          diagnostics: []
        }
        const newSession: DataFlowTaskSession = {
          history: new DataFlowHistory(initial),
          taskMeta: {
            taskId: candidateTask.id,
            taskName: candidateTask.objectName,
            taskRefId
          },
          tracesByLineageId: {},
          diagnostics: [],
          selectedComponents: new Set(),
          selectedPaths: new Set(),
          activeLineageId: null,
          propagationPlan: null,
          propagationPrevCols: [],
          unsavedNewTask: true
        }
        taskSessionsRef.current.set(resolvedTaskId, newSession)
        editedComponentRef.current?.live()
        activateSession(resolvedTaskId, newSession)
        setLoadError('')
        setLoadErrorCode('')
        setLoading(false)
        return
      }
      setLoadError(errMsg || 'Could not load SSIS Data Flow pipeline.')
      setLoadErrorCode(error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '')
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [durableStore, packageGraph.packageId, resolvedTaskId, loadRetrySeq, ssisStudio, withoutLink, applyLoadedGraph, leaveGoneTarget, activateSession, snapshotActiveUiToSession, readAuthoritativeSidecar])

  const cancelPendingViewportAndLayout = useCallback(() => {
    if (viewportDebounceTimerRef.current) { clearTimeout(viewportDebounceTimerRef.current); viewportDebounceTimerRef.current = null }
    pendingViewportCameraRef.current = null
    if (durableStore) durableStore.cancelPendingDataFlowLayout(packageGraph.packageId)
    if (layoutTimerRef.current) { clearTimeout(layoutTimerRef.current); layoutTimerRef.current = null }
    pendingLayoutRef.current = null
  }, [durableStore, packageGraph.packageId])

  // Reload open Data Flow canvas cleanly from disk after an external disk mutation (e.g., opt-in Blueprint Re-apply or WinForms save).
  // Without a Data Flow in the session each one is read when it is shown anyway, so an earlier reload is not one for them.
  const lastReloadSeqRef = useRef(durableSession?.dataFlows.size ? durableSession.lastDfReloadSeq : packageReloadSeq)
  useEffect(() => {
    if (durableSession) durableSession.lastDfReloadSeq = packageReloadSeq
    if (packageReloadSeq === lastReloadSeqRef.current) return
    lastReloadSeqRef.current = packageReloadSeq
    if (packageReloadSeq === 0) return
    const reloadGen = ++loadGenerationRef.current
    cancelPendingViewportAndLayout()
    // Kept until the read succeeds, which can be the one that Retry runs.
    for (const [taskId, task] of taskSessionsRef.current) placesRef.current.set(taskId, dataFlowPlace(task))
    if (currentSessionTaskIdRef.current) {
      const { selectedComponents, selectedPaths } = latestRef.current
      placesRef.current.set(currentSessionTaskIdRef.current, dataFlowPlace({ camera: cameraRef.current, selectedComponents, selectedPaths }))
    }
    currentSessionTaskIdRef.current = null
    taskSessionsRef.current.clear()
    syncDirtyRegistrations()
    if (!resolvedTaskId) return
    let cancelled = false
    const targetTaskId = resolvedTaskId
    void withoutLink(async () => {
      const loaded = await ssisStudio.loadDataFlow({
        packageId: packageGraph.packageId,
        taskId: targetTaskId
      })
      if (cancelled || !mountedRef.current || loadGenerationRef.current !== reloadGen) return
      setLoadError('')
      setLoadErrorCode('')
      applyLoadedGraph(loaded)
      leaveGoneTarget(targetTaskId, loaded)
    }).catch(error => {
      if (!cancelled && mountedRef.current && loadGenerationRef.current === reloadGen) {
        setLoadError(error instanceof Error ? error.message : 'Could not reload updated SSIS Data Flow pipeline.')
        setLoadErrorCode(error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '')
      }
    })
    return () => { cancelled = true }
  }, [packageReloadSeq, packageGraph.packageId, resolvedTaskId, ssisStudio, withoutLink, applyLoadedGraph, leaveGoneTarget, syncDirtyRegistrations, cancelPendingViewportAndLayout])

  // Debounced Clean-Git layout-only save to `.varia/<Package>.dtsx.varia.json` (`dataFlows` section ONLY, NEVER touches .dtsx!)
  const scheduleLayoutSave = useCallback((nextTaskLayout: SsisCanvasLayoutDto) => {
    const layoutKey = taskMeta?.taskRefId || resolvedTaskId
    if (!layoutKey) return
    if (durableStore) {
      durableStore.scheduleDataFlowLayoutSave(packageGraph.packageId, layoutKey, nextTaskLayout, {
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {})
      })
      return
    }
    const scheduledGen = loadGenerationRef.current
    const nextSidecar = mergeTaskLayoutIntoSidecar(layoutKey, nextTaskLayout)
    if (layoutTimerRef.current) clearTimeout(layoutTimerRef.current)
    pendingLayoutRef.current = nextSidecar
    layoutTimerRef.current = setTimeout(() => {
      layoutTimerRef.current = null
      const pending = pendingLayoutRef.current
      pendingLayoutRef.current = null
      if (!mountedRef.current || !pending || loadGenerationRef.current !== scheduledGen) return
      const latestAuth = readAuthoritativeSidecar()
      const payload: SsisLayoutSidecarDto = {
        ...latestAuth,
        dataFlows: { ...latestAuth.dataFlows, ...pending.dataFlows }
      }
      const savedLayoutRev = historyRef.current?.layoutRevision
      setLayoutSaving(true)
      void ssisStudio.savePackageLayout({
        packageId: packageGraph.packageId,
        layout: payload
      }).then(() => {
        if (!mountedRef.current || loadGenerationRef.current !== scheduledGen) return
        if (historyRef.current && savedLayoutRev !== undefined) {
          historyRef.current.markLayoutSaved(savedLayoutRev)
        }
        setLayoutSaving(false)
        setRevisionTick(t => t + 1)
      }).catch(error => {
        if (!mountedRef.current || loadGenerationRef.current !== scheduledGen) return
        setLayoutSaving(false)
        setSaveError(error instanceof Error ? error.message : 'Could not save Data Flow layout sidecar.')
      })
    }, 350)
  }, [durableStore, packageGraph.packageId, resolvedTaskId, taskMeta?.taskRefId, ssisStudio, mergeTaskLayoutIntoSidecar, readAuthoritativeSidecar])

  const pruneSelectionForModelRef = useRef<(nextModel: DataFlowModelState) => void>(() => {})

  const saveTaskSession = useCallback((targetTaskId: string): Promise<boolean> => {
    if (durableStore) {
      return durableStore.saveDataFlowTask(packageGraph.packageId, targetTaskId).then(ok => {
        if (mountedRef.current) {
          const liveSess = taskSessionsRef.current.get(targetTaskId)
          if (liveSess && targetTaskId === currentSessionTaskIdRef.current) {
            setTaskMeta(liveSess.taskMeta)
            setModel(liveSess.history.current)
            pruneSelectionForModelRef.current(liveSess.history.current)
            setTracesByLineageId(liveSess.tracesByLineageId)
            setDiagnostics(liveSess.diagnostics)
          }
          syncDirtyRegistrations()
          setRevisionTick(t => t + 1)
        }
        return ok
      })
    }
    const sess = taskSessionsRef.current.get(targetTaskId)
    if (!sess) return Promise.resolve(true)
    const hist = sess.history
    const requestedLogicalRev = hist.logicalRevision
    const requestedLayoutRev = hist.layoutRevision

    // C-10: Deduplicate rapid double Ctrl+S / concurrent saves targeting the exact same revision.
    const existing = inFlightTaskSaveRef.current.get(targetTaskId)
    if (existing && existing.logicalRev === requestedLogicalRev && existing.layoutRev === requestedLayoutRev) {
      return existing.promise
    }

    // C-10: Serialize all Data Flow saves for this package so two tasks never race on the same .dtsx file.
    const runSave = async (): Promise<boolean> => {
      const liveSess = taskSessionsRef.current.get(targetTaskId)
      if (!liveSess) return true
      const liveHist = liveSess.history
      if (targetTaskId === currentSessionTaskIdRef.current) {
        if (layoutTimerRef.current) {
          clearTimeout(layoutTimerRef.current)
          layoutTimerRef.current = null
        }
        pendingLayoutRef.current = null
      }
      const cur = liveHist.current
      const savedLogicalRev = liveHist.logicalRevision
      const savedLayoutRev = liveHist.layoutRevision
      if (mountedRef.current) {
        setSaving(true)
        setSaveError('')
      }
      try {
        // If this Data Flow task was newly added in Control Flow and hasn't been written to .dtsx yet, save package XML first!
        if ((liveSess.unsavedNewTask || packageDirtyRef.current) && onEnsurePackageSavedRef.current) {
          const pkgSaved = await onEnsurePackageSavedRef.current()
          if (!pkgSaved) {
            if (mountedRef.current) setSaving(false)
            return false
          }
        }
        const auth = readAuthoritativeSidecar()
        const updated = await ssisStudio.saveDataFlow({
          packageId: packageGraph.packageId,
          taskId: targetTaskId,
          components: toComponentEdits(cur.components),
          paths: toPathEdits(cur.paths),
          taskLayout: cur.layout,
          cleanGitMode: !auth.seededFromDesignTime,
          ...(liveSess.fileSha256 ? { baseSha256: liveSess.fileSha256 } : {})
        })
        if (!mountedRef.current) return true
        liveSess.unsavedNewTask = false
        liveSess.fileSha256 = updated.dataFlow.fileSha256
        if (updated.dataFlow.taskRefId) {
          liveSess.taskMeta = {
            taskId: updated.dataFlow.taskId || liveSess.taskMeta.taskId,
            taskName: updated.dataFlow.taskName || liveSess.taskMeta.taskName,
            taskRefId: updated.dataFlow.taskRefId
          }
        }
        const layoutKey = updated.dataFlow.taskRefId || targetTaskId
        mergeTaskLayoutIntoSidecar(layoutKey, updated.dataFlow.taskLayout, updated.dataFlow.layout.seededFromDesignTime)
        liveHist.markLogicalSaved(savedLogicalRev)
        liveHist.markLayoutSaved(savedLayoutRev)
        const rekey = liveHist.adoptSavedIds(cur.components, updated.dataFlow.components)
        if (rekey) {
          liveSess.selectedComponents = rekeyedIds(liveSess.selectedComponents, rekey)
          ssisDocuments.properties.followComponentIds(packageGraph.packageId, targetTaskId, rekey)
          followSavedIds(targetTaskId, rekey)
        }
        // H-14: Sync backend-canonicalized components/paths/lineage/diagnostics back into DataFlowHistory & model
        // ONLY when no newer logical edits landed while saveDataFlow was in flight.
        if (liveHist.logicalRevision === savedLogicalRev) {
          liveHist.replaceCanonicalModelInPlace({
            components: updated.dataFlow.components,
            paths: updated.dataFlow.paths,
            tracesByLineageId: updated.dataFlow.tracesByLineageId,
            diagnostics: updated.dataFlow.diagnostics
          })
          if (targetTaskId === currentSessionTaskIdRef.current) setTaskMeta(liveSess.taskMeta)
        }
        liveSess.tracesByLineageId = liveHist.current.tracesByLineageId ?? {}
        liveSess.diagnostics = liveHist.current.diagnostics ?? []
        onDataFlowSaved?.(targetTaskId, updated.dataFlow.taskRefId || liveSess.taskMeta.taskRefId, updated.dataFlow.components.length)
        if (targetTaskId === currentSessionTaskIdRef.current) {
          setModel(liveHist.current)
          pruneSelectionForModelRef.current(liveHist.current)
          setTracesByLineageId(liveSess.tracesByLineageId)
          setDiagnostics(liveSess.diagnostics)
        }
        syncDirtyRegistrations()
        setSaving(false)
        setRevisionTick(t => t + 1)
        return true
      } catch (error) {
        if (mountedRef.current) {
          setSaving(false)
          setSaveError(saveFailureText(error, 'Could not save Data Flow pipeline.'))
        }
        return false
      }
    }

    const chained = saveChainRef.current.then(runSave, runSave)
    const entry = { logicalRev: requestedLogicalRev, layoutRev: requestedLayoutRev, promise: chained }
    inFlightTaskSaveRef.current.set(targetTaskId, entry)
    saveChainRef.current = chained.then(() => undefined, () => undefined)
    void chained.finally(() => {
      if (inFlightTaskSaveRef.current.get(targetTaskId) === entry) {
        inFlightTaskSaveRef.current.delete(targetTaskId)
      }
    })
    return chained
  }, [durableStore, followSavedIds, packageGraph.packageId, ssisDocuments, ssisStudio, readAuthoritativeSidecar, mergeTaskLayoutIntoSidecar, syncDirtyRegistrations])

  saveTaskSessionRef.current = saveTaskSession

  const flushAllDirtySessions = useCallback(async (): Promise<boolean> => {
    if (durableStore) {
      return durableStore.flushAllDirtyDataFlows(packageGraph.packageId)
    }
    const dirtyTaskIds: string[] = []
    for (const [tid, sess] of taskSessionsRef.current.entries()) {
      if (sess.history.isLogicalDirty) dirtyTaskIds.push(tid)
    }
    for (const tid of dirtyTaskIds) {
      const ok = await saveTaskSession(tid)
      if (!ok) return false
    }
    return true
  }, [durableStore, packageGraph.packageId, saveTaskSession])

  useEffect(() => {
    if (!flushDirtySessionsRef) return
    flushDirtySessionsRef.current = flushAllDirtySessions
    return () => {
      if (flushDirtySessionsRef.current === flushAllDirtySessions) {
        flushDirtySessionsRef.current = null
      }
    }
  }, [flushDirtySessionsRef, flushAllDirtySessions])

  const saveLogicalDataFlow = useCallback(async (): Promise<boolean> => {
    if (!resolvedTaskId) return true
    return saveTaskSession(resolvedTaskId)
  }, [resolvedTaskId, saveTaskSession])

  const isLogicalDirty = historyRef.current?.isLogicalDirty ?? false

  const pruneSelectionForModel = useCallback((nextModel: DataFlowModelState, before: DataFlowModelState = nextModel) => {
    const validCompIds = new Set(nextModel.components.map(c => c.id))
    const validPathIds = new Set(nextModel.paths.map(p => p.id))
    setSelectedComponents(prev => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (validCompIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
    setSelectedPaths(prev => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (validPathIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
    setActiveLineageId(id => followLineageId(before, nextModel, id))
  }, [])
  pruneSelectionForModelRef.current = pruneSelectionForModel

  const commitMutation = useCallback((
    kind: 'logical' | 'layout',
    transform: (cur: DataFlowModelState) => DataFlowModelState,
    options?: { readonly preservePropagationPlan?: boolean; readonly targetTaskId?: string }
  ) => {
    if (refuseEdit()) return
    const activeTaskId = currentSessionTaskIdRef.current
    const targetTaskId = options?.targetTaskId
    if (targetTaskId && targetTaskId !== activeTaskId) {
      const targetSess = taskSessionsRef.current.get(targetTaskId)
      if (!targetSess) return
      const prev = targetSess.history.current
      const next = transform(prev)
      if (
        next === prev
        || (next.components === prev.components && next.paths === prev.paths && next.layout === prev.layout)
      ) {
        return
      }
      if (kind === 'logical') {
        targetSess.history.pushLogical(next)
        if (!options?.preservePropagationPlan) {
          targetSess.propagationPlan = null
          targetSess.propagationPrevCols = []
        }
        targetSess.activeLineageId = followLineageId(prev, next, targetSess.activeLineageId)
        if (next.tracesByLineageId !== undefined) targetSess.tracesByLineageId = next.tracesByLineageId
        if (next.diagnostics !== undefined) targetSess.diagnostics = next.diagnostics
        if (next.layout !== prev.layout) {
          const layoutKey = targetSess.taskMeta.taskRefId || targetTaskId
          if (durableStore) {
            durableStore.scheduleDataFlowLayoutSave(packageGraph.packageId, layoutKey, next.layout, { taskId: targetTaskId })
          } else {
            mergeTaskLayoutIntoSidecar(layoutKey, next.layout)
          }
        }
        syncDirtyRegistrations()
      } else {
        targetSess.history.pushLayout(next)
      }
      return
    }
    const hist = historyRef.current
    if (!hist) return
    const prev = hist.current
    const next = transform(prev)
    if (
      next === prev
      || (next.components === prev.components && next.paths === prev.paths && next.layout === prev.layout)
    ) {
      return
    }
    if (kind === 'logical') {
      hist.pushLogical(next)
      // P1-18: Invalidate stale propagationPlan on logical edits and keep traces/diagnostics in sync.
      if (!options?.preservePropagationPlan) {
        setPropagationPlan(null)
        setPropagationDrawerOpen(false)
        setPropagationError('')
        propagationPrevColsRef.current = []
      }
      if (next.tracesByLineageId !== undefined) {
        setTracesByLineageId(next.tracesByLineageId)
        setActiveLineageId(id => followLineageId(prev, next, id))
      }
      if (next.diagnostics !== undefined) {
        setDiagnostics(next.diagnostics)
      }
      const sess = activeTaskId ? taskSessionsRef.current.get(activeTaskId) : undefined
      if (sess) {
        sess.activeLineageId = followLineageId(prev, next, sess.activeLineageId)
        if (next.tracesByLineageId !== undefined) sess.tracesByLineageId = next.tracesByLineageId
        if (next.diagnostics !== undefined) sess.diagnostics = next.diagnostics
      }
      if (next.layout !== prev.layout) {
        scheduleLayoutSave(next.layout)
      }
      syncDirtyRegistrations()
    } else {
      hist.pushLayout(next)
      scheduleLayoutSave(next.layout)
    }
    setModel(next)
    setRevisionTick(t => t + 1)
  }, [durableStore, mergeTaskLayoutIntoSidecar, packageGraph.packageId, scheduleLayoutSave, syncDirtyRegistrations, refuseEdit])

  const handleUndo = useCallback(() => {
    const hist = historyRef.current
    if (!hist?.canUndo || refuseEdit()) return
    const before = hist.current, beforeLayout = before.layout
    const prev = hist.undo()
    if (!prev) return
    setRenamingCompId(null)
    setModel(prev)
    setTracesByLineageId(prev.tracesByLineageId ?? {})
    setDiagnostics(prev.diagnostics ?? [])
    pruneSelectionForModel(prev, before)
    setPropagationPlan(null)
    setPropagationDrawerOpen(false)
    setPropagationError('')
    propagationPrevColsRef.current = []
    syncDirtyRegistrations()
    setRevisionTick(t => t + 1)
    // P1-48: Cancel pending debounced layout write if Undo returns to clean layout revision!
    if (!hist.isLayoutDirty) {
      if (durableStore) durableStore.cancelPendingDataFlowLayout(packageGraph.packageId)
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
      }
      pendingLayoutRef.current = null
    } else if (prev.layout !== beforeLayout) {
      scheduleLayoutSave(prev.layout)
    }
  }, [durableStore, packageGraph.packageId, scheduleLayoutSave, pruneSelectionForModel, syncDirtyRegistrations])

  const handleRedo = useCallback(() => {
    const hist = historyRef.current
    if (!hist?.canRedo || refuseEdit()) return
    const before = hist.current, beforeLayout = before.layout
    const next = hist.redo()
    if (!next) return
    setRenamingCompId(null)
    setModel(next)
    setTracesByLineageId(next.tracesByLineageId ?? {})
    setDiagnostics(next.diagnostics ?? [])
    pruneSelectionForModel(next, before)
    setPropagationPlan(null)
    setPropagationDrawerOpen(false)
    setPropagationError('')
    propagationPrevColsRef.current = []
    syncDirtyRegistrations()
    setRevisionTick(t => t + 1)
    if (!hist.isLayoutDirty) {
      if (durableStore) durableStore.cancelPendingDataFlowLayout(packageGraph.packageId)
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
      }
      pendingLayoutRef.current = null
    } else if (next.layout !== beforeLayout) {
      scheduleLayoutSave(next.layout)
    }
  }, [durableStore, packageGraph.packageId, scheduleLayoutSave, pruneSelectionForModel, syncDirtyRegistrations])

  /** Selects components, such as those just added to the canvas, and brings them into view once the scene has them. */
  const selectAdded = useCallback((ids: readonly string[]) => {
    setSelectedComponents(new Set(ids))
    setSelectedPaths(new Set())
    pendingRevealRef.current = { ids }
  }, [])

  const handleDropToolboxItem = useCallback((kind: SsisDataFlowComponentKind, position: Point) => {
    if (!taskMeta || refuseEdit()) return
    if (kind === 'ScriptComponent') {
      setPendingScriptDrop({ position })
      return
    }
    let createdId = ''
    commitMutation('logical', cur => {
      const res = addDataFlowComponentFromToolbox(cur, kind, position, taskMeta.taskRefId)
      createdId = res.created.id
      return res.state
    })
    if (createdId) selectAdded([createdId])
  }, [taskMeta, commitMutation, selectAdded, refuseEdit])

  const handleDropExtensionComponent = useCallback((extension: SsisExtensionComponentView, position: Point) => {
    if (!taskMeta) return
    let createdId = ''
    commitMutation('logical', cur => {
      const res = addDataFlowExtensionFromToolbox(cur, extension, position, taskMeta.taskRefId)
      createdId = res.created.id
      return res.state
    })
    if (createdId) selectAdded([createdId])
  }, [taskMeta, commitMutation, selectAdded])

  const computeNextToolboxPos = useCallback((): Point => {
    const eng = engineRef.current
    if (eng) {
      const cam = eng.getCamera()
      const vp = eng.getViewportSize()
      const jitter = ((model?.components.length ?? 0) % 5) * 20
      return {
        x: Math.round((vp.width / 2 - cam.x) / cam.scale - 123 + jitter),
        y: Math.round((vp.height / 2 - cam.y) / cam.scale - 40 + jitter)
      }
    }
    return { x: 160, y: 120 }
  }, [model?.components.length])

  const handleInsertFromToolbox = useCallback((kind: SsisDataFlowComponentKind) => {
    handleDropToolboxItem(kind, computeNextToolboxPos())
  }, [computeNextToolboxPos, handleDropToolboxItem])

  const handleInsertExtensionFromToolbox = useCallback((extension: SsisExtensionComponentView) => {
    handleDropExtensionComponent(extension, computeNextToolboxPos())
  }, [computeNextToolboxPos, handleDropExtensionComponent])

  const extensionIconIndex = useMemo(
    () => buildExtensionIconIndex(extensions),
    [extensions]
  )
  const resolveComponentIcon = useCallback(
    (comp: SsisDataFlowComponentDto) => resolveExtensionComponentIcon(extensionIconIndex, comp),
    [extensionIconIndex]
  )

  // Lazy non-blocking scan of installed SSIS extensions when opening Data Flow on a Trusted Windows workspace
  // (re-scans if active project targets a different SQL Server version band).
  const ownerProjectTargetVersion = ownerProject?.targetServerVersion
  const expectedExtensionsTargetKey = useMemo(
    () => (ownerProjectTargetVersion
      ? `version:${ownerProjectTargetVersion}`
      : packageGraph.projectId
        ? `project:${packageGraph.projectId}`
        : 'default'),
    [ownerProjectTargetVersion, packageGraph.projectId]
  )
  const autoScannedTargetKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (platform !== 'win32' || !hostSupported || !workspaceTrusted) return
    if (autoScannedTargetKeyRef.current === expectedExtensionsTargetKey) return
    if (extensions !== null && extensionsTargetKey === expectedExtensionsTargetKey) {
      autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
      return
    }
    autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
    void ssisStudio.listExtensions(packageGraph.projectId ? { projectId: packageGraph.projectId } : undefined).catch(() => {})
  }, [
    platform,
    hostSupported,
    workspaceTrusted,
    extensions,
    extensionsTargetKey,
    expectedExtensionsTargetKey,
    ssisStudio,
    packageGraph.projectId
  ])

  const handleScanExtensions = useCallback((forceRefresh = false) => {
    void ssisStudio.listExtensions({
      ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {})
    }).catch(() => {})
  }, [ssisStudio, packageGraph.projectId])

  const handleCommitDrag = useCallback((dx: number, dy: number, draggedIds?: ReadonlySet<string>) => {
    const ids = draggedIds && draggedIds.size > 0 ? draggedIds : selectedComponents
    if (ids.size === 0 || (dx === 0 && dy === 0)) return
    commitMutation('layout', cur => {
      const next = { ...cur, layout: moveComponentsLayoutOnly(cur.components, cur.paths, cur.layout, ids, dx, dy) }
      // A drag gives way to the components it is dropped on. A nudge from the keyboard goes where it is told.
      return draggedIds?.size ? settleDroppedComponents(cur, next, ids) : next
    })
  }, [selectedComponents, commitMutation])

  const handleConnectPath = useCallback((fromComponentId: string, isErrorOutput: boolean, toComponentId: string) => {
    if (!taskMeta) return
    let createdId: string | undefined
    commitMutation('logical', cur => {
      const res = addDataFlowPath(cur, fromComponentId, isErrorOutput, toComponentId, taskMeta.taskRefId)
      createdId = res.created?.id
      return res.state
    })
    if (createdId) {
      setSelectedComponents(new Set())
      setSelectedPaths(new Set([createdId]))
    }
  }, [taskMeta, commitMutation])

  const handleDeleteSelection = useCallback((targetNodeId?: string, targetPathId?: string) => {
    let comps = selectedComponents
    let paths = selectedPaths
    if (targetNodeId) {
      if (!(selectedComponents.size > 1 && selectedComponents.has(targetNodeId))) {
        comps = new Set([targetNodeId])
        paths = new Set()
      }
    } else if (targetPathId) {
      if (!(selectedPaths.size > 1 && selectedPaths.has(targetPathId))) {
        comps = new Set()
        paths = new Set([targetPathId])
      }
    }
    if (comps.size === 0 && paths.size === 0 || refuseEdit()) return
    setRenamingCompId(null)
    commitMutation('logical', cur => deleteDataFlowSelection(cur, comps, paths))
    setSelectedComponents(prev => {
      const next = new Set(prev)
      for (const id of comps) next.delete(id)
      return next
    })
    setSelectedPaths(prev => {
      const next = new Set(prev)
      for (const id of paths) next.delete(id)
      return next
    })
  }, [selectedComponents, selectedPaths, commitMutation, refuseEdit])

  const handleSelectAll = useCallback(() => {
    if (!model) return
    setSelectedComponents(new Set(model.components.map(c => c.id)))
    setSelectedPaths(new Set())
  }, [model])

  const handleSelectBeside = useCallback((step: 1 | -1) => {
    const id = itemBeside(latestRef.current.scene.components, selectedComponents, step)
    if (id) selectAdded([id])
  }, [selectedComponents, selectAdded])

  /** The arrow key that is down selected the first component, so holding it does not move that. */
  const pressSelectedRef = useRef(false)
  const handleNudge = useCallback((dx: number, dy: number, repeat?: boolean) => {
    if (repeat && pressSelectedRef.current) return
    pressSelectedRef.current = selectedComponents.size === 0 && selectedPaths.size === 0
    if (pressSelectedRef.current) handleSelectBeside(1)
    else handleCommitDrag(dx, dy)
  }, [selectedComponents, selectedPaths, handleCommitDrag, handleSelectBeside])

  const handleAutoLayout = useCallback(() => {
    if (refuseEdit()) return
    commitMutation('layout', cur => ({
      ...cur,
      layout: autoLayoutDataFlowOnly(cur.components, cur.paths, cur.layout)
    }))
    const eng = engineRef.current
    if (eng && eng.isReady()) {
      requestAnimationFrame(() => engineRef.current?.zoomToFit())
    } else {
      pendingZoomToFitRef.current = true
    }
  }, [commitMutation, refuseEdit])

  const startRename = useCallback((targetCompId?: string) => {
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    if (!id || !model) return
    const comp = model.components.find(c => c.id === id)
    if (!comp || refuseEdit()) return
    setSelectedComponents(new Set([comp.id]))
    setSelectedPaths(new Set())
    setRenamingCompId(comp.id)
  }, [selectedComponents, model, refuseEdit])

  const commitRename = useCallback((compId: string, nextName: string): boolean => {
    const trimmed = nextName.trim()
    if (trimmed && refuseEdit()) return false
    if (trimmed) {
      commitMutation('logical', cur => renameDataFlowComponent(cur, compId, trimmed))
    }
    setRenamingCompId(null)
    return true
  }, [commitMutation, refuseEdit])

  const cancelRename = useCallback(() => {
    setRenamingCompId(null)
  }, [])

  const handleAttachDataViewer = useCallback((targetPathId?: string) => {
    if (!model || !taskMeta) return
    const pathId = targetPathId ?? (selectedPaths.size === 1 ? [...selectedPaths][0] : undefined)
    if (!pathId) return
    const path = model.paths.find(p => p.id === pathId || p.refId === pathId)
    if (!path) return
    const canonicalPathId = path.refId || path.id
    const viewerId = buildDataViewerId(taskMeta.taskId, canonicalPathId)
    ssisStudio.toggleAttachedDataViewer(packageGraph.packageId, {
      viewerId,
      taskId: taskMeta.taskId,
      pathId: canonicalPathId,
      pathName: path.name || canonicalPathId,
      ...(path.startId ? { startId: path.startId } : {}),
      ...(path.endId ? { endId: path.endId } : {})
    })
  }, [model, taskMeta, selectedPaths, ssisStudio, packageGraph.packageId])

  /** The Data Flow task whose component the editor shows; the user may switch to another task meanwhile. */
  const editorTaskIdRef = useRef<string | undefined>(undefined)
  /** The component the editor was opened on: its key among the open editors, and the component as it is now. */
  const editedComponentRef = useRef<{ readonly key: string; live(): SsisDataFlowComponentDto | undefined } | null>(null)
  const runEditorRequestRef = useRef<(request: ComponentEditorRequest) => void>(() => {})
  const leaveEditor = useEditorHandover<ComponentEditorRequest>(ssisStudio, packageGraph.packageId, dataFlowEditorKinds, request => runEditorRequestRef.current(request))

  /**
   * Finds components again. Renaming the Data Flow Task gives its components other ids, and so does saving a renamed component, as an
   * Apply that links a shared script does.
   */
  const followComponents = useCallback((comps: readonly SsisDataFlowComponentDto[], owningTaskId = currentSessionTaskIdRef.current ?? undefined, opened = historyRef.current) => {
    const owningSession = () => owningTaskId ? taskSessionsRef.current.get(owningTaskId) : undefined
    let known = { identities: new Map(comps.map(comp => [comp.id, opened?.identityOf(comp.id)])), history: opened, session: owningSession() }
    /** The component as it is now, by the id it had then. */
    return (askedId: string): SsisDataFlowComponentDto | undefined => {
      const session = owningSession()
      const history = owningTaskId ? session?.history : historyRef.current
      if (!history) return undefined
      // Read again from the file, the Data Flow has a history of its own, where only the id says which component it is.
      if (history !== known.history) {
        const identities = new Map([...known.identities].map(([then, identity]) => {
          const id = known.history ? identity && known.history.packageId(identity) : then
          return [then, id === undefined ? undefined : history.identityOf(remapTaskRefId(id, known.session?.taskMeta.taskRefId ?? '', session?.taskMeta.taskRefId ?? ''))]
        }))
        known = { identities, history, session }
      }
      const identity = known.identities.get(askedId)
      return identity && history.componentOf(identity)
    }
  }, [])
  const followComponent = useCallback((comp: SsisDataFlowComponentDto) => {
    const follow = followComponents([comp])
    return () => follow(comp.id)
  }, [followComponents])

  const openComponentEditor = useCallback((targetCompId?: string, forceGeneric = false) => {
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    const liveModel = historyRef.current?.current ?? model
    if (!id || !liveModel) return
    const comp = liveModel.components.find(c => c.id === id)
    if (!comp) return
    const key = `comp:${comp.id || comp.refId}`
    const edited = editedComponentRef.current, isOpen = edited?.live()?.id === comp.id
    const owningTaskId = currentSessionTaskIdRef.current ?? undefined
    const taskRefIdNow = () => (owningTaskId && taskSessionsRef.current.get(owningTaskId)?.taskMeta.taskRefId) || ''
    const historyNow = () => owningTaskId ? taskSessionsRef.current.get(owningTaskId)?.history : historyRef.current
    // The Data Flow whose RefIds the form names everything by, until the form follows its component. The other components too,
    // as it names their columns.
    let shown = { id: comp.id, taskRefId: taskRefIdNow(), components: liveModel.components, follow: followComponents(liveModel.components) }
    const live = () => shown.follow(shown.id)
    // The editor of a deleted component is not the one of a new component that has its id.
    if (refuseEdit() || !leaveEditor({ kind: 'component', live, forceGeneric }, forceGeneric ? undefined : isOpen ? edited?.key : edited?.key === key ? undefined : key)) return
    editorTaskIdRef.current = owningTaskId
    /** Gives what the form names the RefIds of now, after renames of the Data Flow Task and of components. */
    const renamer = () => {
      const { taskRefId, components, follow } = shown, taskRefIdNew = taskRefIdNow() || taskRefId
      const rename = refIdRenamer(components.map(item => {
        const before = remapTaskRefId(item.refId, taskRefId, taskRefIdNew)
        return [before, follow(item.id)?.refId || before]
      }))
      return (item: SsisDataFlowComponentDto) => withRenamedReferences(rekeyDataFlowComponentForTaskRename(item, taskRefId, taskRefIdNew), rename)
    }
    editedComponentRef.current = { key, live }
    let base = comp
    const upstream = collectUpstreamColumns(liveModel.components, liveModel.paths, comp.id)
    setEditorTarget(last => ({
      kind: 'component',
      opening: nextOpening(last),
      component: comp,
      destinationTarget: historyNow()?.identityOf(comp.id).destinationTarget,
      upstreamColumns: upstream,
      forceGeneric,
      current: () => {
        const component = live(), history = historyNow()
        if (!component || !history) return undefined
        return {
          component,
          destinationTarget: history.identityOf(component.id).destinationTarget,
          upstreamColumns: collectUpstreamColumns(history.current.components, history.current.paths, component.id)
        }
      },
      onFollow: () => {
        const item = live(), history = historyNow()
        if (!item || !history) return
        base = item
        const { components } = history.current
        shown = { id: item.id, taskRefId: taskRefIdNow(), components, follow: followComponents(components, owningTaskId, history) }
      },
      nameProblem: name => {
        const item = live()
        // The name it was opened with changes nothing, whatever the canvas calls it now.
        if (!item || name.trim() === base.name.trim()) return null
        return componentNameProblem(historyNow()?.current.components ?? [], item, name)
      },
      onApply: (updated, opened) => {
        const item = live()
        if (!item) return owningTaskId && !taskSessionsRef.current.has(owningTaskId) && dataFlowTasksRef.current.some(task => task.id === owningTaskId) ? 'notLoaded' : false
        const renamed = renamer(), change = { base: renamed(base), opened: renamed(opened), updated: renamed(updated) }
        commitMutation('logical', cur => replaceDataFlowComponent(cur, mergeComponentEdit(item, change)), owningTaskId ? { targetTaskId: owningTaskId } : undefined)
        base = updated
        return true
      }
    }))
  }, [selectedComponents, model, commitMutation, followComponents, leaveEditor, refuseEdit])

  // Undoing the deletion of a Data Flow Task, or reading the package again, brings back only the Data Flow on screen.
  const componentEditorOpen = editorTarget?.kind === 'component'
  useEffect(() => {
    const taskId = editorTaskIdRef.current
    if (!componentEditorOpen || !taskId || taskId === resolvedTaskId || taskSessionsRef.current.has(taskId) || !dataFlowTasks.some(task => task.id === taskId)) return
    let cancelled = false
    void withoutLink(async () => {
      const loaded = await ssisStudio.loadDataFlow({ packageId: packageGraph.packageId, taskId })
      if (cancelled || taskSessionsRef.current.has(taskId)) return
      openLoadedGraph(loaded)
      leaveGoneTarget(taskId, loaded)
    }).catch(() => { /* Applying says that the Data Flow is not loaded, and showing it says why. */ })
    return () => { cancelled = true }
  }, [componentEditorOpen, dataFlowTasks, leaveGoneTarget, openLoadedGraph, packageGraph.packageId, packageReloadSeq, resolvedTaskId, ssisStudio, withoutLink])

  // Promoting takes the editor's place, with the component as it is once the editor's changes are applied or dropped.
  const promoteScript = useCallback((comp: SsisDataFlowComponentDto) => {
    if (refuseEdit() || !leaveEditor({ kind: 'promote', comp, live: followComponent(comp) })) return
    setEditorTarget(null)
    setPromoteScriptComp(historyRef.current?.current.components.find(item => item.id === comp.id) ?? comp)
  }, [followComponent, leaveEditor, refuseEdit])
  runEditorRequestRef.current = request => {
    const comp = request.live()
    if (request.kind === 'promote') promoteScript(comp ?? request.comp)
    else if (!comp) return
    else if (request.kind === 'component') openComponentEditor(comp.id, request.forceGeneric)
    else if (request.kind === 'editScript') editScriptOf(comp.id)
    else void handleDetachScriptComp(comp.id, { saveFirst: true, askedId: request.askedId })
  }

  const handleConfirmScriptComponentType = useCallback((result: SelectScriptComponentTypeResult) => {
    if (refuseEdit()) return
    const pending = pendingScriptDrop
    setPendingScriptDrop(null)
    if (!pending || !taskMeta) return
    let createdComp: SsisDataFlowComponentDto | null = null
    commitMutation('logical', cur => {
      const res = addDataFlowComponentFromToolbox(cur, 'ScriptComponent', pending.position, taskMeta.taskRefId, {
        scriptRole: result.role,
        nameOverride: result.name
      })
      createdComp = res.created
      return res.state
    })
    if (createdComp) {
      const createdId = (createdComp as SsisDataFlowComponentDto).id
      initialTierByCompRef.current.set(createdId, result.tier)
      selectAdded([createdId])
      if (result.openEditor) {
        openComponentEditor(createdId)
      }
    }
  }, [pendingScriptDrop, taskMeta, commitMutation, selectAdded, openComponentEditor, refuseEdit])

  // Load package variables & project parameters whenever a ScriptComponent editor modal opens.
  const editingScriptCompId = editorTarget?.kind === 'component' && editorTarget.component.kind === 'ScriptComponent'
    ? editorTarget.component.id
    : null
  useEffect(() => {
    if (!editingScriptCompId) return
    let cancelled = false
    void ssisStudio.getPackageVariables(packageGraph.projectId, packageGraph.packageId).catch(() => null).then(pkgVars => {
      if (cancelled || !mountedRef.current || !pkgVars) return
      setAvailableScriptVariables(packageVariableOptions(pkgVars))
    })
    return () => { cancelled = true }
  }, [editingScriptCompId, packageGraph.projectId, packageGraph.packageId, ssisStudio])

  // Transactional Edit Script flow for Data Flow Script Component.
  const handleEditScriptComponent = useCallback((
    targetCompId?: string,
    opts?: SsisEditScriptRequest,
    options?: { readonly throwOnError?: boolean; /** The Data Flow of the component, when it may not be the one shown. */ readonly taskId?: string | undefined }
  ): Promise<void> => withoutLink(async () => {
    const taskId = options?.taskId ?? currentSessionTaskIdRef.current
    const history = () => taskId ? taskSessionsRef.current.get(taskId)?.history : undefined
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    const comp = id ? history()?.current.components.find(c => c.id === id) : undefined
    if (!taskId || !comp || comp.kind !== 'ScriptComponent') {
      if (options?.throwOnError) throw new Error('This component is not on the canvas any more, or its Data Flow is not loaded. Show it there to open the script.')
      return
    }
    setSaveError('')
    try {
      if (packageDirtyRef.current && onEnsurePackageSavedRef.current) {
        const pkgOk = await onEnsurePackageSavedRef.current()
        if (!pkgOk) {
          const msg = 'Could not save package changes before opening Script Editor.'
          if (options?.throwOnError) throw new Error(msg)
          return
        }
      }
      if (history()?.isLogicalDirty) {
        const dfOk = await saveTaskSession(taskId)
        if (!dfOk) {
          const msg = 'Could not save Data Flow changes before opening Script Editor. Fix the save error and try again.'
          if (options?.throwOnError) throw new Error(msg)
          return
        }
      }
      if (!mountedRef.current) return
      const canonicalComp = findSavedComponent(history()?.current.components ?? [], comp) ?? comp
      const targetId = canonicalComp.refId || canonicalComp.id
      const chosenTier = opts?.tier ?? initialTierByCompRef.current.get(comp.id)
      const ext = await ssisStudio.ensureScriptExternalized({
        ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
        packageId: packageGraph.packageId,
        targetId,
        role: opts?.role ?? canonicalComp.role,
        ...(chosenTier ? { tier: chosenTier } : {}),
        ...(opts?.initialPackages ? { initialPackages: [...opts.initialPackages] } : {}),
        ...(opts?.initialSharedLibraries ? { initialSharedLibraries: [...opts.initialSharedLibraries] } : {}),
        cleanGitMode: !readAuthoritativeSidecar().seededFromDesignTime
      })
      initialTierByCompRef.current.delete(comp.id)
      initialTierByCompRef.current.delete(canonicalComp.id)
      if (!mountedRef.current) return
      await ssisDocuments.openScript({
        ...(solutionId ? { solutionId } : {}),
        ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
        packageId: packageGraph.packageId,
        sourcePath: ext.sourcePath,
        scriptName: canonicalComp.name,
        packageName: packageGraph.packageName,
        targetId,
        kind: 'scriptComponent'
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not open Script Editor for this Script Component.'
      if (mountedRef.current) setSaveError(msg)
      if (options?.throwOnError) throw (error instanceof Error ? error : new Error(msg))
    }
  }), [withoutLink, selectedComponents, saveTaskSession, ssisStudio, ssisDocuments, solutionId, packageGraph.projectId, packageGraph.packageId, packageGraph.packageName, readAuthoritativeSidecar])

  // Opening the script may write the package, so an editor open on the component before that would undo it.
  const editScriptOf = useCallback((targetCompId?: string) => {
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    const comp = (historyRef.current?.current ?? model)?.components.find(c => c.id === id)
    if (comp?.kind !== 'ScriptComponent' || refuseEdit() || !leaveEditor({ kind: 'editScript', askedId: comp.id, live: followComponent(comp) })) return
    setEditorTarget(null)
    void handleEditScriptComponent(comp.id)
  }, [model, selectedComponents, followComponent, leaveEditor, handleEditScriptComponent, refuseEdit])

  /** Links the script in the component that the open editor shows. The user may have switched to another Data Flow meanwhile. */
  const handleLinkSharedScriptComponent = useCallback((sharedSourcePath: string, isOpen: () => boolean): Promise<SsisDataFlowComponentDto> => {
    const { packageId, projectId } = packageGraph, taskId = editorTaskIdRef.current, edited = editedComponentRef.current
    return packageLinks.run(packageId, async () => {
      // Nothing is saved for a component that is not there to take the script, and nothing is linked once its editor was closed.
      const component = (): SsisDataFlowComponentDto => {
        if (!isOpen()) throw new Error('The editor was closed before the script was linked.')
        const item = edited?.live()
        if (item) return item
        throw new Error(taskId && !taskSessionsRef.current.has(taskId) && dataFlowTasksRef.current.some(task => task.id === taskId)
          ? 'The Data Flow of this component is not loaded. Show it on the canvas to link the script.'
          : 'This component is no longer on the canvas. Undo its deletion there to link the script.')
      }
      component()
      setSaveError('')
      if (packageDirtyRef.current && onEnsurePackageSavedRef.current && !await onEnsurePackageSavedRef.current()) {
        throw new Error('Could not save package changes before linking shared script.')
      }
      const sess = taskId ? taskSessionsRef.current.get(taskId) : undefined
      if (!taskId || !sess) throw new Error('The Data Flow of this component is not loaded. Show it on the canvas to link the script.')
      if (sess.history.isLogicalDirty && !await saveTaskSession(taskId)) throw new Error('Could not save Data Flow changes before linking shared script.')
      const readFile = () => ssisStudio.loadDataFlow({ packageId, taskId })
      const file = await readFile()
      const live = component(), hist = sess.history, target = hist.identityOf(live.id)!
      const shown = ofOpenTask(file).components, place = shown.findIndex(comp => comp.id === live.id)
      const saved = file.components[place >= 0 ? place : shown.findIndex(comp => comp.refId === live.refId)]
      if (!saved) throw new Error('This component was not found in the saved package, so nothing was linked.')
      await ssisStudio.linkSharedScript({
        ...(projectId ? { projectId } : {}),
        packageId,
        targetId: saved.refId || saved.id,
        sharedSourcePath,
        cleanGitMode: !readAuthoritativeSidecar().seededFromDesignTime
      })
      // The link writes a script project into a component without one, so the canvas and the editor go on from what is in the package now.
      const written = await readFile(), loaded = ofOpenTask(written), linked = written.components.find(comp => comp.refId === saved.refId)
      const outside = await ssisStudio.packageChangedOutside(packageId, sess.fileSha256)
      // Undo does not take the link back.
      if (linked) hist.updateComponentInPlace(target, item => takeLinkedComponentProject(item, linked))
      const layoutBefore = hist.current.layout
      hist.replaceCanonicalModelInPlace({ components: loaded.components, paths: loaded.paths, tracesByLineageId: loaded.tracesByLineageId, diagnostics: loaded.diagnostics })
      const { layout } = hist.current
      if (layout !== layoutBefore) {
        const layoutKey = sess.taskMeta.taskRefId || taskId
        if (durableStore) void durableStore.saveSettledDataFlowLayout(packageId, taskId, layoutKey, layout)
        else if (currentSessionTaskIdRef.current === taskId) scheduleLayoutSave(layout)
        else mergeTaskLayoutIntoSidecar(layoutKey, layout)
      }
      // Earlier states do not have what another program changed, and a save after Undo would remove it.
      if (outside) hist.reset(hist.current)
      sess.tracesByLineageId = loaded.tracesByLineageId
      sess.diagnostics = loaded.diagnostics
      if (loaded.fileSha256) sess.fileSha256 = loaded.fileSha256
      if (durableStore) durableStore.notify(packageId)
      if (currentSessionTaskIdRef.current === taskId) {
        setModel(hist.current)
        setTracesByLineageId(sess.tracesByLineageId)
        setDiagnostics(sess.diagnostics)
      }
      setRevisionTick(t => t + 1)
      // Without a name: the editor applies a new one only after this.
      setRefreshNotice({ kind: 'ok', text: `Linked the Script Component to shared script ${sharedSourcePath}.` })
      return edited?.live() ?? live
    })
  }, [packageLinks, durableStore, mergeTaskLayoutIntoSidecar, ofOpenTask, saveTaskSession, scheduleLayoutSave, ssisStudio, packageGraph, readAuthoritativeSidecar])

  const handleOpenPromoteScriptComp = useCallback((targetCompId?: string) => {
    const liveModel = historyRef.current?.current ?? model
    if (!liveModel) return
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    if (!id) return
    const comp = liveModel.components.find(c => c.id === id)
    if (!comp || comp.kind !== 'ScriptComponent') return
    promoteScript(comp)
  }, [model, selectedComponents, promoteScript])

  const handleOpenLinkSharedForComp = useCallback((targetCompId?: string) => {
    const id = targetCompId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    if (!id) return
    openComponentEditor(id)
  }, [selectedComponents, openComponentEditor])

  const handleViewportChanged = useCallback((nextCam: CanvasCamera) => {
    // M-01: Debounce viewport persistence so 60fps wheel/pan frames never churn sidecar objects or layout timers.
    pendingViewportCameraRef.current = nextCam
    if (viewportDebounceTimerRef.current) clearTimeout(viewportDebounceTimerRef.current)
    const scheduledGen = loadGenerationRef.current
    viewportDebounceTimerRef.current = setTimeout(() => {
      viewportDebounceTimerRef.current = null
      const cam = pendingViewportCameraRef.current
      pendingViewportCameraRef.current = null
      if (!mountedRef.current || !cam || loadGenerationRef.current !== scheduledGen) return
      const hist = historyRef.current
      if (!hist) return
      const vp = { x: Math.round(cam.x), y: Math.round(cam.y), zoom: Math.round(cam.scale * 1000) / 1000 }
      const nextLayout: SsisCanvasLayoutDto = { ...hist.current.layout, viewport: vp }
      hist.replaceLayoutInPlace(nextLayout)
      scheduleLayoutSave(nextLayout)
    }, 160)
  }, [scheduleLayoutSave])

  const handleClickColumnPill = useCallback((componentId: string, lineageId: string) => {
    if (lineageId === '__overflow__') {
      setSelectedComponents(new Set([componentId]))
      setSelectedPaths(new Set())
      raiseLineagePane()
      return
    }
    setActiveLineageId(prev => (prev === lineageId ? null : lineageId))
    raiseLineagePane()
  }, [raiseLineagePane])

  const scene: DataFlowScene = useMemo(() => {
    if (!model) {
      return {
        components: [],
        componentById: new Map(),
        paths: [],
        pathById: new Map(),
        nonErrorOutCountBySource: new Map(),
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        wrapped: false
      }
    }
    return buildDataFlowScene(model.components, model.paths, model.layout, diagnostics)
  }, [model, diagnostics])

  const activeTrace = activeLineageId ? tracesByLineageId[activeLineageId] ?? null : null

  const handleFocusComponent = useCallback((componentId: string) => {
    setSelectedComponents(new Set([componentId]))
    setSelectedPaths(new Set())
    const placed = scene.componentById.get(componentId)
    const eng = engineRef.current
    if (placed && eng) {
      const vp = eng.getViewportSize()
      const cam = eng.getCamera()
      const nextCam: Camera = {
        x: Math.round(vp.width / 2 - (placed.x + placed.width / 2) * cam.scale),
        y: Math.round(vp.height / 2 - (placed.y + placed.height / 2) * cam.scale),
        scale: cam.scale
      }
      eng.setCamera(nextCam, true)
    }
  }, [scene])

  // Explicitly user-triggered Metadata Refresh drawer opener (NEVER auto-invoked on load!)
  const openRefreshDrawer = useCallback((componentId?: string) => {
    const targetId = componentId
      ?? (selectedComponents.size === 1 ? [...selectedComponents][0]! : undefined)
      ?? model?.components[0]?.id
      ?? ''
    const comp = model?.components.find(c => c.id === targetId)
    setRefreshTargetCompId(targetId)
    setRefreshSqlCommand(comp?.sqlCommand ?? '')
    setRefreshTableName(comp?.openRowset ?? '')
    setRefreshFlatFilePath('')
    if (!refreshConnectionId && sqlServerConnections[0]) {
      setRefreshConnectionId(sqlServerConnections[0].id)
    }
    setRefreshNotice(null)
    setRefreshOpen(true)
  }, [selectedComponents, model, refreshConnectionId, sqlServerConnections])

  /** Runs a change of the Data Flow on screen that asks the backend first. Not once another one is shown, or this one was read again. */
  const changeShownDataFlow = useCallback(async (work: (history: DataFlowHistory | null, generation: number) => Promise<void>): Promise<void> => {
    if (refuseEdit()) return
    const history = historyRef.current, generation = loadGenerationRef.current
    await withoutLink(async () => {
      if (mountedRef.current && historyRef.current === history && loadGenerationRef.current === generation) await work(history, generation)
    })
  }, [refuseEdit, withoutLink])

  const handleRunMetadataRefresh = useCallback(() => changeShownDataFlow(async (targetHistory, targetGeneration) => {
    if (!resolvedTaskId || !refreshTargetCompId || !targetHistory?.hasSavedComponent(refreshTargetCompId)) return
    const identity = targetHistory.identityOf(refreshTargetCompId)
    const prevComp = targetHistory.componentOf(identity)
    // Deletion can free the id for another component. A late response belongs only to the
    // unchanged object that requested it, including when propagation planning fails.
    const stillCurrent = () => mountedRef.current && historyRef.current === targetHistory
      && loadGenerationRef.current === targetGeneration && targetHistory.componentOf(identity) === prevComp
    setRefreshBusy(true)
    setRefreshNotice(null)
    setPropagationError('')
    try {
      const previousOutputColumns = captureComponentOutputSnapshot(prevComp)

      const result = await ssisStudio.refreshMetadata({
        packageId: packageGraph.packageId,
        taskId: resolvedTaskId,
        componentId: refreshTargetCompId,
        ...(refreshConnectionId ? { connectionId: refreshConnectionId } : {}),
        ...(refreshSqlCommand.trim() ? { sqlCommand: refreshSqlCommand.trim() } : {}),
        ...(refreshTableName.trim() ? { tableName: refreshTableName.trim() } : {}),
        ...(refreshFlatFilePath.trim() ? { flatFilePath: refreshFlatFilePath.trim() } : {}),
        persistToDisk: false
      })
      if (!stillCurrent()) return
      if (result.ok && result.dataFlow) {
        const refreshed = ofOpenTask(result.dataFlow)
        const refreshedComp = refreshed.components.find(
          c => c.id === result.componentId || c.id === refreshTargetCompId
        )
        const refreshedCompId = refreshedComp?.id ?? (result.componentId || refreshTargetCompId)

        // P1-18: Re-read live `targetHistory.current` post-await so edits made while IPC was in flight are never overwritten!
        const liveNow = targetHistory.current
        let nextComponents = refreshed.components
        let nextPaths = refreshed.paths
        if (liveNow && refreshedComp) {
          nextComponents = liveNow.components.map(c => (c.id === refreshedComp.id ? refreshedComp : c))
          nextPaths = liveNow.paths
        }

        // Compute in-memory downstream schema propagation plan immediately (zero disk writes).
        // Preserve merged unsaved sibling edits even if planSchemaPropagation fails!
        const planInputRev = targetHistory.logicalRevision
        let detectedPlan: SsisSchemaPropagationPlanDto | null = null
        let plannedGraph: SsisDataFlowGraphDto = {
          ...refreshed,
          components: nextComponents,
          paths: nextPaths
        }
        try {
          const planRes = await ssisStudio.planSchemaPropagation({
            packageId: packageGraph.packageId,
            taskId: resolvedTaskId,
            refreshedComponentId: refreshedCompId,
            components: toComponentEdits(nextComponents),
            paths: toPathEdits(nextPaths),
            ...(previousOutputColumns.length > 0 ? { previousOutputColumns } : {})
          })
          if (!stillCurrent()) return
          // Only adopt planRes.dataFlow if no concurrent logical edit occurred while planning; otherwise re-merge onto live current!
          if (targetHistory.logicalRevision === planInputRev) {
            plannedGraph = ofOpenTask(planRes.dataFlow)
            detectedPlan = planRes.plan.totalCount > 0 ? planRes.plan : null
          }
        } catch {
          // The refreshed metadata can still be applied without a propagation plan.
        }

        if (!stillCurrent()) return
        if (targetHistory.logicalRevision !== planInputRev && refreshedComp) {
          const latest = targetHistory.current
          plannedGraph = {
            ...plannedGraph,
            components: latest.components.map(c => c.id === refreshedComp.id ? refreshedComp : c),
            paths: latest.paths
          }
        }
        commitMutation('logical', cur => applyPropagationSnapshotToModel(cur, plannedGraph), { preservePropagationPlan: true })
        propagationPrevColsRef.current = previousOutputColumns
        setPropagationPlan(detectedPlan)
        if (detectedPlan && detectedPlan.totalCount > 0) {
          raiseLineagePane()
        }
        setRefreshNotice({
          kind: 'ok',
          text: detectedPlan && detectedPlan.totalCount > 0
            ? `${result.message} (${engineDisplayLabel(result.engine)}) — ${detectedPlan.totalCount} downstream schema ${detectedPlan.totalCount === 1 ? 'change' : 'changes'} detected.`
            : `${result.message} (${engineDisplayLabel(result.engine)})`,
          ...(detectedPlan && detectedPlan.totalCount > 0 ? { propagationCount: detectedPlan.totalCount } : {})
        })
      } else {
        setRefreshNotice({
          kind: 'err',
          text: result.message || 'Metadata refresh did not succeed.'
        })
      }
    } catch (error) {
      if (!stillCurrent()) return
      setRefreshNotice({
        kind: 'err',
        text: error instanceof Error ? error.message : 'Metadata refresh failed.'
      })
    } finally {
      if (mountedRef.current && loadGenerationRef.current === targetGeneration) setRefreshBusy(false)
    }
  }), [
    changeShownDataFlow,
    resolvedTaskId,
    refreshTargetCompId,
    refreshConnectionId,
    refreshSqlCommand,
    refreshTableName,
    refreshFlatFilePath,
    packageGraph.packageId,
    ssisStudio,
    commitMutation,
    ofOpenTask,
    raiseLineagePane
  ])

  const handleApplySchemaPropagation = useCallback((selectedChangeIds: readonly string[]) => changeShownDataFlow(async (hist, targetGeneration) => {
    if (!hist || !resolvedTaskId || selectedChangeIds.length === 0) return
    const logicalRevBefore = hist.logicalRevision
    setPropagationBusy(true)
    setPropagationError('')
    try {
      const cur = hist.current
      const applied = await ssisStudio.applySchemaPropagation({
        packageId: packageGraph.packageId,
        taskId: resolvedTaskId,
        ...(propagationPlan?.refreshedComponentId ? { refreshedComponentId: propagationPlan.refreshedComponentId } : {}),
        selectedChangeIds,
        components: toComponentEdits(cur.components),
        paths: toPathEdits(cur.paths),
        ...(propagationPrevColsRef.current.length > 0 ? { previousOutputColumns: propagationPrevColsRef.current } : {})
      })
      if (!mountedRef.current || historyRef.current !== hist || loadGenerationRef.current !== targetGeneration) return
      // P1-18: Guard against concurrent edits made while applySchemaPropagation was in flight!
      if (hist.logicalRevision !== logicalRevBefore) {
        setPropagationError('Data Flow was modified while propagation was running. Re-run Metadata Refresh to compute an updated propagation plan.')
        return
      }

      // Push ONE atomic DataFlowHistory snapshot (zero disk writes; Ctrl+Z undoes everything in 1 click!)
      const next = ofOpenTask(applied.dataFlow)
      commitMutation('logical', state => applyPropagationSnapshotToModel(state, next), { preservePropagationPlan: true })
      const nextPlan = applied.remainingPlan.totalCount > 0 ? applied.remainingPlan : null
      setPropagationPlan(nextPlan)
      setPropagationDrawerOpen(false)
      setRefreshNotice({
        kind: 'ok',
        text: `Propagated ${applied.appliedCount} downstream schema ${applied.appliedCount === 1 ? 'change' : 'changes'} in memory (Ctrl+Z to Undo, Ctrl+S to Save).`
      })
    } catch (error) {
      if (!mountedRef.current || historyRef.current !== hist || loadGenerationRef.current !== targetGeneration) return
      setPropagationError(error instanceof Error ? error.message : 'Could not apply downstream schema propagation.')
    } finally {
      if (mountedRef.current && loadGenerationRef.current === targetGeneration) setPropagationBusy(false)
    }
  }), [
    changeShownDataFlow,
    resolvedTaskId,
    packageGraph.packageId,
    propagationPlan?.refreshedComponentId,
    ssisStudio,
    commitMutation
  ])

  // Register active Data Flow canvas controller for Varia's KeybindingService & MenuService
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
    if (!packageGraph.projectId) {
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, loading: false } : prev))
      return
    }
    void ssisStudio.scanScriptContract({
      projectId: packageGraph.projectId,
      packageId: packageGraph.packageId,
      sourcePath,
      targetId
    }).then(scan => {
      if (!mountedRef.current) return
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, scan, loading: false } : prev))
    }).catch(() => {
      if (!mountedRef.current) return
      setBindingDrawer(prev => (prev && prev.targetId === targetId ? { ...prev, loading: false } : prev))
    })
  }, [packageGraph.projectId, packageGraph.packageId, ssisStudio])

  const insertSharedScriptAt = useCallback((
    entry: { readonly name: string; readonly sourcePath: string },
    mode: SsisLibraryInsertMode,
    position: Point
  ): Promise<void> => withoutLink(async () => {
    if (!taskMeta || !resolvedTaskId) return
    const targetTaskId = resolvedTaskId
    const targetTaskMeta = taskMeta
    const targetHistory = historyRef.current
    const targetGen = loadGenerationRef.current
    setSaveError('')
    try {
      const existingNames = new Set((targetHistory?.current.components ?? model?.components ?? []).map(c => c.name.toLowerCase()))
      const baseName = entry.name.trim() || 'Script Component'
      let requestedName = baseName
      let suffix = 2
      while (existingNames.has(requestedName.toLowerCase())) {
        requestedName = `${baseName} ${suffix++}`
      }
      const prepared = await ssisStudio.insertSharedScript({
        packageId: packageGraph.packageId,
        kind: 'scriptComponent',
        sharedSourcePath: entry.sourcePath,
        mode,
        displayName: requestedName,
        targetPrefix: targetTaskMeta.taskRefId
      })
      // H-13: Abort if user switched tasks or reloaded while insertSharedScript IPC was in flight.
      if (
        !mountedRef.current
        || historyRef.current !== targetHistory
        || loadGenerationRef.current !== targetGen
        || currentSessionTaskIdRef.current !== targetTaskId
      ) {
        return
      }
      let createdId = prepared.targetId
      commitMutation('logical', cur => {
        const res = addLibraryScriptComponentToDataFlow(cur, {
          displayName: prepared.displayName,
          vstaProjectName: prepared.vstaProjectName
        }, position, targetTaskMeta.taskRefId)
        createdId = res.created.id
        return res.state
      })
      selectAdded([createdId])
      if (prepared.isLinked) {
        openBindingInspectorForScript(createdId, prepared.displayName, prepared.sourcePath, true)
      } else {
        setRefreshNotice({ kind: 'ok', text: `Inserted local Script Component copy "${prepared.displayName}" (${prepared.sourcePath}).` })
      }
    } catch (error) {
      if (mountedRef.current && loadGenerationRef.current === targetGen) {
        setSaveError(error instanceof Error ? error.message : 'Could not insert shared Script Component.')
      }
    }
  }), [withoutLink, taskMeta, resolvedTaskId, model?.components, packageGraph.packageId, ssisStudio, commitMutation, selectAdded, openBindingInspectorForScript])

  const handleInsertSharedScriptFromToolbox = useCallback((entry: SsisSharedScriptIndexEntry, mode: SsisLibraryInsertMode) => {
    if (!refuseEdit()) void insertSharedScriptAt(entry, mode, computeNextToolboxPos())
  }, [computeNextToolboxPos, insertSharedScriptAt, refuseEdit])

  const handleDropSharedScript = useCallback((payload: SsisSharedScriptDragPayload, position: Point) => {
    if (!refuseEdit()) void insertSharedScriptAt({ name: payload.name, sourcePath: payload.sourcePath }, payload.mode, position)
  }, [insertSharedScriptAt, refuseEdit])

  const openBlueprintInstantiateModal = useCallback((blueprint: SsisBlueprintSummaryView, position?: Point) => {
    if (refuseEdit()) return
    setInstantiateRequest({
      blueprint,
      position: position ?? computeNextToolboxPos()
    })
  }, [computeNextToolboxPos, refuseEdit])

  const handleDropBlueprint = useCallback((payload: SsisBlueprintDragPayload, position: Point) => {
    const found = blueprints.find(bp => bp.name.toLowerCase() === payload.name.toLowerCase() && bp.kind === 'dataFlow')
    if (found) {
      openBlueprintInstantiateModal(found, position)
    } else {
      void ssisStudio.getBlueprint(payload.name).then(res => {
        if (!mountedRef.current) return
        if (res.blueprint.kind === 'dataFlow') openBlueprintInstantiateModal(res.blueprint, position)
      }).catch(err => {
        if (mountedRef.current) setSaveError(err instanceof Error ? err.message : 'Could not load Data Flow blueprint.')
      })
    }
  }, [blueprints, ssisStudio, openBlueprintInstantiateModal])

  const handleOpenSaveBlueprint = useCallback((targetNodeId?: string) => {
    if (!model) return
    const ids = targetNodeId && !selectedComponents.has(targetNodeId)
      ? [targetNodeId]
      : (selectedComponents.size > 0 ? [...selectedComponents] : (targetNodeId ? [targetNodeId] : []))
    if (ids.length === 0) return
    setSaveBlueprintIds(ids)
    setSaveBlueprintOpen(true)
  }, [model, selectedComponents])

  const handleOpenInsertBlueprintByName = useCallback((blueprintName?: string) => {
    const dfBlueprints = blueprints.filter(bp => bp.kind === 'dataFlow')
    const chosen = blueprintName
      ? dfBlueprints.find(bp => bp.name.toLowerCase() === blueprintName.toLowerCase())
      : dfBlueprints[0]
    if (chosen) {
      openBlueprintInstantiateModal(chosen)
      return
    }
    if (blueprintName) {
      void ssisStudio.getBlueprint(blueprintName).then(res => {
        if (!mountedRef.current) return
        if (res.blueprint.kind === 'dataFlow') {
          openBlueprintInstantiateModal(res.blueprint)
        } else {
          setRefreshNotice({ kind: 'err', text: `"${res.blueprint.name}" is a Control Flow blueprint. Switch to Control Flow to insert it.` })
        }
      }).catch(err => {
        if (mountedRef.current) setSaveError(err instanceof Error ? err.message : 'Could not load blueprint.')
      })
    } else {
      setRefreshNotice({ kind: 'err', text: 'No Data Flow blueprints found yet. Right-click Data Flow components and choose "Save as Blueprint…".' })
    }
  }, [blueprints, openBlueprintInstantiateModal, ssisStudio])

  const handleCanDetachScript = useCallback((targetNodeId?: string): boolean => {
    if (!model || !packageGraph.projectId) return false
    const id = targetNodeId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    if (!id) return false
    const comp = model.components.find(c => c.id === id)
    if (!comp || comp.kind !== 'ScriptComponent') return false
    return sharedScripts.some(s =>
      s.usages.some(u => u.isLinked && (u.targetId === comp.refId || u.targetId === comp.id))
    )
  }, [model, packageGraph.projectId, selectedComponents, sharedScripts])

  /** `saveFirst` after an editor closed for this: the detached component is read back from the file, which needs what it applied. */
  const handleDetachScriptComp = useCallback(async (targetNodeId?: string, options?: { readonly saveFirst?: boolean; readonly askedId?: string }) => {
    if (!model || !packageGraph.projectId || !resolvedTaskId) return
    const id = targetNodeId ?? (selectedComponents.size === 1 ? [...selectedComponents][0] : undefined)
    if (!id) return
    let comp = (historyRef.current?.current ?? model).components.find(c => c.id === id)
    if (!comp || refuseEdit() || !leaveEditor({ kind: 'detach', askedId: id, live: followComponent(comp) })) return
    setEditorTarget(null)
    if (options?.saveFirst) {
      if (!await withoutLink(saveLogicalDataFlow) || !mountedRef.current) return
      comp = findSavedComponent(historyRef.current?.current.components ?? [], comp) ?? comp
    }
    // The drawer has the id it was opened with.
    const drawerIds = [options?.askedId ?? id, id, comp.refId, comp.id]
    setBindingDrawer(prev => (prev && drawerIds.includes(prev.targetId) ? { ...prev, detaching: true } : prev))
    const targetTaskId = resolvedTaskId
    const targetHistory = historyRef.current
    const targetGen = loadGenerationRef.current
    const logicalRevBefore = targetHistory?.logicalRevision ?? 0
    const detached = comp, projectId = packageGraph.projectId
    void withoutLink(() => ssisStudio.detachSharedScript({
      projectId,
      packageId: packageGraph.packageId,
      targetId: detached.refId || detached.id,
      writeUpdatedPackage: true
    }).then(async res => {
      if (!mountedRef.current || loadGenerationRef.current !== targetGen || historyRef.current !== targetHistory || currentSessionTaskIdRef.current !== targetTaskId) {
        return
      }
      setRefreshNotice({ kind: 'ok', text: `Detached "${comp.name}" to local copy (${res.newSourcePath}).` })
      setBindingDrawer(prev => (prev && drawerIds.includes(prev.targetId) ? { ...prev, isLinked: false, sourcePath: res.newSourcePath, detaching: false } : prev))
      // P2-12 + H-13: Refresh detached component XML from disk without switching tasks or wiping unsaved undo history!
      await ssisStudio.loadDataFlow({ packageId: packageGraph.packageId, taskId: targetTaskId })
        .then(saved => {
          if (!mountedRef.current || loadGenerationRef.current !== targetGen || historyRef.current !== targetHistory || currentSessionTaskIdRef.current !== targetTaskId) {
            return
          }
          const loaded = ofOpenTask(saved)
          const detachedComp = loaded.components.find(c => c.id === comp.id || (comp.refId && c.refId === comp.refId))
          if (targetHistory && targetHistory.logicalRevision === logicalRevBefore) {
            const layoutBefore = targetHistory.current.layout
            if (targetHistory.isLogicalDirty && detachedComp) {
              // Preserve unsaved edits & Undo stack by updating only the detached component in place
              targetHistory.replaceCanonicalModelInPlace({
                components: targetHistory.current.components.map(c => (c.id === comp.id ? detachedComp : c)),
                tracesByLineageId: loaded.tracesByLineageId,
                diagnostics: loaded.diagnostics
              })
            } else {
              targetHistory.replaceCanonicalModelInPlace({
                components: loaded.components,
                paths: loaded.paths,
                tracesByLineageId: loaded.tracesByLineageId,
                diagnostics: loaded.diagnostics
              })
            }
            // The detached component can come back taller.
            if (targetHistory.current.layout !== layoutBefore) scheduleLayoutSave(targetHistory.current.layout)
            const sess = taskSessionsRef.current.get(targetTaskId)
            if (sess) {
              sess.tracesByLineageId = loaded.tracesByLineageId
              sess.diagnostics = loaded.diagnostics
            }
            setModel(targetHistory.current)
            setTracesByLineageId(loaded.tracesByLineageId)
            setDiagnostics(loaded.diagnostics)
            setRevisionTick(t => t + 1)
          }
        })
        .catch(() => {})
    })).catch(err => {
      if (mountedRef.current && loadGenerationRef.current === targetGen) {
        setBindingDrawer(prev => (prev ? { ...prev, detaching: false } : null))
        setSaveError(err instanceof Error ? err.message : 'Could not detach linked Script Component.')
      }
    })
  }, [model, packageGraph.projectId, packageGraph.packageId, selectedComponents, ssisStudio, resolvedTaskId, followComponent, leaveEditor, saveLogicalDataFlow, ofOpenTask, refuseEdit, withoutLink, scheduleLayoutSave])

  const upstreamColumnOptions = useMemo<readonly UpstreamColumnOption[]>(() => {
    if (!model) return []
    const options: UpstreamColumnOption[] = []
    for (const comp of model.components) {
      const outDetails = comp.outputDetails?.filter(o => !o.isErrorOut) ?? []
      if (outDetails.length > 0) {
        for (const out of outDetails) {
          const outputId = out.refId || out.id
          for (const col of out.outputColumns) {
            if (!col.lineageId) continue
            options.push({
              key: `${comp.id}::${outputId}::${col.lineageId}`,
              componentId: comp.id,
              componentName: comp.name,
              outputId,
              outputName: out.name,
              lineageId: col.lineageId,
              columnName: col.name,
              ...(col.dataType ? { dataType: col.dataType } : {}),
              ...(col.length !== undefined ? { length: col.length } : {}),
              ...(col.precision !== undefined ? { precision: col.precision } : {}),
              ...(col.scale !== undefined ? { scale: col.scale } : {}),
              ...(col.codePage !== undefined ? { codePage: col.codePage } : {})
            })
          }
        }
      } else {
        const defaultOut = comp.outputs.find(o => !o.isErrorOut)
        const outputId = defaultOut?.refId || defaultOut?.id || ''
        for (const col of comp.columns) {
          if (col.isErrorColumn || !col.lineageId) continue
          options.push({
            key: `${comp.id}::${outputId}::${col.lineageId}`,
            componentId: comp.id,
            componentName: comp.name,
            outputId,
            outputName: defaultOut?.name || 'Output',
            lineageId: col.lineageId,
            columnName: col.name,
            ...(col.dataType ? { dataType: col.dataType } : {}),
            ...(col.length !== undefined ? { length: col.length } : {}),
            ...(col.precision !== undefined ? { precision: col.precision } : {}),
            ...(col.scale !== undefined ? { scale: col.scale } : {}),
            ...(col.codePage !== undefined ? { codePage: col.codePage } : {})
          })
        }
      }
    }
    return options
  }, [model])

  /** Saves the Data Flow on screen, and the one the open editor's changes went to when the user has switched tasks since. */
  const saveShownDataFlowAnd = useCallback(async (editedTaskId: string | undefined): Promise<boolean> => {
    if (editedTaskId && editedTaskId !== resolvedTaskId && !await saveTaskSession(editedTaskId)) return false
    return saveLogicalDataFlow()
  }, [resolvedTaskId, saveLogicalDataFlow, saveTaskSession])

  const saveAllDataFlowAndPackage = useCallback(async (): Promise<boolean> => {
    const editorDocs = ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, packageGraph.packageId)
    const editedTaskId = editorDocs.some(doc => ssisEditorsWithChanges([doc], packageGraph.packageId, dataFlowEditorKinds).length > 0) ? editorTaskIdRef.current : undefined
    for (const doc of editorDocs) {
      const applied = ssisStudio.dirtyCloseGuard ? await ssisStudio.dirtyCloseGuard.saveDocument(doc.id) : true
      if (!applied || !mountedRef.current) return false
    }
    return withoutLink(async () => {
      const pkgDirtyNow = packageDirty || (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => doc.id === `pkg:${packageGraph.packageId}`) ?? false)
      if (pkgDirtyNow && onEnsurePackageSaved) {
        const ok = await onEnsurePackageSaved()
        if (!ok || !mountedRef.current) return false
      }
      return saveShownDataFlowAnd(editedTaskId)
    })
  }, [onEnsurePackageSaved, packageDirty, packageGraph.packageId, saveShownDataFlowAnd, ssisStudio, withoutLink])

  const saveOpenComponentEditorsAndDataFlow = useCallback(async (): Promise<boolean> => {
    const compEditorDocs = ssisEditorsWithChanges(ssisStudio.getSnapshot().dirtyDocuments, packageGraph.packageId, dataFlowEditorKinds)
    const editedTaskId = compEditorDocs.length > 0 ? editorTaskIdRef.current : undefined
    for (const doc of compEditorDocs) {
      const applied = ssisStudio.dirtyCloseGuard ? await ssisStudio.dirtyCloseGuard.saveDocument(doc.id) : true
      if (!applied || !mountedRef.current) return false
    }
    return withoutLink(() => saveShownDataFlowAnd(editedTaskId))
  }, [packageGraph.packageId, saveShownDataFlowAnd, ssisStudio, withoutLink])

  const handleOpenProperties = useCallback((targetNodeId?: string, targetConstraintId?: string) => {
    const liveModel = resolvedTaskId && currentSessionTaskIdRef.current === resolvedTaskId
      ? (historyRef.current?.current ?? model)
      : null
    const target = resolveDataFlowOpenPropertiesTarget({
      packageId: packageGraph.packageId,
      ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
      taskId: resolvedTaskId,
      taskName: taskMeta?.taskName ?? activeTask?.objectName ?? 'Data Flow Task',
      model: liveModel,
      selectedComponents,
      selectedPaths
    }, targetNodeId, targetConstraintId)
    ssisDocuments.properties.open(target)
  }, [
    packageGraph.packageId,
    packageGraph.projectId,
    resolvedTaskId,
    taskMeta?.taskName,
    activeTask?.objectName,
    model,
    selectedComponents,
    selectedPaths,
    ssisDocuments
  ])

  // P1-05 + H-09: Register Data Flow controller ONCE per [active, controllerKey] via stable ref so background slice updates never hijack activeController!
  const controllerActionsRef = useRef({
    runActive,
    handleUndo,
    handleRedo,
    saveAllDataFlowAndPackage,
    handleDeleteSelection,
    handleSelectAll,
    handleSelectBeside,
    handleNudge,
    onRunPackage,
    onStopExecution,
    handleAutoLayout,
    startRename,
    openComponentEditor,
    editScriptOf,
    handleOpenLinkSharedForComp,
    handleOpenPromoteScriptComp,
    handleOpenSaveBlueprint,
    handleOpenInsertBlueprintByName,
    handleCanDetachScript,
    handleDetachScriptComp,
    handleAttachDataViewer,
    handleOpenProperties
  })
  controllerActionsRef.current = {
    runActive,
    handleUndo,
    handleRedo,
    saveAllDataFlowAndPackage,
    handleDeleteSelection,
    handleSelectAll,
    handleSelectBeside,
    handleNudge,
    onRunPackage,
    onStopExecution,
    handleAutoLayout,
    startRename,
    openComponentEditor,
    editScriptOf,
    handleOpenLinkSharedForComp,
    handleOpenPromoteScriptComp,
    handleOpenSaveBlueprint,
    handleOpenInsertBlueprintByName,
    handleCanDetachScript,
    handleDetachScriptComp,
    handleAttachDataViewer,
    handleOpenProperties
  }

  useEffect(() => {
    if (!active) return
    return registerSsisCanvasController({
      packageId: controllerKey,
      undo: () => controllerActionsRef.current.handleUndo(),
      redo: () => controllerActionsRef.current.handleRedo(),
      save: () => { void controllerActionsRef.current.saveAllDataFlowAndPackage() },
      deleteSelection: (nodeId, pathId) => controllerActionsRef.current.handleDeleteSelection(nodeId, pathId),
      selectAll: () => controllerActionsRef.current.handleSelectAll(),
      zoomFit: () => engineRef.current?.zoomToFit(),
      zoomIn: () => engineRef.current?.zoom(1.2),
      zoomOut: () => engineRef.current?.zoom(1 / 1.2),
      resetZoom: () => engineRef.current?.resetZoom(),
      nudgeSelection: (dx, dy, repeat) => controllerActionsRef.current.handleNudge(dx, dy, repeat),
      selectBeside: step => controllerActionsRef.current.handleSelectBeside(step),
      runPackage: () => controllerActionsRef.current.onRunPackage?.(),
      isRunning: () => controllerActionsRef.current.runActive,
      stopExecution: () => controllerActionsRef.current.onStopExecution?.(),
      autoLayout: () => controllerActionsRef.current.handleAutoLayout(),
      renameSelected: nodeId => controllerActionsRef.current.startRename(nodeId),
      toggleDisable: () => {},
      toggleCollapse: () => {},
      setConstraintValue: () => {},
      toggleConstraintLogicalAnd: () => {},
      openEventHandlers: () => {},
      editScript: nodeId => controllerActionsRef.current.editScriptOf(nodeId),
      linkSharedScript: nodeId => controllerActionsRef.current.handleOpenLinkSharedForComp(nodeId),
      promoteScriptToShared: nodeId => controllerActionsRef.current.handleOpenPromoteScriptComp(nodeId),
      editSelected: nodeId => controllerActionsRef.current.openComponentEditor(nodeId),
      openWinFormsEditor: nodeId => openWinFormsComponentRef.current?.(nodeId),
      saveAsBlueprint: nodeId => controllerActionsRef.current.handleOpenSaveBlueprint(nodeId),
      insertBlueprint: bpName => controllerActionsRef.current.handleOpenInsertBlueprintByName(bpName),
      canDetachScript: nodeId => controllerActionsRef.current.handleCanDetachScript(nodeId),
      detachScriptToLocalCopy: nodeId => { void controllerActionsRef.current.handleDetachScriptComp(nodeId) },
      attachDataViewer: pathId => controllerActionsRef.current.handleAttachDataViewer(pathId),
      openProperties: (nodeId, constraintId) => controllerActionsRef.current.handleOpenProperties(nodeId, constraintId)
    }, { activate: true })
  }, [active, controllerKey])

  // Path A WebGL budget: release hidden Data Flow sub-tab WebGL context immediately on inactive, rehydrate on active.
  useEffect(() => {
    engineRef.current?.setActive?.(active)
    if (!active) return
    engineRef.current?.syncSurface?.()
    if (engineRef.current && !engineRef.current.canDraw()) reveal.show()
  }, [active, reveal])

  const latestRef = useRef({
    scene,
    palette,
    selectedComponents,
    selectedPaths,
    activeTrace,
    activeLineageId,
    pathRowCounts,
    attachedViewerPathIds,
    heatMapMetrics,
    portabilityTiers,
    resolveComponentIcon,
    renamingCompId,
    interactionMode,
    handleCommitDrag,
    handleConnectPath,
    handleClickColumnPill,
    startRename,
    openComponentEditor,
    handleViewportChanged,
    active
  })
  latestRef.current = {
    scene,
    palette,
    selectedComponents,
    selectedPaths,
    activeTrace,
    activeLineageId,
    pathRowCounts,
    attachedViewerPathIds,
    heatMapMetrics,
    portabilityTiers,
    resolveComponentIcon,
    renamingCompId,
    interactionMode,
    handleCommitDrag,
    handleConnectPath,
    handleClickColumnPill,
    startRename,
    openComponentEditor,
    handleViewportChanged,
    active
  }

  // Native Varia context menu via MenuService (`useMenuTarget`)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const menuTargetRef = useMenuTarget<HTMLDivElement>(() => {
    const engine = engineRef.current
    const cur = latestRef.current
    const pointer = lastPointerRef.current
    lastPointerRef.current = null
    if (engine && pointer) {
      const hit = engine.hitTestDataFlowClient(pointer.x, pointer.y)
      if (hit.kind === 'component' || hit.kind === 'columnPill' || hit.kind === 'port') {
        const hitComp = cur.scene.componentById.get(hit.componentId)?.component
        return {
          kind: 'ssisCanvas',
          packageId: controllerKey,
          scopeKey: taskMeta?.taskRefId ?? 'DataFlow',
          targetKind: 'task',
          nodeId: hit.componentId,
          multiSelected: cur.selectedComponents.size > 1,
          isDataFlow: true,
          isScript: hitComp?.kind === 'ScriptComponent'
        } satisfies SsisCanvasTarget
      }
      if (hit.kind === 'path') {
        return {
          kind: 'ssisCanvas',
          packageId: controllerKey,
          scopeKey: taskMeta?.taskRefId ?? 'DataFlow',
          targetKind: 'constraint',
          constraintId: hit.pathId,
          isDataFlow: true
        } satisfies SsisCanvasTarget
      }
      return {
        kind: 'ssisCanvas',
        packageId: controllerKey,
        scopeKey: taskMeta?.taskRefId ?? 'DataFlow',
        targetKind: 'canvas',
        isDataFlow: true
      } satisfies SsisCanvasTarget
    }
    // The keyboard's context menu (Shift+F10) has no position and is for the selection; a click on the background is not.
    if (cur.selectedComponents.size > 0) {
      const firstId = [...cur.selectedComponents][0]!
      const selComp = cur.scene.componentById.get(firstId)?.component
      return {
        kind: 'ssisCanvas',
        packageId: controllerKey,
        scopeKey: taskMeta?.taskRefId ?? 'DataFlow',
        targetKind: 'task',
        nodeId: firstId,
        multiSelected: cur.selectedComponents.size > 1,
        isDataFlow: true,
        isScript: selComp?.kind === 'ScriptComponent'
      } satisfies SsisCanvasTarget
    }
    return {
      kind: 'ssisCanvas',
      packageId: controllerKey,
      scopeKey: taskMeta?.taskRefId ?? 'DataFlow',
      targetKind: 'canvas',
      isDataFlow: true
    } satisfies SsisCanvasTarget
  })

  const setSurfaceRef = useCallback((el: HTMLDivElement | null) => {
    hostRef.current = el
    menuTargetRef(el)
  }, [menuTargetRef])

  const restoreCanvasFocus = useCallback(() => {
    hostRef.current?.focus({ preventScroll: true })
  }, [])

  const renameTarget = useMemo<CanvasInlineRenameTarget | null>(() => {
    if (!active || loading || !!loadError || failed || !renamingCompId || !model) return null
    const placed = scene.componentById.get(renamingCompId)
    if (!placed) return null
    const existingSiblingNames = new Set<string>()
    for (const comp of model.components) {
      if (comp.id !== placed.id) existingSiblingNames.add(comp.name.toLowerCase())
    }
    return {
      id: placed.id,
      startedAs: movedRenameRef.current?.id === placed.id ? movedRenameRef.current.startedAs : undefined,
      initialName: placed.component.name,
      ariaLabel: 'Component Name',
      worldRect: {
        x: placed.x + 42,
        y: placed.y + 11,
        width: Math.max(120, placed.width - 52),
        height: 22
      },
      existingSiblingNames
    }
  }, [active, loading, loadError, failed, renamingCompId, model, scene])

  useEffect(() => {
    if (active && !loading && !loadError && renamingCompId && !scene.componentById.has(renamingCompId)) {
      setRenamingCompId(null)
    }
  }, [active, loading, loadError, renamingCompId, scene])

  const pannedRenameIdRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!active || loading || !!loadError || failed || !renamingCompId) {
      pannedRenameIdRef.current = null
      return
    }
    if (pannedRenameIdRef.current === renamingCompId) return
    const eng = engineRef.current
    if (!eng || !eng.isReady() || !renameTarget) return
    pannedRenameIdRef.current = renamingCompId
    const nextCam = computeSafeRenamePan(renameTarget.worldRect, eng.getCamera(), eng.getViewportSize())
    if (nextCam) eng.setCamera(nextCam, true)
  }, [active, loading, loadError, failed, renamingCompId, renameTarget, engineReadyTick])

  const fitIfLost = useCallback((current: DataFlowScene) => {
    const pending = pendingFitIfLostRef.current, eng = engineRef.current
    if (!pending || !eng?.isReady() || current === pending.from) return
    pendingFitIfLostRef.current = null
    if (showsNone(current.components, eng.getCamera(), eng.getViewportSize())) eng.zoomToFit(false)
  }, [])

  // P0-15: Mount PixiJS SsisCanvasEngine ONCE on permanent hostRef (survives task switches & errors without detached blank canvas!).
  const hasTasks = dataFlowTasks.length > 0
  const minimapHasRoom = useMinimapFits(hostRef, hasTasks)
  /** Whether the engine has the diagram, not the empty scene it starts with or the one shown before. */
  const engineLoadedRef = useRef(false)
  useEffect(() => {
    const element = hostRef.current
    if (!element || !hasTasks) return
    let disposed = false
    setFailed(false)
    reveal.hold()

    const mountEngine = (EngineClass: SsisCanvasEngineClass) => {
      if (disposed) return
      const cur = latestRef.current
      const activeSessCam = currentSessionTaskIdRef.current
        ? taskSessionsRef.current.get(currentSessionTaskIdRef.current)?.camera
        : undefined
      const vp = historyRef.current?.current.layout.viewport
      const initialCamera = activeSessCam ?? (vp ? { x: vp.x, y: vp.y, scale: vp.zoom } : undefined)
      engineRef.current = new EngineClass({
        root: element,
        scene: emptyControlFlowScene,
        dataFlow: {
          scene: cur.scene,
          selectedComponents: cur.selectedComponents,
          selectedPaths: cur.selectedPaths,
          activeLineage: cur.activeTrace,
          selectedLineageId: cur.activeLineageId,
          pathRowCounts: cur.pathRowCounts,
          attachedViewerPathIds: cur.attachedViewerPathIds,
          heatMapMetrics: cur.heatMapMetrics,
          portabilityTiers: cur.portabilityTiers,
          resolveComponentIcon: cur.resolveComponentIcon,
          onSelectComponents: ids => {
            setSelectedComponents(ids)
            if (ids.size > 0) setSelectedPaths(new Set())
          },
          onSelectPath: id => {
            setSelectedPaths(id ? new Set([id]) : new Set())
            if (id) setSelectedComponents(new Set())
          },
          onClickColumnPill: (compId, lineageId) => latestRef.current.handleClickColumnPill(compId, lineageId),
          onConnectPath: (fromId, isErrorOut, toId) => latestRef.current.handleConnectPath(fromId, isErrorOut, toId),
          onDoubleClickComponent: compId => latestRef.current.openComponentEditor(compId)
        },
        colors: cur.palette,
        selectedNodes: new Set(),
        selectedConstraints: new Set(),
        renamingNodeId: cur.renamingCompId,
        fitTopInset: CANVAS_TOP_INSET,
        overlays: () => measureCanvasOverlays(element),
        ...(initialCamera ? { camera: initialCamera } : {}),
        interactionMode: cur.interactionMode,
        platform,
        initialActive: cur.active,
        onSelectNodes: () => {},
        onSelectConstraint: () => {},
        onToggleContainerCollapse: () => {},
        onPreviewDrag: () => {},
        onCommitDrag: (dx, dy, _reparent, draggedIds) => {
          latestRef.current.handleCommitDrag(dx, dy, draggedIds)
        },
        onConnect: () => {},
        onDoubleClickNode: () => {},
        onDoubleClickConstraint: () => {},
        onCameraChanged: (nextCam, w, h, userInitiated) => {
          cameraRef.current = nextCam
          if (viewportSizeRef.current.width !== w || viewportSizeRef.current.height !== h) {
            viewportSizeRef.current = { width: w, height: h }
          }
          const activeTid = currentSessionTaskIdRef.current
          if (activeTid) {
            const sess = taskSessionsRef.current.get(activeTid)
            if (sess) sess.camera = nextCam
          }
          notifyCameraListeners()
          if (userInitiated) latestRef.current.handleViewportChanged(nextCam)
        },
        onInitialized: () => {
          if (disposed) return
          if (pendingInitCameraRef.current) {
            const cam = pendingInitCameraRef.current
            pendingInitCameraRef.current = null
            pendingZoomToFitRef.current = false
            engineRef.current?.setCamera(cam, false)
          } else if (pendingZoomToFitRef.current) {
            pendingZoomToFitRef.current = false
            engineRef.current?.zoomToFit(false)
          }
          fitIfLost(latestRef.current.scene)
          setEngineReadyTick(t => t + 1)
        },
        onDrawn: () => { if (engineLoadedRef.current) reveal.drawn() },
        onFailed: () => fail()
      })
      if (!engineRef.current.canDraw()) reveal.show()
      setEngineReadyTick(t => t + 1)
    }

    const fail = () => {
      if (disposed) return
      reveal.show()
      setFailed(true)
    }
    const cached = getLoadedCanvasEngine()
    if (cached) {
      try { mountEngine(cached) } catch { fail() }
    } else {
      void loadCanvasEngine().then(mountEngine).catch(fail)
    }

    return () => {
      disposed = true
      engineRef.current?.dispose()
      engineRef.current = undefined
    }
    // Mount once for the lifetime of DataFlowView (re-created only on manual Retry or platform change)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasTasks, retryCount, platform])

  // Before the browser lays out the output that a starting run opens over the canvas.
  useLayoutEffect(() => { engineRef.current?.setRunActive(runActive) }, [runActive, engineReadyTick])

  useEffect(() => {
    const eng = engineRef.current
    eng?.updateDataFlow(
      scene,
      selectedComponents,
      selectedPaths,
      activeTrace,
      activeLineageId,
      interactionMode,
      pathRowCounts,
      resolveComponentIcon,
      attachedViewerPathIds,
      undefined,
      heatMapMetrics,
      portabilityTiers,
      renamingCompId
    )
    if (eng && eng.isReady() && pendingZoomToFitRef.current && scene.components.length > 0) {
      pendingZoomToFitRef.current = false
      eng.zoomToFit(false)
    }
    fitIfLost(scene)
    const pendingReveal = pendingRevealRef.current
    if (eng && eng.isReady() && pendingReveal) {
      const items = pendingReveal.ids.flatMap(id => scene.componentById.get(id) ?? [])
      if (items.length > 0) {
        pendingRevealRef.current = null
        const line = pendingReveal.pathId ? scene.pathById.get(pendingReveal.pathId) : undefined
        const now = [eng.getCamera(), eng.getViewportSize(), measureCanvasOverlays(hostRef.current)] as const
        const next = line ? computeRevealLineCamera(items, line.samples, pathPillRoom(scene)[scene.paths.indexOf(line)]!, ...now) : computeRevealItemsCamera(items, ...now)
        if (next) eng.setCamera(next, true)
      }
    }
  }, [scene, selectedComponents, selectedPaths, activeTrace, activeLineageId, interactionMode, pathRowCounts, resolveComponentIcon, attachedViewerPathIds, heatMapMetrics, portabilityTiers, renamingCompId, fitIfLost])

  useEffect(() => {
    engineLoadedRef.current = !loading && !!model
    if (loadError || (engineLoadedRef.current && engineRef.current?.canDraw() === false)) reveal.show()
    // Back to a diagram that is on the canvas already, nothing else asks for the drawing that shows it.
    else if (engineLoadedRef.current) engineRef.current?.redraw()
  }, [loading, loadError, model, reveal])

  // P0-14: Consume each focusComponentSeq strictly ONCE after both comp and an initialized engineRef exist.
  useEffect(() => {
    if (!focusComponentId || !focusComponentSeq) return
    if (focusComponentSeq <= lastHandledFocusSeqRef.current) return
    const eng = engineRef.current
    if (!eng || !eng.isReady()) return
    const unscoped = focusComponentId.includes('::')
      ? focusComponentId.slice(focusComponentId.lastIndexOf('::') + 2)
      : focusComponentId
    const target = unscoped.trim().replace(/^\\+|\\+$/g, '').toLowerCase()
    const comp = scene.components.find(c =>
      c.id.toLowerCase() === target
      || c.component.refId?.replace(/^\\+|\\+$/g, '').toLowerCase() === target
      || c.component.name.toLowerCase() === target
    )
    if (!comp) return
    lastHandledFocusSeqRef.current = focusComponentSeq
    setSelectedComponents(new Set([comp.id]))
    setSelectedPaths(new Set())
    const cam = eng.getCamera()
    const vp = eng.getViewportSize()
    const cx = comp.x + comp.width / 2
    const cy = comp.y + comp.height / 2
    eng.setCamera({
      x: Math.round(vp.width / 2 - cx * cam.scale),
      y: Math.round(vp.height / 2 - cy * cam.scale),
      scale: cam.scale
    }, true)
    if (focusOpenEditor) {
      latestRef.current.openComponentEditor(comp.id)
    }
  }, [focusComponentId, focusComponentSeq, focusOpenEditor, scene, engineReadyTick])

  useEffect(() => {
    engineRef.current?.colors(palette)
  }, [palette])

  const handleResetZoom = useCallback(() => {
    engineRef.current?.resetZoom()
  }, [])

  const handleMinimapNavigate = useCallback((nextCam: Camera) => {
    engineRef.current?.setCamera(nextCam, true)
  }, [])

  const handleInsertBlueprintFromToolbox = useCallback((bp: SsisBlueprintSummaryView) => {
    openBlueprintInstantiateModal(bp)
  }, [openBlueprintInstantiateModal])

  const handleSelectLineage = useCallback((id: string | null) => {
    setActiveLineageId(id)
  }, [])

  const handleOpenPropagationDrawer = useCallback(() => {
    setRefreshOpen(false)
    setPropagationDrawerOpen(true)
  }, [])

  const handleDismissPropagationBanner = useCallback(() => {
    setPropagationPlan(null)
    setPropagationDrawerOpen(false)
  }, [])

  const handleOpenRemoteExtensionEditor = useCallback(async (comp: SsisDataFlowComponentDto) => {
    if (!taskMeta || refuseEdit()) return
    setSaveError('')
    try {
      // M-15 + H-12: Confirm open editors and flush unsaved .dtsx edits (Control Flow & Data Flow) before invoking remote extension reflection.
      const hasDirtyEditors = (ssisStudio.getSnapshot().dirtyDocuments ?? []).some(doc => isSsisEditorDirtyDoc(doc.id, packageGraph.packageId))
      if (hasDirtyEditors) {
        const editorsOk = await ssisStudio.confirmPackageEditorsDirty(packageGraph.packageId)
        if (!editorsOk || !mountedRef.current) return
      }
      // Applying the open editor may have renamed it, and a save gives a renamed component another id.
      const task = () => taskSessionsRef.current.get(taskMeta.taskId)?.taskMeta ?? taskMeta
      const inTask = (item: SsisDataFlowComponentDto, taskRefId: string) => rekeyDataFlowComponentForTaskRename(item, taskRefId, task().taskRefId)
      const asked = inTask(comp, taskMeta.taskRefId), askedIn = task().taskRefId
      const applied = historyRef.current?.current.components.find(item => item.id === asked.id) ?? asked
      const allSaved = await withoutLink(async () => {
        const pkgDirtyNow = packageDirtyRef.current || (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => doc.id === `pkg:${packageGraph.packageId}`) ?? false)
        if (pkgDirtyNow && onEnsurePackageSavedRef.current && (!await onEnsurePackageSavedRef.current() || !mountedRef.current)) return false
        return flushAllDirtySessions()
      })
      if (!allSaved || !mountedRef.current) return
      const before = inTask(applied, askedIn)
      const saved = findSavedComponent(historyRef.current?.current.components ?? [], before) ?? before
      await ssisStudio.openRemoteExtensionEditor({
        packageId: packageGraph.packageId,
        targetKind: 'component',
        ...task(),
        componentId: saved.id,
        componentName: saved.name
      })
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(error instanceof Error ? error.message : 'Could not open extension properties editor.')
      }
    }
  }, [taskMeta, flushAllDirtySessions, ssisStudio, packageGraph.packageId, refuseEdit, withoutLink])

  const remoteWinFormsAvailable = useMemo(
    () => hasRemoteWinFormsSupport(executionTargets, remoteHosts),
    [executionTargets, remoteHosts]
  )
  const winFormsSupported = (platform === 'win32' && hostSupported) || remoteWinFormsAvailable
  const activePackageWinFormsSession = useMemo(() => {
    const list = winFormsSessions ?? (winFormsSession ? [winFormsSession] : [])
    return list.find(s => s.packageId === packageGraph.packageId) ?? null
  }, [winFormsSessions, winFormsSession, packageGraph.packageId])
  const winFormsDisabledReason = !winFormsSupported
    ? 'Windows SSIS editors (IDtsComponentUI) require Windows with Varia.SsisHost or a paired Remote Windows host.'
    : !workspaceTrusted
      ? 'This workspace is in Restricted Mode. Trust the folder before opening Windows SSIS editors.'
      : winFormsOpening
        ? 'Opening the Windows SSIS editor…'
        : activePackageWinFormsSession
          ? 'A Windows SSIS editor is already open for this package. Close it before opening another.'
          : !taskMeta
            ? 'Load the Data Flow task before opening the Windows SSIS editor.'
            : undefined

  const setWinFormsNotice = useCallback((message: string) => {
    if (message) notifications?.notify({ key: `ssis:notice:${packageGraph.packageId}`, severity: 'info', message })
    else notifications?.dismissByKey(`ssis:notice:${packageGraph.packageId}`, { silent: true })
  }, [notifications, packageGraph.packageId])

  const handleOpenWinFormsComponent = useCallback(async (
    compOrId?: SsisDataFlowComponentDto | string,
    hooks?: { readonly onOpeningStarted?: () => void; readonly ignoreDirtyDocId?: string }
  ) => {
    if (!taskMeta || refuseEdit() || winFormsOpeningRef.current) return
    const liveComps = historyRef.current?.current.components ?? model?.components ?? []
    const comp = typeof compOrId === 'string'
      ? liveComps.find(c => c.id === compOrId)
      : compOrId ?? (selectedComponents.size === 1 ? liveComps.find(c => c.id === [...selectedComponents][0]) : undefined)
    if (!comp) return

    setWinFormsNotice('')
    setSaveError('')

    if (!winFormsSupported) {
      setWinFormsNotice('Windows SSIS editors (IDtsComponentUI) require Windows with Varia.SsisHost or a paired Remote Windows host.')
      return
    }
    if (!workspaceTrusted) {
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
      const hasDirtyEditors = (ssisStudio.getSnapshot().dirtyDocuments ?? []).some(
        doc => isSsisEditorDirtyDoc(doc.id, packageGraph.packageId) && doc.id !== hooks?.ignoreDirtyDocId
      )
      if (hasDirtyEditors) {
        const editorsOk = await ssisStudio.confirmPackageEditorsDirty(packageGraph.packageId)
        if (!editorsOk || !mountedRef.current) return
      }
      const task = () => taskSessionsRef.current.get(taskMeta.taskId)?.taskMeta ?? taskMeta
      const inTask = (item: SsisDataFlowComponentDto, taskRefId: string) => rekeyDataFlowComponentForTaskRename(item, taskRefId, task().taskRefId)
      const asked = inTask(comp, taskMeta.taskRefId), askedIn = task().taskRefId
      const applied = historyRef.current?.current.components.find(item => item.id === asked.id) ?? asked
      const allSaved = await withoutLink(async () => {
        const pkgDirtyNow = packageDirtyRef.current || (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => doc.id === `pkg:${packageGraph.packageId}`) ?? false)
        if (pkgDirtyNow && onEnsurePackageSavedRef.current && (!await onEnsurePackageSavedRef.current() || !mountedRef.current)) return false
        return flushAllDirtySessions()
      })
      if (!allSaved || !mountedRef.current) return
      const before = inTask(applied, askedIn)
      const saved = findSavedComponent(historyRef.current?.current.components ?? [], before) ?? before
      const latestTask = task()
      hooks?.onOpeningStarted?.()
      const result = await ssisStudio.openWinFormsEditor({
        packageId: packageGraph.packageId,
        targetKind: 'component',
        ...(latestTask.taskId ? { taskId: latestTask.taskId } : {}),
        ...(latestTask.taskRefId ? { taskRefId: latestTask.taskRefId } : {}),
        taskName: latestTask.taskName,
        targetTypeLabel: saved.displayLabel || dataFlowToolboxItemForKind(saved.kind).label,
        componentId: saved.id,
        componentName: saved.name,
        cleanGitMode: !(packageGraph.layout.seededFromDesignTime ?? false)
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
        await onWinFormsPackageChangedRef.current?.()
        if (!mountedRef.current) return
        setWinFormsNotice(`Applied Windows SSIS editor changes for "${saved.name}" and saved canonical .dtsx XML.`)
      }
    } catch (error) {
      if (mountedRef.current) {
        setSaveError(error instanceof Error ? error.message : 'Could not open the Windows SSIS editor.')
      }
    } finally {
      winFormsOpeningRef.current = false
      if (mountedRef.current) setWinFormsOpening(false)
    }
  }, [
    taskMeta,
    model,
    selectedComponents,
    winFormsSupported,
    workspaceTrusted,
    activePackageWinFormsSession,
    flushAllDirtySessions,
    ssisStudio,
    packageGraph.packageId,
    packageGraph.layout.seededFromDesignTime,
    refuseEdit,
    withoutLink,
    setWinFormsNotice,
    setSaveError
  ])
  openWinFormsComponentRef.current = nodeId => { void handleOpenWinFormsComponent(nodeId) }

  const selectedSingleComp: SsisDataFlowComponentDto | undefined = useMemo(() => {
    if (!model || selectedComponents.size !== 1) return undefined
    const id = [...selectedComponents][0]!
    return model.components.find(c => c.id === id)
  }, [model, selectedComponents])

  const selectedSinglePath = useMemo(() => {
    if (!model || selectedPaths.size !== 1) return undefined
    const id = [...selectedPaths][0]!
    return model.paths.find(p => p.id === id)
  }, [model, selectedPaths])

  const resolvedTaskName = taskMeta?.taskName ?? activeTask?.objectName ?? 'Data Flow Task'
  const isCurrentTaskLoaded = Boolean(resolvedTaskId && model && taskMeta?.taskId === resolvedTaskId)

  // Publish active Data Flow's column lineage state to the outer right-dock `Column Lineage` pane.
  const lineageCallbacksRef = useRef({
    onSelectLineage: handleSelectLineage,
    onFocusComponent: handleFocusComponent,
    onOpenPropagationDrawer: handleOpenPropagationDrawer,
    onDismissPropagationBanner: handleDismissPropagationBanner
  })
  lineageCallbacksRef.current = {
    onSelectLineage: handleSelectLineage,
    onFocusComponent: handleFocusComponent,
    onOpenPropagationDrawer: handleOpenPropagationDrawer,
    onDismissPropagationBanner: handleDismissPropagationBanner
  }
  const stableLineageCallbacks = useMemo(() => ({
    onSelectLineage: (id: string | null) => lineageCallbacksRef.current.onSelectLineage(id),
    onFocusComponent: (compId: string) => lineageCallbacksRef.current.onFocusComponent(compId),
    onOpenPropagationDrawer: () => lineageCallbacksRef.current.onOpenPropagationDrawer(),
    onDismissPropagationBanner: () => lineageCallbacksRef.current.onDismissPropagationBanner()
  }), [])

  useEffect(() => {
    if (!active || !resolvedTaskId) return
    const ownerKey = liveSourceKeyForDataFlow(packageGraph.packageId, resolvedTaskId)
    return () => {
      ssisDocuments.columnLineage.clear(ownerKey)
    }
  }, [active, packageGraph.packageId, resolvedTaskId, ssisDocuments])

  useEffect(() => {
    if (!active || !resolvedTaskId) return
    const ownerKey = liveSourceKeyForDataFlow(packageGraph.packageId, resolvedTaskId)
    ssisDocuments.columnLineage.bind({
      ownerKey,
      packageId: packageGraph.packageId,
      taskId: resolvedTaskId,
      taskName: resolvedTaskName,
      taskKey: resolvedTaskId,
      ...isCurrentTaskLoaded ? {} : { unread: loadError ? 'failed' as const : 'loading' as const },
      components: isCurrentTaskLoaded && model ? model.components : [],
      tracesByLineageId: isCurrentTaskLoaded ? tracesByLineageId : {},
      diagnostics: isCurrentTaskLoaded ? diagnostics : [],
      activeLineageId: isCurrentTaskLoaded ? activeLineageId : null,
      selectedComponentId: isCurrentTaskLoaded ? (selectedSingleComp?.id ?? null) : null,
      propagationPlan: isCurrentTaskLoaded ? propagationPlan : null,
      ...stableLineageCallbacks
    })
  }, [
    active,
    packageGraph.packageId,
    resolvedTaskId,
    resolvedTaskName,
    isCurrentTaskLoaded,
    loadError,
    model,
    tracesByLineageId,
    diagnostics,
    activeLineageId,
    selectedSingleComp?.id,
    propagationPlan,
    stableLineageCallbacks,
    ssisDocuments
  ])

  /** What the Properties pane's list chose; a Data Flow that is not shown keeps its selection. */
  const selectOnSurface = ({ componentId, pathId }: { readonly componentId?: string; readonly pathId?: string }) => {
    if (!active) return
    const path = pathId ? scene.pathById.get(pathId)?.path : undefined
    const components = new Set(componentId ? [componentId] : []), paths = new Set(pathId ? [pathId] : [])
    if (resolvedTaskId && currentSessionTaskIdRef.current !== resolvedTaskId) {
      // It is being read again, or could not be: the choice is what it comes back with.
      const place = placesRef.current.get(resolvedTaskId)
      if (!place) return
      placesRef.current.set(resolvedTaskId, { ...place, selectedComponents: components, selectedPaths: paths })
    } else {
      setSelectedComponents(components)
      setSelectedPaths(paths)
    }
    pendingRevealRef.current = componentId ? { ids: [componentId] } : path ? { ids: [path.sourceComponentId, path.targetComponentId], pathId } : null
  }

  // Register live property source for this Data Flow task while mounted with a loaded model.
  const livePropsHostRef = useRef({
    attachedViewerPathIds,
    commitMutation,
    handleAttachDataViewer,
    saveAllDataFlowAndPackage,
    openComponentEditor,
    selectOnSurface
  })
  livePropsHostRef.current = {
    attachedViewerPathIds,
    commitMutation,
    handleAttachDataViewer,
    saveAllDataFlowAndPackage,
    openComponentEditor,
    selectOnSurface
  }
  const livePropSourceHandleRef = useRef<DataFlowLivePropertySourceHandle | null>(null)

  useEffect(() => {
    if (!resolvedTaskId || !isCurrentTaskLoaded) {
      livePropSourceHandleRef.current = null
      return
    }
    const targetTaskId = resolvedTaskId
    const handle = createDataFlowLivePropertySource({
      packageId: packageGraph.packageId,
      packageName: packageGraph.packageName,
      ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
      taskId: targetTaskId,
      getModel: () => (currentSessionTaskIdRef.current === targetTaskId ? (historyRef.current?.current ?? null) : null),
      getAttachedViewerPathIds: () => livePropsHostRef.current.attachedViewerPathIds,
      isDirty: () => (currentSessionTaskIdRef.current === targetTaskId ? (historyRef.current?.isLogicalDirty ?? false) : false)
        || (ssisStudio.getSnapshot().dirtyDocuments?.some(doc => isSsisEditorDirtyDoc(doc.id, packageGraph.packageId)) ?? false),
      commitLogical: transform => {
        if (currentSessionTaskIdRef.current !== targetTaskId) return
        livePropsHostRef.current.commitMutation('logical', transform)
      },
      toggleLiveDataViewer: pathId => {
        if (currentSessionTaskIdRef.current !== targetTaskId) return
        livePropsHostRef.current.handleAttachDataViewer(pathId)
      },
      save: () => livePropsHostRef.current.saveAllDataFlowAndPackage(),
      openComponentEditor: componentId => {
        if (currentSessionTaskIdRef.current !== targetTaskId) return
        livePropsHostRef.current.openComponentEditor(componentId)
      },
      selectOnSurface: selection => {
        if ((currentSessionTaskIdRef.current ?? targetTaskId) === targetTaskId) livePropsHostRef.current.selectOnSurface(selection)
      }
    })
    livePropSourceHandleRef.current = handle
    const disp = ssisDocuments.properties.registerLiveSource(handle.source)
    return () => {
      if (livePropSourceHandleRef.current === handle) livePropSourceHandleRef.current = null
      disp.dispose()
    }
  }, [packageGraph.packageId, packageGraph.packageName, packageGraph.projectId, resolvedTaskId, isCurrentTaskLoaded, ssisDocuments, ssisStudio])

  useEffect(() => {
    livePropSourceHandleRef.current?.notify()
  }, [model, revisionTick, attachedViewerPathIds, hasDirtyAnyEditor])

  // Publish selection changes to the unified Properties pane (single component, single path, or parent Data Flow Task; multi-select leaves target unchanged).
  const selectedPropertyLabel = selectedSingleComp
    ? selectedSingleComp.name
    : selectedSinglePath
      ? (selectedSinglePath.name || selectedSinglePath.id)
      : resolvedTaskName

  const prevSelectionTriggerRef = useRef<{
    readonly active: boolean
    readonly taskId: string | null
    readonly comps: ReadonlySet<string>
    readonly paths: ReadonlySet<string>
  }>({
    active: followedTaskId !== null,
    taskId: followedTaskId,
    comps: selectedComponents,
    paths: selectedPaths
  })

  useEffect(() => {
    const prev = prevSelectionTriggerRef.current
    prevSelectionTriggerRef.current = {
      active: active && currentDocument,
      taskId: resolvedTaskId,
      comps: selectedComponents,
      paths: selectedPaths
    }
    if (!active || !currentDocument) return
    const entered = !prev.active || prev.taskId !== resolvedTaskId
    if (entered) keptSelectionRef.current = null
    if (!resolvedTaskId) {
      if (entered) ssisDocuments.properties.select({
        kind: 'package', packageId: packageGraph.packageId, packageName: packageGraph.packageName,
        ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {})
      })
      return
    }
    const kept = keptSelectionRef.current
    const liveModel = currentSessionTaskIdRef.current === resolvedTaskId ? (historyRef.current?.current ?? model) : null
    // Until the Data Flow just entered is read, the selection is still that of the one before, so it stands for its task.
    const useTask = entered && (!liveModel || selectedComponents.size + selectedPaths.size > 1)
    const nextTarget = resolveDataFlowPropertySelection({
      packageId: packageGraph.packageId,
      ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
      taskId: resolvedTaskId,
      taskName: resolvedTaskName,
      model: liveModel,
      selectedComponents: useTask ? new Set() : selectedComponents,
      selectedPaths: useTask ? new Set() : selectedPaths
    })
    if (!nextTarget) return
    const selectionChanged = entered
      || (prev.comps !== selectedComponents || prev.paths !== selectedPaths)
        && !(kept?.selectedComponents === selectedComponents && kept.selectedPaths === selectedPaths)
    if (selectionChanged || samePropertyTarget(ssisDocuments.properties.target, nextTarget)) {
      ssisDocuments.properties.select(nextTarget)
    }
  }, [
    active,
    currentDocument,
    packageGraph.packageId,
    packageGraph.packageName,
    packageGraph.projectId,
    resolvedTaskId,
    resolvedTaskName,
    selectedComponents,
    selectedPaths,
    selectedPropertyLabel,
    ssisDocuments
  ])

  const availableConnections = useMemo(() => {
    const key = packageGraph.projectId ?? packageGraph.packageId
    const list = connectionsByProject[key]
      ?? (solutionId ? connectionsByProject[solutionId] : undefined)
      ?? []
    return list.filter(c => c.scope === 'project' || !c.packageId || c.packageId === packageGraph.packageId)
  }, [connectionsByProject, solutionId, packageGraph.projectId, packageGraph.packageId])

  const dfBodyRef = useRef<HTMLDivElement>(null)
  const dfBodyWidth = useDesignerWidth(dfBodyRef, dataFlowTasks.length > 0)

  const toolboxRoom = toolboxHasRoom(dfBodyWidth)
  const toolboxShown = toolboxRoom && (showToolbox ?? toolboxFits(dfBodyWidth))
  const dfRailSpecs = useMemo(() => ([
    { id: 'dfToolbox' as const, storageKey: 'ssis.df.toolbox', bounds: DF_TOOLBOX_BOUNDS, open: toolboxShown }
  ]), [toolboxShown])
  const dfRails = useFlexPanes(dfBodyWidth, 0, 280, dfRailSpecs)

  const canUndo = historyRef.current?.canUndo ?? false
  const canRedo = historyRef.current?.canRedo ?? false

  void revisionTick

  const editedComponent = (opened: SsisDataFlowComponentDto) => editedComponentRef.current?.live() ?? opened
  // Shown without any Data Flow Task too: the key keeps the editor, with what is typed in it, when its task is deleted or comes back.
  // Its script can be promoted only while there is one. Linking says itself that the component is gone, and a chosen script stays a change.
  const componentEditor = editorTarget?.kind === 'component' && <SsisEditorModal
    key="component-editor"
    target={editorTarget}
    projectId={packageGraph.projectId}
    packageId={packageGraph.packageId}
    connections={availableConnections}
    trusted={workspaceTrusted}
    availableVariables={availableScriptVariables}
    sharedScripts={sharedScripts}
    hasConnectedPaths={Boolean(model?.paths.some(p => [p.sourceComponentId, p.targetComponentId].includes(editedComponent(editorTarget.component).id)))}
    initialScriptTier={initialTierByCompRef.current.get(editorTarget.component.id)}
    onEditScript={editorTarget.component.kind === 'ScriptComponent'
      ? async opts => {
          await handleEditScriptComponent(editedComponent(editorTarget.component).id, opts, { throwOnError: true, taskId: editorTaskIdRef.current })
        }
      : undefined}
    onLinkSharedComponentScript={editorTarget.component.kind === 'ScriptComponent' ? handleLinkSharedScriptComponent : undefined}
    onPromoteScript={hasTasks && editorTarget.component.kind === 'ScriptComponent'
      ? () => promoteScript(editedComponent(editorTarget.component))
      : undefined}
    onOpenWinForms={hooks => handleOpenWinFormsComponent(editedComponent(editorTarget.component), hooks)}
    winFormsDisabledReason={winFormsDisabledReason}
    winFormsOpening={winFormsOpening}
    onClose={() => setEditorTarget(null)}
  />

  if (!hasTasks) {
    return <div className="ssis-eh-empty">
      <div className="ssis-eh-empty-card">
        <div className="ssis-eh-empty-icon" aria-hidden="true">
          <Icon name="ssis-dataflow" />
        </div>
        <h3>No Data Flow Tasks yet</h3>
        <p>
          Add a <strong>Data Flow Task</strong> from the SSIS Toolbox on the Control Flow tab, then double-click it to inspect its pipeline and column lineage here.
        </p>
      </div>
      {componentEditor}
    </div>
  }

  const taskText = (task: (typeof dataFlowTasks)[number]) => `${task.objectName}${taskSessionsRef.current.get(task.id)?.history.isLogicalDirty ? unsavedMark : ''}`
  const anyDataFlowDirty = isLogicalDirty || hasDirtyComponentEditor
  const refreshNeedsSave = !!refreshTargetCompId && !historyRef.current?.hasSavedComponent(refreshTargetCompId)

  const dataFlowActionControls = <>
    <label className="ssis-df-task-picker">
      <Icon name="ssis-dataflow" />
      <span>Data Flow</span>
      <select
        title={activeTask ? taskText(activeTask) : undefined}
        aria-label="Active Data Flow Task"
        value={resolvedTaskId ?? ''}
        onChange={event => onSelectTask(event.target.value)}
      >
        {dataFlowTasks.map(task => <option key={task.id} value={task.id}>{taskText(task)}</option>)}
        {/* The picker is as wide as its widest option, listed or not, so the first edit does not move the bar. */}
        {dataFlowTasks.map(task => <option key={`${task.id}:widest`} hidden disabled value="">{`${task.objectName}${unsavedMark}`}</option>)}
      </select>
    </label>

    <span className="ssis-bar-sep" aria-hidden="true" />

    <button type="button" {...overflowItem} className="ui-button icon-button" title="Undo (Ctrl+Z)" aria-label="Undo Data Flow" disabled={!canUndo} onClick={handleUndo}>
      <Icon name="discard" />
    </button>
    <button type="button" {...overflowItem} className="ui-button icon-button" title="Redo (Ctrl+Y)" aria-label="Redo Data Flow" disabled={!canRedo} onClick={handleRedo}>
      <Icon name="redo" />
    </button>
    <button
      type="button"
      {...overflowItem}
      className="ui-button icon-button"
      title="Delete Selected (Del)"
      aria-label="Delete Selected Component or Path"
      disabled={selectedComponents.size === 0 && selectedPaths.size === 0}
      onClick={() => handleDeleteSelection()}
    >
      <Icon name="trash" />
    </button>

    <span className="ssis-bar-sep" aria-hidden="true" />

    <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" title="Auto-Layout Data Flow (writes only to .varia.json)" onClick={handleAutoLayout}>
      <Icon name="layout" />
      <span>Auto-Layout</span>
    </button>

    <button
      type="button"
      {...overflowItem}
      className={`ui-button${refreshOpen ? ' primary' : ''}`}
      data-control-variant={refreshOpen ? undefined : 'secondary'}
      title={workspaceTrusted
        ? 'Explicitly refresh live column metadata for a Data Flow component'
        : 'Workspace Trust is required to run Metadata Refresh'}
      onClick={() => {
        if (refreshOpen) setRefreshOpen(false)
        else openRefreshDrawer()
      }}
    >
      <Icon name={workspaceTrusted ? 'refresh' : 'lock'} />
      <ReservedLabel text="Refresh Metadata" options={['Refresh Metadata']} />
    </button>

    <span className="ssis-bar-sep" aria-hidden="true" />

    {/* Never folds: in a narrow designer the Toolbox starts closed, and this is how it opens. */}
    <button
      type="button"
      {...toolboxToggleProps('Data Flow Toolbox', toolboxShown, toolboxRoom)}
      onClick={() => setShowToolbox(!toolboxShown)}
    >
      <Icon name="tools" />
    </button>
    <button
      type="button"
      {...overflowItem}
      className={`ui-button icon-button${isLineageOpen ? ' is-active' : ''}`}
      title="Toggle Column Lineage Panel"
      aria-label="Toggle Column Lineage Panel"
      aria-pressed={isLineageOpen}
      onClick={() => {
        if (isLineageOpen) closeLineagePane()
        else revealLineagePane()
      }}
    >
      <Icon name="type-hierarchy" />
    </button>
    <button
      type="button"
      {...overflowItem}
      {...minimapToggleProps(showMinimap, minimapHasRoom)}
      aria-label="Toggle Data Flow Minimap"
      onClick={() => setShowMinimap(v => !v)}
    >
      <Icon name="window" />
    </button>
  </>

  return <div
    className="ssis-df-view"
    data-ssis-designer="canvas"
    data-ssis-package-id={packageGraph.packageId}
    data-ssis-controller-id={controllerKey}
    onFocusCapture={() => { if (active) activateSsisCanvasController(controllerKey) }}
    onPointerDownCapture={() => { if (active) activateSsisCanvasController(controllerKey) }}
  >
    {/* When hosted in PackageDesignerTab (toolbarHost !== undefined), merge Data Flow actions into the shared sub-tab toolbar row without ever mounting the fallback .ssis-df-bar. */}
    {toolbarHost !== undefined ? (toolbarHost ? createPortal(<>
      <span className="ssis-bar-sep" aria-hidden="true" />
      {dataFlowActionControls}
    </>, toolbarHost) : null) : <div className="ssis-df-bar" role="toolbar" aria-label="Data Flow designer toolbar">
      {dataFlowActionControls}

      <div className="ssis-bar-spacer" />

      <DesignerSaveState
        dirty={anyDataFlowDirty}
        dirtyLabel="Unsaved Data Flow"
        dirtyTitle={hasDirtyComponentEditor && !isLogicalDirty ? 'Unsaved changes in an open component editor' : 'Unsaved logical Data Flow changes to .dtsx XML'}
        cleanLabel="Data Flow clean"
        cleanTitle="Clean Git: Data Flow layout lives in .varia.json without dirtying .dtsx"
        layoutSaving={layoutSaving}
        linking={linking}
      />

      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={saving || !anyDataFlowDirty}
        title="Save Data Flow pipeline changes to .dtsx"
        onClick={() => { void saveOpenComponentEditorsAndDataFlow() }}
      >
        <Icon name="save" />
        <ReservedLabel text={saving ? 'Saving…' : 'Save Data Flow'} options={['Saving…', 'Save Data Flow']} />
      </button>
      <ToolbarOverflow />
    </div>}

    {/* Explicit User-Triggered, Workspace-Trust-Gated Metadata Refresh Drawer */}
    {refreshOpen && <section className="ssis-df-refresh-drawer" aria-label="Refresh Component Metadata">
      <div className="ssis-df-refresh-head">
        <span className="ssis-df-refresh-title">
          <Icon name={workspaceTrusted ? 'refresh' : 'lock'} />
          <strong>Refresh Component Metadata</strong>
          <span className={`ssis-pill ${workspaceTrusted ? 'ok' : 'warn'}`}>
            {workspaceTrusted ? 'Trusted Workspace' : 'Restricted Mode'}
          </span>
        </span>
        <button type="button" className="ui-button icon-button" aria-label="Close Metadata Refresh" onClick={() => setRefreshOpen(false)}>
          <Icon name="close" />
        </button>
      </div>

      {!workspaceTrusted && <TrustBanner
        role="alert"
        folderLabel={ownerProject?.name ?? workspaceSolutionName}
        message={<>Metadata Refresh never auto-runs and is blocked in Restricted Mode. Trust the folder to run live SQL Server (<code>sp_describe_first_result_set</code>), Flat File inference, or Windows SSIS Host metadata inspection.</>}
        onTrust={() => { void ssisStudio.trustWorkspace(packageGraph.projectId) }}
      />}

      <div className="ssis-df-refresh-grid">
        <label className="ssis-df-field">
          <span>Component</span>
          <select
            aria-label="Metadata Refresh Target Component"
            value={refreshTargetCompId}
            onChange={event => {
              const id = event.target.value
              setRefreshTargetCompId(id)
              setRefreshFlatFilePath('')
              const comp = model?.components.find(c => c.id === id)
              setRefreshSqlCommand(comp?.sqlCommand ?? '')
              setRefreshTableName(comp?.openRowset ?? '')
            }}
          >
            {(model?.components ?? []).map(comp => <option key={comp.id} value={comp.id}>
              {comp.name} ({comp.displayLabel})
            </option>)}
          </select>
        </label>

        <label className="ssis-df-field">
          <span>SQL Workbench Connection (SQL Server)</span>
          <select
            aria-label="SQL Workbench Connection (SQL Server) for Metadata Refresh"
            value={refreshConnectionId}
            onChange={event => setRefreshConnectionId(event.target.value)}
          >
            <option value="">Auto / Local SSIS Host or Flat File</option>
            {sqlServerConnections.map(conn => <option key={conn.id} value={conn.id}>
              {conn.server}{conn.database ? ` / ${conn.database}` : ''}
            </option>)}
          </select>
        </label>

        <label className="ssis-df-field ssis-df-field-wide">
          <span>SQL Query (optional override)</span>
          <input
            type="text"
            className="ui-field"
            placeholder="SELECT CustomerId, FullName FROM dbo.Customers"
            value={refreshSqlCommand}
            onChange={event => setRefreshSqlCommand(event.target.value)}
          />
        </label>

        <label className="ssis-df-field">
          <span>Table Name (optional, e.g. dbo.Customers)</span>
          <input
            type="text"
            className="ui-field"
            placeholder="dbo.Customers"
            value={refreshTableName}
            onChange={event => setRefreshTableName(event.target.value)}
          />
        </label>

        <label className="ssis-df-field">
          <span>Flat File Path (workspace-contained, optional)</span>
          <input
            type="text"
            className="ui-field"
            placeholder="data/customers.csv"
            value={refreshFlatFilePath}
            onChange={event => setRefreshFlatFilePath(event.target.value)}
          />
        </label>
      </div>

      <div className="ssis-df-refresh-actions">
        <button
          type="button"
          className="ui-button primary"
          disabled={!workspaceTrusted || refreshBusy || !refreshTargetCompId || refreshNeedsSave}
          onClick={() => { void handleRunMetadataRefresh() }}
        >
          <Icon name={refreshBusy ? 'loading' : 'refresh'} spin={refreshBusy} />
          <span>{refreshBusy ? 'Refreshing Metadata…' : 'Run Metadata Refresh'}</span>
        </button>
        <span className="ssis-df-refresh-hint">
          {refreshNeedsSave
            ? 'Save the package and data flow before refreshing metadata for a new component.'
            : 'Explicitly triggered only · Zero plaintext temp files · Fail-closed on encrypted packages'}
        </span>
      </div>
    </section>}

    {/* Main Data Flow Surface: Toolbox | PixiJS Canvas + HUDs + Minimap (Column Lineage lives in the outer right dock) */}
    <div ref={dfBodyRef} className="ssis-df-body">
      {toolboxShown && <>
        <DataFlowToolbox
          width={dfRails.dfToolbox.size}
          disabled={loading || !taskMeta}
          onInsert={handleInsertFromToolbox}
          onInsertExtension={handleInsertExtensionFromToolbox}
          onInsertSharedScript={handleInsertSharedScriptFromToolbox}
          onInsertBlueprint={handleInsertBlueprintFromToolbox}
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
          label="Resize Data Flow Toolbox"
          value={dfRails.dfToolbox.size}
          bounds={DF_TOOLBOX_BOUNDS}
          effectiveMin={dfRails.dfToolbox.effectiveMin}
          effectiveMax={dfRails.dfToolbox.effectiveMax}
          onDragPreview={dfRails.dfToolbox.onDragPreview}
          onCommit={dfRails.dfToolbox.onSizeChange}
          onReset={dfRails.dfToolbox.onSizeReset}
        />
      </>}

      <div className="ssis-df-canvas-wrap">
        {/* P0-15: Keep hostRef permanently mounted with loading/error overlays so task switches & errors never detach WebGL */}
        <div
          className={`ssis-canvas-shell${dropActive ? ' is-drop-active' : ''}`}
          data-ssis-canvas="true"
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.defaultPrevented) return
            const target = event.target instanceof HTMLElement ? event.target : null
            if (target && (target.matches('input, textarea, select') || target.isContentEditable || target.closest('[aria-modal="true"]'))) return
            if (engineRef.current?.cancelInteraction()) {
              event.preventDefault()
              return
            }
            if (selectedComponents.size > 0 || selectedPaths.size > 0) {
              event.preventDefault()
              setSelectedComponents(new Set())
              setSelectedPaths(new Set())
            }
          }}
          onDragOver={event => {
            if (
              event.dataTransfer.types.includes(SSIS_DF_TOOLBOX_BLUEPRINT_MIME)
              || event.dataTransfer.types.includes(SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME)
              || event.dataTransfer.types.includes(SSIS_DF_TOOLBOX_EXT_MIME)
              || event.dataTransfer.types.includes(SSIS_DF_TOOLBOX_MIME)
              || event.dataTransfer.types.includes('text/plain')
            ) {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'copy'
              if (!dropActive) setDropActive(true)
            }
          }}
          onDragLeave={event => {
            if (dropActive && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropActive(false)
            }
          }}
          onDrop={event => {
            setDropActive(false)
            const bpRaw = event.dataTransfer.getData(SSIS_DF_TOOLBOX_BLUEPRINT_MIME)
            if (bpRaw) {
              const parsed = parseBlueprintDragPayload(bpRaw)
              if (parsed) {
                event.preventDefault()
                const eng = engineRef.current
                const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 140, y: 120 }
                handleDropBlueprint(parsed, { x: world.x - 123, y: world.y - 40 })
                return
              }
            }
            const scriptRaw = event.dataTransfer.getData(SSIS_DF_TOOLBOX_SHARED_SCRIPT_MIME)
            if (scriptRaw) {
              const parsed = parseSharedScriptDragPayload(scriptRaw)
              if (parsed) {
                event.preventDefault()
                const eng = engineRef.current
                const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 140, y: 120 }
                const effective: SsisSharedScriptDragPayload = gestures.matches('ssisLibrary.insertCopy', event) ? { ...parsed, mode: 'copy' } : parsed
                handleDropSharedScript(effective, { x: world.x - 123, y: world.y - 40 })
                return
              }
            }
            const extRaw = event.dataTransfer.getData(SSIS_DF_TOOLBOX_EXT_MIME)
            if (extRaw) {
              const parsed = parseExtensionComponentDragPayload(extRaw)
              if (parsed) {
                event.preventDefault()
                const eng = engineRef.current
                const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 140, y: 120 }
                handleDropExtensionComponent(parsed, { x: world.x - 123, y: world.y - 40 })
                return
              }
            }
            const raw = event.dataTransfer.getData(SSIS_DF_TOOLBOX_MIME) || event.dataTransfer.getData('text/plain')
            if (!dfComponentKindSet.has(raw)) return
            event.preventDefault()
            const kind = raw as SsisDataFlowComponentKind
            const eng = engineRef.current
            const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 140, y: 120 }
            handleDropToolboxItem(kind, { x: world.x - 123, y: world.y - 40 })
          }}
        >
          <div
            ref={setSurfaceRef}
            className="ssis-canvas-surface"
            tabIndex={0}
            role="application"
            aria-label="SSIS Data Flow Canvas"
            onContextMenuCapture={event => {
              lastPointerRef.current = { x: event.clientX, y: event.clientY }
            }}
          />
          {/* Read out, since the focus stays on the canvas. Always there, because a region that comes with its text is not announced. */}
          <span className="visually-hidden" role="status" data-ssis-selected-name="">{selectedSingleComp?.name}</span>

          {active && !loading && !loadError && !failed && (selectedSingleComp || selectedSinglePath || selectedComponents.size > 1 || !!activeTrace) && <div className="ssis-canvas-hud-top">
            {(selectedSingleComp || selectedSinglePath || selectedComponents.size > 1) && <div
              className="ssis-selection-hud"
              role="region"
              data-overflow-toolbar=""
              aria-label="Selected Data Flow item"
            >
              {selectedSingleComp && <>
                <span className="ssis-sel-icon" aria-hidden="true">
                  <SsisComponentIcon
                    iconDataUrl={resolveComponentIcon(selectedSingleComp)}
                    fallback={dataFlowToolboxItemForKind(selectedSingleComp.kind).icon}
                    size={16}
                  />
                </span>
                <strong className="ssis-sel-title" title={`${selectedSingleComp.name} (${selectedSingleComp.role} · ${selectedSingleComp.displayLabel})`}>{selectedSingleComp.name}</strong>
                <span className="ssis-sel-kind" {...overflowText}>{selectedSingleComp.role} · {selectedSingleComp.displayLabel}</span>
                {selectedSingleComp.kind === 'ScriptComponent' ? <>
                  <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => editScriptOf(selectedSingleComp.id)}>
                    <Icon name="ssis-script" />
                    <span>Edit Script…</span>
                  </button>
                  <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openComponentEditor(selectedSingleComp.id)}>
                    <Icon name="edit" />
                    <span>Configure…</span>
                  </button>
                </> : <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => openComponentEditor(selectedSingleComp.id)}>
                  <Icon name="edit" />
                  <span>Edit…</span>
                </button>}
                <button
                  type="button"
                  {...overflowItem}
                  className="ui-button"
                  data-control-variant="secondary"
                  title="Inspect component properties (F4)"
                  onClick={() => handleOpenProperties(selectedSingleComp.id)}
                >
                  <Icon name="list-flat" />
                  <span>Properties</span>
                </button>
                <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => startRename(selectedSingleComp.id)}>
                  <span>Rename</span>
                </button>
                <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => openRefreshDrawer(selectedSingleComp.id)}>
                  <Icon name={workspaceTrusted ? 'refresh' : 'lock'} />
                  <span>Refresh Metadata</span>
                </button>
                {selectedSingleComp.kind === 'ScriptComponent' && <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleOpenPromoteScriptComp(selectedSingleComp.id)}>
                  <Icon name="folder-library" />
                  <span>Promote…</span>
                </button>}
                <ToolbarOverflow
                  selectionKey={`df:${selectedSingleComp.id}`}
                  items={[
                    {
                      id: 'extension-props',
                      label: 'Edit Extension Properties…',
                      icon: 'code',
                      disabled: !workspaceTrusted || studioBusy || !taskMeta,
                      title: workspaceTrusted ? 'Inspect and edit custom component properties with Monaco (Tier 1 headless reflection)' : 'Trust this workspace folder before inspecting extensions',
                      onSelect: () => { void handleOpenRemoteExtensionEditor(selectedSingleComp) }
                    },
                    {
                      id: 'winforms',
                      label: 'Open Windows SSIS Editor…',
                      icon: 'ssis-host',
                      disabled: !winFormsSupported || !workspaceTrusted || !!activePackageWinFormsSession || winFormsOpening || !taskMeta,
                      title: winFormsDisabledReason ?? 'Open the Windows SSIS editor (IDtsComponentUI) in Varia.SsisHost',
                      onSelect: () => { void handleOpenWinFormsComponent(selectedSingleComp) }
                    },
                    {
                      id: 'save-blueprint',
                      label: 'Save as Blueprint…',
                      icon: 'layers',
                      onSelect: () => handleOpenSaveBlueprint(selectedSingleComp.id)
                    },
                    {
                      id: 'delete',
                      label: 'Delete',
                      icon: 'trash',
                      onSelect: () => handleDeleteSelection(selectedSingleComp.id)
                    }
                  ] satisfies readonly SelectionOverflowItem[]}
                />
              </>}

              {selectedComponents.size > 1 && <>
                <strong className="ssis-sel-title">{selectedComponents.size} components selected</strong>
                <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleDeleteSelection()}>
                  <Icon name="trash" />
                  <span>Delete All</span>
                </button>
                <ToolbarOverflow
                  selectionKey={`df:multi:${[...selectedComponents].sort().join(',')}`}
                  items={[{
                    id: 'save-blueprint',
                    label: 'Save as Blueprint…',
                    icon: 'layers',
                    onSelect: () => handleOpenSaveBlueprint()
                  }]}
                />
              </>}

              {selectedSinglePath && <>
                <span className={`ssis-pill ${selectedSinglePath.isErrorOutput ? 'err' : 'info'}`}>
                  {selectedSinglePath.isErrorOutput ? 'Error Output Path' : 'Data Flow Path'}
                </span>
                <strong className="ssis-sel-title" title={`${selectedSinglePath.name} (${selectedSinglePath.carriedLineageIds.length} columns carried)`}>{selectedSinglePath.name}</strong>
                <span className="ssis-sel-kind" {...overflowText}>{selectedSinglePath.carriedLineageIds.length} columns carried</span>
                <button
                  type="button"
                  {...overflowItem}
                  className="ui-button"
                  data-control-variant="secondary"
                  title="Inspect path properties (F4)"
                  onClick={() => handleOpenProperties(undefined, selectedSinglePath.id)}
                >
                  <Icon name="list-flat" />
                  <span>Properties</span>
                </button>
                {(() => {
                  const isAttached = attachedViewerPathIds.has(selectedSinglePath.id)
                    || (!!selectedSinglePath.refId && attachedViewerPathIds.has(selectedSinglePath.refId))
                  return <button
                    type="button"
                    {...overflowItem}
                    className={`ui-button${isAttached ? ' primary' : ''}`}
                    data-control-variant={isAttached ? undefined : 'secondary'}
                    title={isAttached ? 'Remove live Data Viewer from this Data Flow path' : 'Attach a live Data Viewer tap to inspect rows on this path during Local Run'}
                    onClick={() => handleAttachDataViewer(selectedSinglePath.id)}
                  >
                    <Icon name={isAttached ? 'debug-disconnect' : 'eye'} />
                    <span>{isAttached ? 'Remove Data Viewer' : 'Attach Data Viewer'}</span>
                  </button>
                })()}
                <button type="button" {...overflowItem} className="ui-button" data-control-variant="secondary" onClick={() => handleDeleteSelection(undefined, selectedSinglePath.id)}>
                  <Icon name="trash" />
                  <span>Delete Path</span>
                </button>
                <ToolbarOverflow selectionKey={`df:${selectedSinglePath.id}`} />
              </>}
            </div>}

            {activeTrace && <div className="ssis-df-lineage-hud" role="status" aria-live="polite">
              <span className="ssis-df-lineage-hud-dot" aria-hidden="true" />
              <span className="ssis-df-lineage-hud-label">Lineage:</span>
              <code className="ssis-df-lineage-hud-col" title={`${activeTrace.columnName} ${activeTrace.formattedType}`}>{activeTrace.columnName}</code>
              <span className="ssis-df-lineage-hud-type" title={activeTrace.formattedType}>{activeTrace.formattedType}</span>
              <span className="ssis-df-lineage-hud-hops">
                {activeTrace.originComponentName}
                <Icon name="arrow-right" />
                {componentCount(activeTrace)}
              </span>
              {activeTrace.errorBranchPathIds.length > 0 && <span className="ssis-pill err">
                Error Output
              </span>}
              <button
                type="button"
                className="ssis-hud-btn"
                title="Clear Lineage Highlight"
                aria-label="Clear Lineage Highlight"
                onClick={() => setActiveLineageId(null)}
              >
                <Icon name="close" />
              </button>
            </div>}
          </div>}

          {active && !loading && !loadError && !failed && renameTarget && <CanvasInlineRename
            target={renameTarget}
            cameraSource={cameraSource}
            onCommit={commitRename}
            onCancel={cancelRename}
            restoreFocus={restoreCanvasFocus}
          />}

          {loading && <div className="ssis-canvas-fallback" role="status">
            <Icon name="loading" spin />
            <span>Loading {activeTask?.objectName ?? 'Data Flow'}…</span>
          </div>}

          {!loading && loadError && <div className="ssis-canvas-fallback is-error" role="alert">
            <div className="ssis-designer-state-title">
              <Icon name="warning" />
              <span>{loadError}</span>
            </div>
            {loadErrorCode && <span className="ssis-designer-state-meta">Error code: {loadErrorCode}</span>}
            <div className="ssis-designer-state-actions">
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { if (resolvedTaskId) taskSessionsRef.current.delete(resolvedTaskId); setLoadRetrySeq(s => s + 1) }}>
                <Icon name="refresh" />
                <span>Retry</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void commands.execute('help.copyDiagnostics', undefined, 'toolbar') }}>
                <Icon name="copy" />
                <span>Copy diagnostics</span>
              </button>
            </div>
          </div>}

          {!loading && !loadError && failed && <div className="ssis-canvas-fallback" role="alert">
            <Icon name="warning" />
            <span>WebGL canvas context was unavailable.</span>
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setRetryCount(c => c + 1)}>
              <Icon name="refresh" />
              <span>Retry canvas</span>
            </button>
          </div>}

          {!loading && !loadError && !failed && (model?.components.length ?? 0) === 0 && <div className="ssis-canvas-empty-hint" aria-live="polite">
            <Icon name="ssis-dataflow" />
            <span>Drag Sources, Transforms, or Destinations from the Data Flow Toolbox onto the canvas.</span>
          </div>}

          {overlayChip}
          {/* Bottom-left Calm Pro Zoom & Mode HUD */}
          <div className="ssis-canvas-hud-bl" role="toolbar" aria-label="Data Flow canvas navigation">
            <button
              type="button"
              className={`ssis-hud-btn${interactionMode === 'select' ? ' is-active' : ''}`}
              title="Select & Marquee Mode (drag empty area to box-select)"
              aria-pressed={interactionMode === 'select'}
              onClick={() => setInteractionMode('select')}
            >
              <Icon name="cursor" />
            </button>
            <button
              type="button"
              className={`ssis-hud-btn${interactionMode === 'pan' ? ' is-active' : ''}`}
              title="Pan Mode (or Middle-click + drag)"
              aria-pressed={interactionMode === 'pan'}
              onClick={() => setInteractionMode('pan')}
            >
              <Icon name="move" />
            </button>
            <span className="ssis-hud-sep" aria-hidden="true" />
            <button type="button" className="ssis-hud-btn" title="Zoom Out (Ctrl+Alt+-)" aria-label="Zoom Out" onClick={() => engineRef.current?.zoom(1 / 1.2)}>
              <Icon name="zoom-out" />
            </button>
            <CanvasZoomPercentButton cameraSource={cameraSource} onResetZoom={handleResetZoom} />
            <button type="button" className="ssis-hud-btn" title="Zoom In (Ctrl+Alt+=)" aria-label="Zoom In" onClick={() => engineRef.current?.zoom(1.2)}>
              <Icon name="zoom-in" />
            </button>
            <button type="button" className="ssis-hud-btn" title="Zoom to Fit (Ctrl+Shift+0)" aria-label="Zoom to Fit" onClick={() => engineRef.current?.zoomToFit()}>
              <Icon name="screen-full" />
            </button>
          </div>

          {/* Bottom-right Interactive <canvas> Minimap (ZERO <svg>) */}
          {showMinimap && !failed && !loading && !loadError && <Minimap
            dataFlowScene={scene}
            activeLineage={activeTrace}
            cameraSource={cameraSource}
            selectedNodes={selectedComponents}
            colors={palette}
            active={active && minimapHasRoom}
            onNavigate={handleMinimapNavigate}
          />}
        </div>

        {propagationDrawerOpen && propagationPlan && <SchemaPropagationDrawer
          plan={propagationPlan}
          applying={propagationBusy}
          error={propagationError}
          onApply={ids => { void handleApplySchemaPropagation(ids) }}
          onClose={() => setPropagationDrawerOpen(false)}
          onFocusComponent={refId => handleFocusComponent(model?.components.find(comp => comp.refId === refId)?.id ?? refId)}
        />}
      </div>

      {bindingDrawer && <CanvasBindingDrawer
        title={bindingDrawer.scriptName}
        containerWidth={dfBodyWidth}
        getContainerWidth={() => dfBodyRef.current?.clientWidth || dfBodyWidth}
        onClose={() => setBindingDrawer(null)}
      >
        <ScriptBindingInspector
          scriptName={bindingDrawer.scriptName}
          sourcePath={bindingDrawer.sourcePath}
          kind="scriptComponent"
          isLinked={bindingDrawer.isLinked}
          trusted={workspaceTrusted}
          usageSummary={sharedScripts.find(s => s.sourcePath === bindingDrawer.sourcePath)?.usageSummary}
          usages={sharedScripts.find(s => s.sourcePath === bindingDrawer.sourcePath)?.usages}
          contractScan={bindingDrawer.scan}
          loading={bindingDrawer.loading}
          saving={bindingDrawer.saving}
          detaching={bindingDrawer.detaching}
          canEditBindings={!!packageGraph.projectId}
          canDetach={!!packageGraph.projectId && bindingDrawer.isLinked}
          onSaveBindings={async next => {
            if (!packageGraph.projectId || refuseEdit()) return false
            setBindingDrawer(prev => (prev ? { ...prev, saving: true } : null))
            try {
              await ssisStudio.updateScriptBindings({
                projectId: packageGraph.projectId,
                packageId: packageGraph.packageId,
                targetId: bindingDrawer.targetId,
                sourcePath: bindingDrawer.sourcePath,
                isLinked: bindingDrawer.isLinked,
                variableBindings: next.variableBindings,
                inputColumnBindings: next.inputColumnBindings,
                outputColumnBindings: next.outputColumnBindings
              })
              const refreshed = await ssisStudio.scanScriptContract({
                projectId: packageGraph.projectId,
                packageId: packageGraph.packageId,
                sourcePath: bindingDrawer.sourcePath,
                targetId: bindingDrawer.targetId
              })
              if (mountedRef.current) {
                setBindingDrawer(prev => (prev ? { ...prev, scan: refreshed, saving: false } : null))
              }
              return true
            } catch (err) {
              if (mountedRef.current) {
                setSaveError(err instanceof Error ? err.message : 'Could not update Script Component bindings.')
                setBindingDrawer(prev => (prev ? { ...prev, saving: false } : null))
              }
              return false
            }
          }}
          onDetach={() => { void handleDetachScriptComp(bindingDrawer.targetId) }}
        />
      </CanvasBindingDrawer>}
    </div>

    {pendingScriptDrop && <ModalPortal><SelectScriptComponentTypeModal
      defaultName={(() => {
        const names = new Set((model?.components ?? []).map(c => c.name.toLowerCase()))
        if (!names.has('script component')) return 'Script Component'
        let n = 2
        while (names.has(`script component ${n}`)) n++
        return `Script Component ${n}`
      })()}
      onConfirm={handleConfirmScriptComponentType}
      onCancel={() => setPendingScriptDrop(null)}
    /></ModalPortal>}

    {componentEditor}

    {promoteScriptComp && <ModalPortal><PromoteSharedScriptModal
      scriptName={promoteScriptComp.name}
      kind="scriptComponent"
      packageName={packageGraph.packageName}
      solutionName={workspaceSolutionName || undefined}
      defaultSharedName={promoteScriptComp.name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'SharedScriptComponent'}
      existingSharedNames={sharedScripts.map(s => s.name)}
      onPromote={payload => withoutLink(async () => {
        if (packageDirtyRef.current && onEnsurePackageSavedRef.current) {
          const pkgOk = await onEnsurePackageSavedRef.current()
          if (!pkgOk) return { ok: false, error: 'Could not save package changes before promoting to a shared script.' }
        }
        if (historyRef.current?.isLogicalDirty) {
          const dfOk = await saveLogicalDataFlow()
          if (!dfOk) return { ok: false, error: 'Could not save Data Flow changes before promoting to a shared script.' }
        }
        const canonicalComp = findSavedComponent(historyRef.current?.current.components ?? [], promoteScriptComp) ?? promoteScriptComp
        const targetId = canonicalComp.refId || canonicalComp.id
        const cleanGitMode = !readAuthoritativeSidecar().seededFromDesignTime
        const chosenTier = initialTierByCompRef.current.get(promoteScriptComp.id)
        try {
          await ssisStudio.ensureScriptExternalized({
            ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
            packageId: packageGraph.packageId,
            targetId,
            role: canonicalComp.role,
            ...(chosenTier ? { tier: chosenTier } : {}),
            cleanGitMode
          })
          initialTierByCompRef.current.delete(promoteScriptComp.id)
          initialTierByCompRef.current.delete(canonicalComp.id)
          const res = await ssisStudio.promoteScriptToShared({
            ...(packageGraph.projectId ? { projectId: packageGraph.projectId } : {}),
            packageId: packageGraph.packageId,
            targetId,
            sharedName: payload.sharedName,
            removeLocalFolder: payload.removeLocalFolder,
            cleanGitMode
          })
          if (mountedRef.current) {
            setPromoteScriptComp(null)
            setRefreshNotice({ kind: 'ok', text: `Promoted "${canonicalComp.name}" to shared script ${res.newSourcePath}.` })
          }
          return { ok: true }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Could not promote Script Component to shared library.'
          return {
            ok: false,
            error: message,
            ...(/already exists/i.test(message) ? { code: 'ALREADY_EXISTS' } : {})
          }
        }
      })}
      onClose={() => setPromoteScriptComp(null)}
    /></ModalPortal>}
    {saveBlueprintOpen && model && resolvedTaskId && <ModalPortal><SaveBlueprintModal
      kind="dataFlow"
      selectedLabels={saveBlueprintIds.map(id => model.components.find(c => c.id === id)?.name ?? id)}
      defaultName={saveBlueprintIds.length === 1 ? (model.components.find(c => c.id === saveBlueprintIds[0]!)?.name ?? '') : ''}
      onSave={async ({ name, version, description }) => {
        await ssisStudio.saveBlueprint({
          packageId: packageGraph.packageId,
          kind: 'dataFlow',
          name,
          version,
          description,
          taskId: resolvedTaskId,
          selectedIds: saveBlueprintIds,
          components: toComponentEdits(model.components),
          paths: toPathEdits(model.paths)
        })
        if (mountedRef.current) {
          setRefreshNotice({ kind: 'ok', text: `Saved Data Flow blueprint "${name}" (v${version}) to blueprints/${name}/.` })
        }
      }}
      onClose={() => setSaveBlueprintOpen(false)}
    /></ModalPortal>}

    {instantiateRequest && model && resolvedTaskId && <ModalPortal><BlueprintInstantiateModal
      blueprint={instantiateRequest.blueprint}
      availableBlueprints={blueprints.filter(bp => bp.kind === 'dataFlow')}
      onSelectBlueprint={name => {
        const next = blueprints.find(bp => bp.name === name && bp.kind === 'dataFlow')
        if (next) setInstantiateRequest(prev => (prev ? { ...prev, blueprint: next } : null))
      }}
      connections={availableConnections}
      upstreamColumns={upstreamColumnOptions}
      onInstantiate={bindings => withoutLink(async () => {
        const targetTaskId = resolvedTaskId
        const targetHistory = historyRef.current
        const targetGen = loadGenerationRef.current
        const dropPos = instantiateRequest.position
        const result = await ssisStudio.instantiateBlueprint({
          packageId: packageGraph.packageId,
          blueprintName: bindings.blueprintName,
          dropX: dropPos.x,
          dropY: dropPos.y,
          taskId: targetTaskId,
          ...(bindings.namePrefix ? { namePrefix: bindings.namePrefix } : {}),
          connectionBindings: bindings.connectionBindings,
          parameterBindings: bindings.parameterBindings,
          variableBindings: bindings.variableBindings,
          inputColumnBindings: bindings.inputColumnBindings,
          components: toComponentEdits(targetHistory?.current.components ?? model.components),
          paths: toPathEdits(targetHistory?.current.paths ?? model.paths)
        })
        // H-13: Never commit blueprint nodes into a different Data Flow task if user switched while in flight.
        if (
          !mountedRef.current
          || !result.dataFlow
          || historyRef.current !== targetHistory
          || loadGenerationRef.current !== targetGen
          || currentSessionTaskIdRef.current !== targetTaskId
        ) {
          return
        }
        const nextGraph = ofOpenTask(result.dataFlow), savedRefId = result.dataFlow.taskRefId
        const inOpenTask = (id: string) => remapTaskRefId(id, savedRefId, nextGraph.taskRefId)
        const addedLayoutNodes = result.addedLayoutNodes && Object.fromEntries(Object.entries(result.addedLayoutNodes).map(([id, box]) => [inOpenTask(id), box]))
        // P1-48: Merge result.addedLayoutNodes so blueprint drop (dropX, dropY) placement is honored!
        commitMutation('logical', cur => applyPropagationSnapshotToModel(cur, nextGraph, addedLayoutNodes))
        const layoutKey = nextGraph.taskRefId || targetTaskId
        const mergedTaskLayout = historyRef.current?.current.layout ?? nextGraph.taskLayout
        mergeTaskLayoutIntoSidecar(layoutKey, mergedTaskLayout, nextGraph.layout.seededFromDesignTime)
        const members = new Set(result.instanceRef.memberIds.map(inOpenTask)), added = new Set(nextGraph.components.filter(comp => members.has(comp.id)).map(comp => comp.refId))
        if (added.size > 0) selectAdded((historyRef.current?.current.components ?? []).filter(comp => added.has(comp.refId)).map(comp => comp.id))
        setRefreshNotice({
          kind: 'ok',
          text: `Inserted Data Flow blueprint "${bindings.blueprintName}" as a single undoable operation.`
        })
      })}
      onClose={() => setInstantiateRequest(null)}
    /></ModalPortal>}
  </div>
}

export function registerDefaultSsisDataFlowView(): () => void {
  return registerSsisDataFlowView(props => <DataFlowView {...props} />)
}

// Self-register into PR 3A's PackageDesignerTab extension slot when imported by Shell.tsx
registerDefaultSsisDataFlowView()
