// Package Designer Tab: hosts Control Flow, Data Flow (PR 3B slot), and Event Handlers sub-tabs,
// Clean-Git .varia.json vs .dtsx separation, Undo/Redo, Toolbox, Minimap, and quick Calm Pro selection bar (PR 3A).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openExpressionEditor } from '../../../../shared/ssis-studio/expression-hook'
import {
  ssisConstraintEvalOps,
  ssisConstraintValues,
  toolboxItemForKind,
  type SsisCanvasLayoutDto,
  type SsisConstraintEvalOp,
  type SsisConstraintValue,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisExecutableKind,
  type SsisLayoutSidecarDto,
  type SsisPackageGraphDto,
  type SsisPrecedenceConstraintDto
} from '../../../../shared/ssis-studio/graph'
import { useServiceSnapshot, useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import type { Camera } from '../../plans/geometry'
import {
  CONTAINER_HEADER_HEIGHT,
  ControlFlowHistory,
  addExecutableFromToolbox,
  addExtensionTaskFromToolbox,
  addPrecedenceConstraint,
  autoLayoutCanvasOnly,
  buildControlFlowScene,
  createEventHandler,
  deleteGraphSelection,
  findExecutableById,
  listEventHandlerTargets,
  moveNodesLayoutOnly,
  rekeySidecarLayoutsOnRename,
  renameExecutable,
  replaceConstraintInScope,
  replaceExecutableInScope,
  toggleContainerCollapsedLayoutOnly,
  toggleExecutablesDisabled,
  updatePrecedenceConstraint,
  type ConstraintPatch,
  type GraphScopeState,
  type PackageDesignerModel,
  type Point
} from './ControlFlowGraph'
import {
  buildExtensionIconIndex,
  resolveExtensionTaskIcon,
  type SsisExtensionTaskView
} from '../../../../shared/ssis-studio/extensions'
import ControlFlowCanvasView, { type ControlFlowCanvasHandle } from './ControlFlowCanvasView'
import EventHandlersView from './EventHandlersView'
import Toolbox from './Toolbox'
import SsisComponentIcon from '../SsisComponentIcon'
import AttachDebuggerBanner from '../AttachDebuggerBanner'
import RunBar, { ExecutionOutputDock, type ExecutionDockTab } from '../RunBar'
import type { SsisDiagnosticItem } from '../../../../shared/ssis-studio/diagnostics'
import {
  activateSsisCanvasController,
  getSsisDataFlowView,
  registerSsisCanvasController
} from './canvas-registry'
import SsisEditorModal, { type SsisEditorModalTarget } from '../editors/SsisEditorModal'
import { resolveExecutableEditorRoute } from '../editors/editor-router'

export type PackageSubTab = 'controlFlow' | 'dataFlow' | 'eventHandlers'

export interface SsisPackageNavigationRequest {
  readonly seq: number
  readonly subTab: PackageSubTab
  readonly dataFlowTaskId?: string
  readonly nodeId?: string
}

export interface PackageDesignerTabProps {
  readonly packageId: string
  readonly packageName: string
  readonly projectId?: string
  readonly initialSubTab?: PackageSubTab
  readonly navigationRequest?: SsisPackageNavigationRequest
}

const emptyCanvasLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: [] }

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

function collectDataFlowTasks(list: readonly SsisExecutableDto[], out: SsisExecutableDto[] = []): SsisExecutableDto[] {
  for (const exec of list) {
    if (exec.hasDataFlow || exec.kind === 'DataFlow') out.push(exec)
    if (exec.executables.length > 0) collectDataFlowTasks(exec.executables, out)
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
  navigationRequest
}: PackageDesignerTabProps) {
  const { platform, ssisStudio } = useWorkbench()
  const studioState = useServiceSnapshot(ssisStudio)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [winFormsNotice, setWinFormsNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [layoutSaving, setLayoutSaving] = useState(false)
  const [graphMeta, setGraphMeta] = useState<Pick<SsisPackageGraphDto, 'packageName' | 'relativePath' | 'dtsId' | 'refId' | 'protectionLevel'> | null>(null)

  const historyRef = useRef<ControlFlowHistory | null>(null)
  const [model, setModel] = useState<PackageDesignerModel | null>(null)
  const [revisionTick, setRevisionTick] = useState(0)

  const [subTab, setSubTab] = useState<PackageSubTab>(initialSubTab)
  const [selectedNodes, setSelectedNodes] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedConstraints, setSelectedConstraints] = useState<ReadonlySet<string>>(() => new Set())
  const [interactionMode, setInteractionMode] = useState<'select' | 'pan'>('select')
  const [showToolbox, setShowToolbox] = useState(true)
  const [showMinimap, setShowMinimap] = useState(true)
  const [activeDataFlowId, setActiveDataFlowId] = useState<string | null>(null)
  const [pauseAtStart, setPauseAtStart] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const [activeDockTab, setActiveDockTab] = useState<ExecutionDockTab>('output')
  const [execNotice, setExecNotice] = useState('')
  const [execActionBusy, setExecActionBusy] = useState(false)
  const [startingExecution, setStartingExecution] = useState(false)
  const startingExecutionRef = useRef(false)

  // Event Handlers tab state
  const [ehTargetId, setEhTargetId] = useState('__package__')
  const [ehEventName, setEhEventName] = useState('OnError')

  const lastNavSeqRef = useRef(0)
  useEffect(() => {
    if (!model || !navigationRequest || navigationRequest.seq === lastNavSeqRef.current) return
    lastNavSeqRef.current = navigationRequest.seq
    setSubTab(navigationRequest.subTab)
    if (navigationRequest.subTab === 'dataFlow' && navigationRequest.dataFlowTaskId) {
      setActiveDataFlowId(navigationRequest.dataFlowTaskId)
    } else if (navigationRequest.subTab === 'controlFlow' && navigationRequest.nodeId) {
      setSelectedNodes(new Set([navigationRequest.nodeId]))
    } else if (navigationRequest.subTab === 'eventHandlers') {
      if (navigationRequest.nodeId) setEhTargetId(navigationRequest.nodeId)
      setEhEventName('OnError')
    }
  }, [model, navigationRequest])

  // Inline rename input state
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  // Local draft for constraint expression input so typing does not push an Undo entry per keystroke
  const [exprDraft, setExprDraft] = useState('')
  // Active PR 3C-1 Calm Pro native editor / GenericPropertyGrid modal target
  const [editorTarget, setEditorTarget] = useState<SsisEditorModalTarget | null>(null)

  const canvasHandleRef = useRef<ControlFlowCanvasHandle | null>(null)
  const layoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingLayoutRef = useRef<SsisLayoutSidecarDto | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (layoutTimerRef.current) {
        clearTimeout(layoutTimerRef.current)
        layoutTimerRef.current = null
        // Flush any pending debounced .varia.json layout save cleanly on unmount
        const pending = pendingLayoutRef.current
        pendingLayoutRef.current = null
        if (pending) {
          void ssisStudio.savePackageLayout({ packageId, layout: pending }).catch(() => {})
        }
      }
    }
  }, [packageId, ssisStudio])

  // Load package graph from backend via SsisStudioService
  const reloadPackageGraph = useCallback(async () => {
    const loaded = await ssisStudio.loadPackageGraph(packageId)
    if (!mountedRef.current) return
    const nextModel: PackageDesignerModel = {
      executables: loaded.executables,
      precedenceConstraints: loaded.precedenceConstraints,
      eventHandlers: loaded.eventHandlers,
      layout: loaded.layout
    }
    historyRef.current = new ControlFlowHistory(nextModel)
    setGraphMeta({
      packageName: loaded.packageName,
      relativePath: loaded.relativePath,
      dtsId: loaded.dtsId,
      refId: loaded.refId,
      protectionLevel: loaded.protectionLevel
    })
    setModel(nextModel)
    const dfTasks = collectDataFlowTasks(loaded.executables)
    setActiveDataFlowId(prev => (prev && dfTasks.some(t => t.id === prev) ? prev : (dfTasks[0]?.id ?? null)))
    setRevisionTick(t => t + 1)
  }, [packageId, ssisStudio])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError('')
    void ssisStudio.loadPackageGraph(packageId).then(loaded => {
      if (cancelled) return
      const initial: PackageDesignerModel = {
        executables: loaded.executables,
        precedenceConstraints: loaded.precedenceConstraints,
        eventHandlers: loaded.eventHandlers,
        layout: loaded.layout
      }
      historyRef.current = new ControlFlowHistory(initial)
      setGraphMeta({
        packageName: loaded.packageName,
        relativePath: loaded.relativePath,
        dtsId: loaded.dtsId,
        refId: loaded.refId,
        protectionLevel: loaded.protectionLevel
      })
      setModel(initial)
      setSelectedNodes(new Set())
      setSelectedConstraints(new Set())
      const dfTasks = collectDataFlowTasks(loaded.executables)
      setActiveDataFlowId(dfTasks[0]?.id ?? null)
      setRevisionTick(t => t + 1)
      setLoading(false)
      // Run 100% offline zero-COM static linter on open (safe in Restricted Mode; NEVER auto-runs live COM Validate).
      void ssisStudio.lintPackage(packageId)
    }).catch(error => {
      if (cancelled) return
      setLoadError(error instanceof Error ? error.message : 'Could not load SSIS package.')
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [packageId, ssisStudio])

  // Debounced Clean-Git layout-only save (writes strictly to .varia/<Package>.dtsx.varia.json, NEVER touches .dtsx!)
  const scheduleLayoutSave = useCallback((nextLayout: SsisLayoutSidecarDto) => {
    if (layoutTimerRef.current) clearTimeout(layoutTimerRef.current)
    pendingLayoutRef.current = nextLayout
    layoutTimerRef.current = setTimeout(() => {
      layoutTimerRef.current = null
      pendingLayoutRef.current = null
      if (!mountedRef.current) return
      const savedLayoutRev = historyRef.current?.layoutRevision
      setLayoutSaving(true)
      void ssisStudio.savePackageLayout({ packageId, layout: nextLayout }).then(() => {
        if (!mountedRef.current) return
        if (historyRef.current && historyRef.current.layoutRevision === savedLayoutRev) {
          historyRef.current.markLayoutSaved()
        }
        setLayoutSaving(false)
        setRevisionTick(t => t + 1)
      }).catch(error => {
        if (!mountedRef.current) return
        setLayoutSaving(false)
        setSaveError(error instanceof Error ? error.message : 'Could not save canvas layout sidecar.')
      })
    }, 350)
  }, [packageId, ssisStudio])

  const saveLogicalPackage = useCallback(async (): Promise<boolean> => {
    const hist = historyRef.current
    if (!hist) return true
    if (layoutTimerRef.current) {
      clearTimeout(layoutTimerRef.current)
      layoutTimerRef.current = null
    }
    pendingLayoutRef.current = null
    const cur = hist.current
    const savedLogicalRev = hist.logicalRevision
    const savedLayoutRev = hist.layoutRevision
    setSaving(true)
    setSaveError('')
    try {
      await ssisStudio.savePackageGraph({
        packageId,
        executables: cur.executables,
        precedenceConstraints: cur.precedenceConstraints,
        eventHandlers: cur.eventHandlers,
        layout: cur.layout,
        cleanGitMode: !cur.layout.seededFromDesignTime
      })
      if (!mountedRef.current) return true
      if (hist.logicalRevision === savedLogicalRev) {
        hist.markLogicalSaved()
        ssisStudio.markDocumentClean(`pkg:${packageId}`)
      }
      if (hist.layoutRevision === savedLayoutRev) {
        hist.markLayoutSaved()
      }
      setSaving(false)
      setRevisionTick(t => t + 1)
      void ssisStudio.lintPackage(packageId)
      return true
    } catch (error) {
      if (mountedRef.current) {
        setSaving(false)
        setSaveError(error instanceof Error ? error.message : 'Could not save SSIS package.')
      }
      return false
    }
  }, [packageId, ssisStudio])

  const isLogicalDirty = historyRef.current?.isLogicalDirty ?? false
  const logicalRevision = historyRef.current?.logicalRevision ?? 0

  // Integrate with PR 2A's dirty SSIS close guard ONLY when logical .dtsx XML is dirty (Clean Git!)
  useEffect(() => {
    if (!isLogicalDirty) {
      ssisStudio.markDocumentClean(`pkg:${packageId}`)
      return
    }
    const disp = ssisStudio.registerDirtyDocument({
      id: `pkg:${packageId}`,
      name: graphMeta?.packageName ? `${graphMeta.packageName}.dtsx` : packageName,
      projectId,
      revision: logicalRevision
    }, saveLogicalPackage)
    return () => disp.dispose()
  }, [isLogicalDirty, logicalRevision, packageId, packageName, projectId, graphMeta?.packageName, ssisStudio, saveLogicalPackage])

  // Helpers to read/write the currently active scope (Control Flow root vs active Event Handler)
  const activeScope = useMemo((): {
    readonly scopeKey: string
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
    if (!hist || !graphMeta) return
    const cur = hist.current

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
      const baseLayout: SsisLayoutSidecarDto = { ...cur.layout, controlFlow: nextScope.layout }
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
      hist.pushLogical(nextModel)
    } else {
      hist.pushLayout(nextModel)
      scheduleLayoutSave(nextModel.layout)
    }
    setModel(nextModel)
    setRevisionTick(t => t + 1)
  }, [graphMeta, subTab, ehTargetId, ehEventName, scheduleLayoutSave])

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

  const handleUndo = useCallback(() => {
    const hist = historyRef.current
    if (!hist) return
    const beforeLayout = hist.current.layout
    const prev = hist.undo()
    if (!prev) return
    setModel(prev)
    pruneSelectionAgainst(prev)
    setRevisionTick(t => t + 1)
    if (hist.isLayoutDirty && prev.layout !== beforeLayout) {
      scheduleLayoutSave(prev.layout)
    }
  }, [scheduleLayoutSave, pruneSelectionAgainst])

  const handleRedo = useCallback(() => {
    const hist = historyRef.current
    if (!hist) return
    const beforeLayout = hist.current.layout
    const next = hist.redo()
    if (!next) return
    setModel(next)
    pruneSelectionAgainst(next)
    setRevisionTick(t => t + 1)
    if (hist.isLayoutDirty && next.layout !== beforeLayout) {
      scheduleLayoutSave(next.layout)
    }
  }, [scheduleLayoutSave, pruneSelectionAgainst])

  const handleDropToolboxItem = useCallback((kind: SsisExecutableKind, position: Point, parentContainerId: string | null) => {
    let createdId = ''
    commitScopeMutation('logical', (scope, scopeKey) => {
      const res = addExecutableFromToolbox(scope, kind, position, parentContainerId, scopeKey)
      createdId = res.created.id
      return res.state
    })
    if (createdId) {
      setSelectedNodes(new Set([createdId]))
      setSelectedConstraints(new Set())
    }
  }, [commitScopeMutation])

  const handleDropExtensionTask = useCallback((extension: SsisExtensionTaskView, position: Point, parentContainerId: string | null) => {
    let createdId = ''
    commitScopeMutation('logical', (scope, scopeKey) => {
      const res = addExtensionTaskFromToolbox(scope, extension, position, parentContainerId, scopeKey)
      createdId = res.created.id
      return res.state
    })
    if (createdId) {
      setSelectedNodes(new Set([createdId]))
      setSelectedConstraints(new Set())
    }
  }, [commitScopeMutation])

  const computeNextToolboxInsertTarget = useCallback((): { readonly position: Point; readonly parentId: string | null } => {
    const center = canvasHandleRef.current?.getViewportCenterWorld() ?? { x: 160, y: 120 }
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
  }, [selectedNodes, activeScope])

  const handleInsertFromToolbox = useCallback((kind: SsisExecutableKind) => {
    const { position, parentId } = computeNextToolboxInsertTarget()
    handleDropToolboxItem(kind, position, parentId)
  }, [computeNextToolboxInsertTarget, handleDropToolboxItem])

  const handleInsertExtensionFromToolbox = useCallback((extension: SsisExtensionTaskView) => {
    const { position, parentId } = computeNextToolboxInsertTarget()
    handleDropExtensionTask(extension, position, parentId)
  }, [computeNextToolboxInsertTarget, handleDropExtensionTask])

  const handleCommitDrag = useCallback((dx: number, dy: number) => {
    if (selectedNodes.size === 0 || (dx === 0 && dy === 0)) return
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: moveNodesLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, selectedNodes, dx, dy, scopeKey)
    }))
  }, [selectedNodes, commitScopeMutation])

  const handleToggleContainerCollapse = useCallback((containerId: string) => {
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: toggleContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, containerId, scopeKey)
    }))
  }, [commitScopeMutation])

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
    if (nodesToDelete.size === 0 && constraintsToDelete.size === 0) return
    commitScopeMutation('logical', scope => deleteGraphSelection(scope, nodesToDelete, constraintsToDelete))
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
  }, [selectedNodes, selectedConstraints, commitScopeMutation])

  const handleSelectAll = useCallback(() => {
    if (!activeScope) return
    setSelectedNodes(new Set(collectAllNodeIds(activeScope.state.executables)))
    setSelectedConstraints(new Set())
  }, [activeScope])

  const handleAutoLayout = useCallback(() => {
    commitScopeMutation('layout', (scope, scopeKey) => ({
      ...scope,
      layout: autoLayoutCanvasOnly(scope.executables, scope.precedenceConstraints, scope.layout, scopeKey)
    }))
    requestAnimationFrame(() => canvasHandleRef.current?.zoomToFit())
  }, [commitScopeMutation])

  const handleToggleDisable = useCallback((targetNodeId?: string) => {
    const ids = targetNodeId ? new Set([targetNodeId]) : selectedNodes
    if (ids.size === 0) return
    commitScopeMutation('logical', scope => toggleExecutablesDisabled(scope, ids))
  }, [selectedNodes, commitScopeMutation])

  const handleUpdateConstraint = useCallback((constraintId: string, patch: ConstraintPatch) => {
    commitScopeMutation('logical', scope => updatePrecedenceConstraint(scope, constraintId, patch))
  }, [commitScopeMutation])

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

    setEditorTarget({
      kind: 'executable',
      executable: exec,
      forceGeneric: options?.forceGeneric,
      onApply: updated => {
        let oldRefId = ''
        let newRefId = ''
        commitScopeMutation(
          'logical',
          scope => {
            const before = findExecutableById(scope.executables, updated.id)
            const next = replaceExecutableInScope(scope, updated)
            if (next !== scope && before) {
              const after = findExecutableById(next.executables, updated.id)
              oldRefId = before.refId
              newRefId = after?.refId ?? ''
            }
            return next
          },
          sidecar => rekeySidecarLayoutsOnRename(sidecar, oldRefId, newRefId)
        )
      }
    })
  }, [selectedNodes, activeScope, commitScopeMutation])

  const openConstraintEditor = useCallback((constraintId?: string) => {
    const id = constraintId ?? (selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
    if (!id || !activeScope) return
    const pc = findConstraintById(activeScope.state.executables, activeScope.state.precedenceConstraints, id)
    if (!pc) return
    const findLabel = (refId: string): string => {
      const walk = (list: readonly SsisExecutableDto[]): string | undefined => {
        for (const e of list) {
          if (e.refId === refId || e.id === refId) return e.objectName
          const nested = walk(e.executables)
          if (nested) return nested
        }
        return undefined
      }
      return walk(activeScope.state.executables) ?? refId
    }
    setEditorTarget({
      kind: 'constraint',
      constraint: pc,
      fromLabel: findLabel(pc.fromRefId),
      toLabel: findLabel(pc.toRefId),
      onApply: updated => {
        commitScopeMutation('logical', scope => replaceConstraintInScope(scope, updated))
      }
    })
  }, [selectedConstraints, activeScope, commitScopeMutation])

  const handleViewportChanged = useCallback((camera: Camera) => {
    const hist = historyRef.current
    if (!hist || !graphMeta) return
    const cur = hist.current
    const vp = { x: Math.round(camera.x), y: Math.round(camera.y), zoom: Math.round(camera.scale * 1000) / 1000 }
    let nextLayout: SsisLayoutSidecarDto
    if (subTab === 'controlFlow') {
      nextLayout = { ...cur.layout, controlFlow: { ...cur.layout.controlFlow, viewport: vp } }
    } else if (subTab === 'eventHandlers' && activeScope) {
      const existing = cur.layout.eventHandlers[activeScope.scopeKey] ?? emptyCanvasLayout
      nextLayout = {
        ...cur.layout,
        eventHandlers: { ...cur.layout.eventHandlers, [activeScope.scopeKey]: { ...existing, viewport: vp } }
      }
    } else {
      return
    }
    hist.replaceLayoutInPlace(nextLayout)
    scheduleLayoutSave(nextLayout)
  }, [graphMeta, subTab, activeScope, scheduleLayoutSave])

  const handleCreateEventHandler = useCallback((targetId: string, targetRefId: string, eventName: string) => {
    const hist = historyRef.current
    if (!hist) return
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
  }, [])

  const handleDeleteEventHandler = useCallback((targetId: string, eventName: string) => {
    const hist = historyRef.current
    if (!hist) return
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
  }, [])

  const startRename = useCallback((targetNodeId?: string) => {
    const id = targetNodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec) return
    setRenamingNodeId(exec.id)
    setRenameDraft(exec.objectName)
  }, [selectedNodes, activeScope])

  const commitRename = useCallback(() => {
    if (!renamingNodeId) return
    const trimmed = renameDraft.trim()
    if (trimmed) {
      let oldRefId = ''
      let newRefId = ''
      commitScopeMutation(
        'logical',
        scope => {
          const before = findExecutableById(scope.executables, renamingNodeId)
          const next = renameExecutable(scope, renamingNodeId, trimmed)
          if (next !== scope && before) {
            const after = findExecutableById(next.executables, renamingNodeId)
            oldRefId = before.refId
            newRefId = after?.refId ?? ''
          }
          return next
        },
        sidecar => rekeySidecarLayoutsOnRename(sidecar, oldRefId, newRefId)
      )
    }
    setRenamingNodeId(null)
  }, [renamingNodeId, renameDraft, commitScopeMutation])

  const ownerProject = useMemo(
    () => (projectId ? studioState.workspace.projects.find(p => p.id === projectId) : undefined),
    [projectId, studioState.workspace.projects]
  )
  const projectTrusted = ownerProject ? ownerProject.trusted : studioState.workspace.trusted
  const winFormsSupported = platform === 'win32' && studioState.workspace.hostState.supported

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
    if (!winFormsSupported || !projectTrusted) return
    if (autoScannedTargetKeyRef.current === expectedExtensionsTargetKey) return
    if (studioState.extensions !== null && studioState.extensionsTargetKey === expectedExtensionsTargetKey) {
      autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
      return
    }
    autoScannedTargetKeyRef.current = expectedExtensionsTargetKey
    void ssisStudio.listExtensions(projectId ? { projectId } : undefined).catch(() => {})
  }, [
    winFormsSupported,
    projectTrusted,
    studioState.extensions,
    studioState.extensionsTargetKey,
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
    () => buildExtensionIconIndex(studioState.extensions),
    [studioState.extensions]
  )
  const resolveTaskIcon = useCallback(
    (exec: SsisExecutableDto) => resolveExtensionTaskIcon(extensionIconIndex, exec),
    [extensionIconIndex]
  )
  const winFormsDisabledReason = !winFormsSupported
    ? 'Native Windows SSIS editors (WinForms IDtsTaskUI) require Windows with Varia.SsisHost.'
    : !projectTrusted
      ? 'This workspace is in Restricted Mode. Trust the folder before opening native Windows SSIS editors.'
      : studioState.winFormsSession
        ? 'Another native Windows SSIS editor dialog is currently open.'
        : undefined

  const execState = studioState.executionsByPackage[packageId]
  const execStatus = execState?.status ?? 'idle'
  const diagState = studioState.diagnosticsByPackage[packageId]
  const linterDiagnostics = diagState?.linterDiagnostics ?? []
  const validationDiagnostics = diagState?.validationDiagnostics ?? []
  const problemSummary = useMemo(() => {
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const d of validationDiagnostics) {
      if (d.severity === 'error') errors++
      else if (d.severity === 'warning') warnings++
      else infos++
    }
    for (const d of linterDiagnostics) {
      if (d.severity === 'error') errors++
      else if (d.severity === 'warning') warnings++
      else infos++
    }
    return { errors, warnings, infos }
  }, [linterDiagnostics, validationDiagnostics])

  const runDisabledReason = !projectTrusted
    ? 'This workspace is in Restricted Mode. Trust the workspace folder before running packages locally.'
    : undefined
  const validateDisabledReason = !projectTrusted
    ? 'This workspace is in Restricted Mode. Trust the workspace folder before running live COM Validate Package.'
    : undefined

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
    setActiveDockTab('problems')
    setOutputOpen(true)
    try {
      if (historyRef.current?.isLogicalDirty) {
        const saved = await saveLogicalPackage()
        if (!saved || !mountedRef.current) return
      }
      await ssisStudio.validatePackage(packageId)
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError(error instanceof Error ? error.message : 'Could not validate SSIS package.')
    }
  }, [model, graphMeta, projectTrusted, saveLogicalPackage, ssisStudio, packageId])

  const handleJumpToDiagnostic = useCallback((diag: SsisDiagnosticItem) => {
    if (!model) return
    if (diag.surface === 'connections') {
      if (projectId) ssisStudio.selectNode(`project:${projectId}:connections`)
      ssisStudio.openConnectionsTab()
      return
    }

    const matchesExec = (exec: SsisExecutableDto, target: string): boolean => {
      const norm = (v: string) => v.trim().replace(/^\{|\}$/g, '').toLowerCase()
      const t = norm(target)
      if (!t) return false
      return norm(exec.id) === t
        || norm(exec.dtsId) === t
        || norm(exec.refId) === t
        || norm(exec.objectName) === t
    }

    const findMatchingExec = (list: readonly SsisExecutableDto[], candidates: readonly string[]): SsisExecutableDto | undefined => {
      for (const exec of list) {
        if (candidates.some(c => matchesExec(exec, c))) return exec
        const nested = findMatchingExec(exec.executables, candidates)
        if (nested) return nested
      }
      return undefined
    }

    if (diag.surface === 'dataFlow') {
      const taskCandidates = [diag.parentTaskId, diag.nodeId, diag.refId, diag.objectName].filter((s): s is string => !!s)
      const matchedTask = findMatchingExec(model.executables, taskCandidates)
      if (matchedTask && (matchedTask.hasDataFlow || matchedTask.kind === 'DataFlow')) {
        setActiveDataFlowId(matchedTask.id)
        setSubTab('dataFlow')
        return
      }
    }

    const candidates = [diag.nodeId, diag.refId, diag.objectName, diag.subComponent].filter((s): s is string => !!s)
    const matched = candidates.length > 0 ? findMatchingExec(model.executables, candidates) : undefined
    if (matched) {
      setSubTab('controlFlow')
      setSelectedNodes(new Set([matched.id]))
      setSelectedConstraints(new Set())
      requestAnimationFrame(() => {
        canvasHandleRef.current?.panToNode(matched.id)
      })
      return
    }

    if (diag.surface === 'eventHandlers') {
      setSubTab('eventHandlers')
    }
  }, [model, projectId, ssisStudio])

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

  const handleStartExecution = useCallback(async (mode: 'package' | 'selected') => {
    if (!model || !graphMeta || startingExecutionRef.current) return
    setExecNotice('')
    setSaveError('')
    if (!projectTrusted) {
      setSaveError('This SSIS workspace is in Restricted Mode. Trust the workspace folder before running packages locally.')
      return
    }
    startingExecutionRef.current = true
    setStartingExecution(true)
    try {
      if (historyRef.current?.isLogicalDirty) {
        const saved = await saveLogicalPackage()
        if (!saved || !mountedRef.current) return
      }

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

      setActiveDockTab('output')
      setOutputOpen(true)
      const res = await ssisStudio.startLocalExecution({
        packageId,
        scope,
        ...(targetExecutableId ? { targetExecutableId } : {}),
        ...(selectedExecutableIds ? { selectedExecutableIds } : {}),
        pauseAtStart
      }, graphMeta.packageName || packageName)
      if (!mountedRef.current) return
      if (!res.supported) {
        setExecNotice(res.message)
      }
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError(error instanceof Error ? error.message : 'Could not start local SSIS execution.')
    } finally {
      startingExecutionRef.current = false
      if (mountedRef.current) setStartingExecution(false)
    }
  }, [model, graphMeta, projectTrusted, saveLogicalPackage, selectedNodes, ssisStudio, packageId, packageName, pauseAtStart])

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

  const handleOpenWinFormsEditor = useCallback(async (nodeId?: string) => {
    const id = nodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
    if (!id || !activeScope) return
    const exec = findExecutableById(activeScope.state.executables, id)
    if (!exec || exec.isContainer) return

    setWinFormsNotice('')
    setSaveError('')

    if (!winFormsSupported) {
      setWinFormsNotice('Native Windows SSIS editors (WinForms IDtsTaskUI) are available on Windows only.')
      return
    }
    if (!projectTrusted) {
      setSaveError('This SSIS workspace is in Restricted Mode. Trust the workspace folder before opening native Windows WinForms editors.')
      return
    }

    if (historyRef.current?.isLogicalDirty) {
      const saved = await saveLogicalPackage()
      if (!saved || !mountedRef.current) return
    }

    try {
      const result = await ssisStudio.openWinFormsEditor({
        packageId,
        targetKind: 'task',
        ...(exec.dtsId ? { taskId: exec.dtsId } : {}),
        ...(exec.refId ? { taskRefId: exec.refId } : {}),
        taskName: exec.objectName,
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
      if (result.changed) {
        await reloadPackageGraph()
        if (!mountedRef.current) return
        setWinFormsNotice(`Applied native WinForms changes for "${exec.objectName}" and saved canonical .dtsx XML.`)
      }
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError(error instanceof Error ? error.message : 'Could not open native Windows SSIS editor.')
    }
  }, [
    selectedNodes,
    activeScope,
    winFormsSupported,
    projectTrusted,
    saveLogicalPackage,
    ssisStudio,
    packageId,
    reloadPackageGraph
  ])

  // Register active canvas controller for Varia's KeybindingService & MenuService commands
  useEffect(() => {
    return registerSsisCanvasController({
      packageId,
      undo: handleUndo,
      redo: handleRedo,
      save: () => { void saveLogicalPackage() },
      deleteSelection: handleDeleteSelection,
      selectAll: handleSelectAll,
      zoomFit: () => canvasHandleRef.current?.zoomToFit(),
      zoomIn: () => canvasHandleRef.current?.zoomIn(),
      zoomOut: () => canvasHandleRef.current?.zoomOut(),
      autoLayout: handleAutoLayout,
      renameSelected: nodeId => startRename(nodeId),
      toggleDisable: nodeId => handleToggleDisable(nodeId),
      toggleCollapse: nodeId => {
        const id = nodeId ?? (selectedNodes.size === 1 ? [...selectedNodes][0] : undefined)
        if (id) handleToggleContainerCollapse(id)
      },
      setConstraintValue: (value, constraintId) => {
        const id = constraintId ?? (selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
        if (id) handleUpdateConstraint(id, { value })
      },
      toggleConstraintLogicalAnd: constraintId => {
        const id = constraintId ?? (selectedConstraints.size === 1 ? [...selectedConstraints][0] : undefined)
        if (!id || !activeScope) return
        const pc = findConstraintById(activeScope.state.executables, activeScope.state.precedenceConstraints, id)
        if (pc) handleUpdateConstraint(id, { logicalAnd: !pc.logicalAnd })
      },
      openEventHandlers: targetNodeId => {
        setSubTab('eventHandlers')
        if (targetNodeId) setEhTargetId(targetNodeId)
        setEhEventName('OnError')
      },
      editSelected: (targetNodeId, targetConstraintId) => {
        if (targetConstraintId) openConstraintEditor(targetConstraintId)
        else if (targetNodeId) openExecutableEditor(targetNodeId, { forceModal: true })
        else if (selectedConstraints.size === 1) openConstraintEditor()
        else if (selectedNodes.size === 1) openExecutableEditor(undefined, { forceModal: true })
      },
      openWinFormsEditor: targetNodeId => {
        void handleOpenWinFormsEditor(targetNodeId)
      }
    })
  }, [
    packageId,
    handleUndo,
    handleRedo,
    saveLogicalPackage,
    handleDeleteSelection,
    handleSelectAll,
    handleAutoLayout,
    startRename,
    handleToggleDisable,
    handleToggleContainerCollapse,
    handleUpdateConstraint,
    openExecutableEditor,
    openConstraintEditor,
    handleOpenWinFormsEditor,
    selectedNodes,
    selectedConstraints,
    activeScope
  ])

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

  useEffect(() => {
    setExprDraft(selectedSingleConstraint?.expression ?? '')
  }, [selectedSingleConstraint?.id, selectedSingleConstraint?.expression])

  const commitConstraintExprDraft = useCallback(() => {
    if (!selectedSingleConstraint) return
    if (exprDraft !== (selectedSingleConstraint.expression ?? '')) {
      handleUpdateConstraint(selectedSingleConstraint.id, { expression: exprDraft })
    }
  }, [selectedSingleConstraint, exprDraft, handleUpdateConstraint])

  const dataFlowTasks = useMemo(
    () => (model ? collectDataFlowTasks(model.executables) : []),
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

  const availableConnections = useMemo(() => {
    const key = projectId ?? packageId
    const list = studioState.connectionsByProject[key]
      ?? (studioState.workspace.solutionId ? studioState.connectionsByProject[studioState.workspace.solutionId] : undefined)
      ?? []
    return list.filter(c => c.scope === 'project' || !c.packageId || c.packageId === packageId)
  }, [studioState.connectionsByProject, studioState.workspace.solutionId, projectId, packageId])

  const customDataFlowView = getSsisDataFlowView()

  if (loading) {
    return <div className="ssis-designer-state" role="status">
      <Icon name="loading" spin />
      <span>Loading {packageName}…</span>
    </div>
  }

  if (loadError || !model || !graphMeta) {
    return <div className="ssis-designer-state is-error" role="alert">
      <Icon name="warning" />
      <span>{loadError || 'Package could not be loaded.'}</span>
    </div>
  }

  const fullGraphDto: SsisPackageGraphDto = {
    packageId,
    ...(projectId ? { projectId } : {}),
    packageName: graphMeta.packageName,
    relativePath: graphMeta.relativePath,
    dtsId: graphMeta.dtsId,
    refId: graphMeta.refId,
    protectionLevel: graphMeta.protectionLevel,
    executables: model.executables,
    precedenceConstraints: model.precedenceConstraints,
    eventHandlers: model.eventHandlers,
    layout: model.layout
  }

  void revisionTick

  return <div
    className="ssis-package-designer"
    onFocusCapture={() => activateSsisCanvasController(packageId)}
    onPointerDownCapture={() => activateSsisCanvasController(packageId)}
  >
    {/* 36px Calm Pro Package Sub-Tab & Action Toolbar */}
    <div className="ssis-designer-bar" role="toolbar" aria-label={`${graphMeta.packageName} designer toolbar`}>
      <div className="ssis-sub-tabs" role="tablist" aria-label="Package design surfaces">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'controlFlow'}
          className={`ssis-sub-tab${subTab === 'controlFlow' ? ' is-active' : ''}`}
          onClick={() => { setSubTab('controlFlow'); setSelectedNodes(new Set()); setSelectedConstraints(new Set()) }}
        >
          <Icon name="ssis-controlflow" />
          <span>Control Flow</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'dataFlow'}
          className={`ssis-sub-tab${subTab === 'dataFlow' ? ' is-active' : ''}`}
          onClick={() => setSubTab('dataFlow')}
        >
          <Icon name="ssis-dataflow" />
          <span>Data Flow</span>
          {dataFlowTasks.length > 0 && <span className="ssis-sub-tab-count">{dataFlowTasks.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'eventHandlers'}
          className={`ssis-sub-tab${subTab === 'eventHandlers' ? ' is-active' : ''}`}
          onClick={() => { setSubTab('eventHandlers'); setSelectedNodes(new Set()); setSelectedConstraints(new Set()) }}
        >
          <Icon name="zap" />
          <span>Event Handlers</span>
          {totalEventHandlerCount > 0 && <span className="ssis-sub-tab-count">{totalEventHandlerCount}</span>}
        </button>
      </div>

      <span className="ssis-bar-sep" aria-hidden="true" />

      {subTab !== 'dataFlow' && <>
        <button type="button" className="ui-button icon-button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!canUndo} onClick={handleUndo}>
          <Icon name="discard" />
        </button>
        <button type="button" className="ui-button icon-button" title="Redo (Ctrl+Y)" aria-label="Redo" disabled={!canRedo} onClick={handleRedo}>
          <Icon name="redo" />
        </button>
        <button
          type="button"
          className="ui-button icon-button"
          title="Delete Selected (Del)"
          aria-label="Delete Selected"
          disabled={selectedNodes.size === 0 && selectedConstraints.size === 0}
          onClick={() => handleDeleteSelection()}
        >
          <Icon name="trash" />
        </button>
        <span className="ssis-bar-sep" aria-hidden="true" />
        <button type="button" className="ui-button" data-control-variant="secondary" title="Auto-Layout (writes only to .varia.json)" onClick={handleAutoLayout}>
          <Icon name="layout" />
          <span>Auto-Layout</span>
        </button>
        <button
          type="button"
          className={`ui-button icon-button${showToolbox ? ' is-active' : ''}`}
          title="Toggle SSIS Toolbox"
          aria-label="Toggle SSIS Toolbox"
          aria-pressed={showToolbox}
          onClick={() => setShowToolbox(v => !v)}
        >
          <Icon name="tools" />
        </button>
        <button
          type="button"
          className={`ui-button icon-button${showMinimap ? ' is-active' : ''}`}
          title="Toggle Minimap"
          aria-label="Toggle Minimap"
          aria-pressed={showMinimap}
          onClick={() => setShowMinimap(v => !v)}
        >
          <Icon name="window" />
        </button>
      </>}

      <div className="ssis-bar-spacer" />

      <span className="ssis-clean-git-status" title={isLogicalDirty ? 'Unsaved logical changes to .dtsx XML' : layoutSaving ? 'Saving geometry to .varia.json…' : 'Clean Git: layout lives in .varia.json without dirtying .dtsx'}>
        {isLogicalDirty ? <span className="ssis-pill warn">Unsaved .dtsx</span>
          : layoutSaving ? <span className="ssis-pill neutral">Saving .varia.json…</span>
            : <span className="ssis-pill ok">.dtsx Clean</span>}
      </span>

      <button
        type="button"
        className={`ui-button${isLogicalDirty ? ' primary' : ''}`}
        data-control-variant={isLogicalDirty ? undefined : 'secondary'}
        disabled={saving || !isLogicalDirty}
        title="Save logical changes to canonical .dtsx (Ctrl+S)"
        onClick={() => { void saveLogicalPackage() }}
      >
        <Icon name="save" />
        <span>{saving ? 'Saving…' : 'Save'}</span>
      </button>
    </div>

    {/* PR 5B + PR 7G Calm Pro Local Execution Bar (Run Package, Run Selected (N), Validate Package, Pause at Start, Stop, Problems, Output dock) */}
    <RunBar
      status={startingExecution && (execStatus === 'idle' || execStatus === 'succeeded' || execStatus === 'failed' || execStatus === 'cancelled') ? 'starting' : execStatus}
      startedAtMs={execState?.startedAtMs}
      elapsedMs={execState?.elapsedMs}
      selectedCount={subTab === 'controlFlow' ? selectedNodes.size : 0}
      selectedLabel={subTab === 'controlFlow' && selectedSingleExec ? selectedSingleExec.objectName : undefined}
      pauseAtStart={pauseAtStart}
      outputOpen={outputOpen}
      activeDockTab={activeDockTab}
      errorCount={execState?.errorCount ?? 0}
      warningCount={execState?.warningCount ?? 0}
      problemErrorCount={problemSummary.errors}
      problemWarningCount={problemSummary.warnings}
      problemInfoCount={problemSummary.infos}
      validating={diagState?.validating ?? false}
      validateDisabledReason={validateDisabledReason}
      disabledReason={runDisabledReason}
      onRunPackage={() => { void handleStartExecution('package') }}
      onRunSelected={() => { void handleStartExecution('selected') }}
      onValidatePackage={() => { void handleValidatePackage() }}
      onTogglePauseAtStart={() => setPauseAtStart(v => !v)}
      onStop={() => { void handleStopExecution() }}
      onToggleOutput={handleToggleOutputDock}
      onToggleProblems={handleToggleProblemsDock}
    />

    {execState?.status === 'paused' && execState.ssisHostPid !== undefined && <AttachDebuggerBanner
      runId={execState.runId}
      ssisHostPid={execState.ssisHostPid}
      scriptProxyPid={execState.scriptProxyPid}
      targetBand={execState.targetBand}
      message={execState.pauseMessage}
      busy={execActionBusy}
      onResume={runId => { void handleResumeExecution(runId) }}
      onStop={runId => { void handleStopExecution(runId) }}
    />}

    {execNotice && <div className="ssis-start-notice" role="status">
      <Icon name="info" />
      <span>{execNotice}</span>
      <button type="button" className="ui-button icon-button ssis-notice-dismiss" aria-label="Dismiss execution notice" onClick={() => setExecNotice('')}>
        <Icon name="close" />
      </button>
    </div>}

    {saveError && <div className="ssis-designer-error" role="alert">
      <Icon name="warning" />
      <span>{saveError}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={() => setSaveError('')}>
        <Icon name="close" />
      </button>
    </div>}

    {winFormsNotice && <div className="ssis-start-notice" role="status">
      <Icon name="info" />
      <span>{winFormsNotice}</span>
      <button type="button" className="ui-button icon-button ssis-notice-dismiss" aria-label="Dismiss WinForms notice" onClick={() => setWinFormsNotice('')}>
        <Icon name="close" />
      </button>
    </div>}

    {/* Quick Calm Pro Selection Inspector Strip (rename, disable, precedence constraint Value/EvalOp/fx/AND-OR) */}
    {subTab !== 'dataFlow' && (selectedSingleExec || selectedSingleConstraint || selectedNodes.size > 1) && <div className="ssis-selection-bar" role="region" aria-label="Selected item properties">
      {selectedSingleExec && <>
        <span className="ssis-sel-icon" aria-hidden="true">
          <SsisComponentIcon
            iconDataUrl={resolveTaskIcon(selectedSingleExec)}
            fallback={toolboxItemForKind(selectedSingleExec.kind).icon}
            size={16}
          />
        </span>
        {renamingNodeId === selectedSingleExec.id ? <form
          className="ssis-inline-rename"
          onSubmit={event => { event.preventDefault(); commitRename() }}
        >
          <input
            type="text"
            aria-label="Executable name"
            value={renameDraft}
            autoFocus
            maxLength={260}
            onChange={event => setRenameDraft(event.target.value)}
            onBlur={commitRename}
            onKeyDown={event => { if (event.key === 'Escape') setRenamingNodeId(null) }}
          />
        </form> : <>
          <strong className="ssis-sel-title">{selectedSingleExec.objectName}</strong>
          <span className="ssis-sel-kind">{toolboxItemForKind(selectedSingleExec.kind).label}</span>
          <button type="button" className="ui-button primary" onClick={() => openExecutableEditor(selectedSingleExec.id, { forceModal: true })}>
            <Icon name="settings-gear" />
            <span>Edit</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => startRename(selectedSingleExec.id)}>
            <Icon name="edit" />
            <span>Rename</span>
          </button>
        </>}
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => handleToggleDisable(selectedSingleExec.id)}>
          <Icon name={selectedSingleExec.disabled ? 'play' : 'circle-slash'} />
          <span>{selectedSingleExec.disabled ? 'Enable' : 'Disable'}</span>
        </button>
        {selectedSingleExec.isContainer && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          onClick={() => handleToggleContainerCollapse(selectedSingleExec.id)}
        >
          <Icon name="collapse-all" />
          <span>Toggle Collapse</span>
        </button>}
        {selectedSingleExec.hasDataFlow && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          onClick={() => { setActiveDataFlowId(selectedSingleExec.id); setSubTab('dataFlow') }}
        >
          <Icon name="ssis-dataflow" />
          <span>Open Data Flow</span>
        </button>}
        {!selectedSingleExec.isContainer && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={!winFormsSupported || !projectTrusted || !!studioState.winFormsSession}
          title={winFormsDisabledReason ?? 'Open the native Windows SSIS WinForms editor (IDtsTaskUI) in Varia.SsisHost'}
          onClick={() => { void handleOpenWinFormsEditor(selectedSingleExec.id) }}
        >
          <Icon name="ssis-host" />
          <span>Open Native SSIS Editor (WinForms)…</span>
        </button>}
      </>}

      {selectedNodes.size > 1 && <>
        <strong className="ssis-sel-title">{selectedNodes.size} items selected</strong>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => handleToggleDisable()}>
          <Icon name="circle-slash" />
          <span>Toggle Disabled</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => handleDeleteSelection()}>
          <Icon name="trash" />
          <span>Delete All</span>
        </button>
      </>}

      {selectedSingleConstraint && <>
        <span className={`ssis-pill ${selectedSingleConstraint.value === 'Failure' ? 'warn' : selectedSingleConstraint.value === 'Completion' ? 'info' : 'ok'}`}>
          Precedence Constraint
        </span>
        <button type="button" className="ui-button primary" onClick={() => openConstraintEditor(selectedSingleConstraint.id)}>
          <Icon name="settings-gear" />
          <span>Edit</span>
        </button>
        <label className="ssis-sel-field">
          <span>Value</span>
          <select
            aria-label="Constraint outcome value"
            value={selectedSingleConstraint.value}
            onChange={event => handleUpdateConstraint(selectedSingleConstraint.id, { value: event.target.value as SsisConstraintValue })}
          >
            {ssisConstraintValues.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label className="ssis-sel-field">
          <span>Eval</span>
          <select
            aria-label="Constraint evaluation operation"
            value={selectedSingleConstraint.evalOp}
            onChange={event => handleUpdateConstraint(selectedSingleConstraint.id, { evalOp: event.target.value as SsisConstraintEvalOp })}
          >
            {ssisConstraintEvalOps.map(op => <option key={op} value={op}>{op}</option>)}
          </select>
        </label>
        <label className="ssis-sel-field">
          <span>Logic</span>
          <select
            aria-label="Multiple constraints logic"
            value={selectedSingleConstraint.logicalAnd ? 'AND' : 'OR'}
            onChange={event => handleUpdateConstraint(selectedSingleConstraint.id, { logicalAnd: event.target.value === 'AND' })}
          >
            <option value="AND">Logical AND</option>
            <option value="OR">Logical OR</option>
          </select>
        </label>
        {selectedSingleConstraint.evalOp !== 'Constraint' && <div className="ssis-sel-expr">
          <input
            type="text"
            aria-label="Constraint expression"
            placeholder="@[User::RowCount] > 0"
            value={exprDraft}
            onChange={event => setExprDraft(event.target.value)}
            onBlur={commitConstraintExprDraft}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitConstraintExprDraft()
              } else if (event.key === 'Escape') {
                setExprDraft(selectedSingleConstraint.expression ?? '')
              }
            }}
          />
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            title="Open Expression Editor"
            onClick={() => {
              void openExpressionEditor({
                projectId: projectId ?? packageId,
                packageId,
                targetLabel: selectedSingleConstraint.objectName || 'Precedence Constraint',
                propertyName: 'Expression',
                initialExpression: exprDraft
              }).then(res => {
                if (res.accepted) {
                  setExprDraft(res.expression)
                  handleUpdateConstraint(selectedSingleConstraint.id, { expression: res.expression })
                }
              })
            }}
          >
            <Icon name="ssis-expression" />
            <span>fx</span>
          </button>
        </div>}
      </>}
    </div>}

    {/* Main Body: Toolbox + Active Sub-Tab Surface */}
    <div className="ssis-designer-body">
      {subTab !== 'dataFlow' && showToolbox && <Toolbox
        disabled={subTab === 'eventHandlers' && !activeScope?.handlerExists}
        onInsert={handleInsertFromToolbox}
        onInsertExtension={handleInsertExtensionFromToolbox}
        extensions={studioState.extensions}
        extensionsLoading={studioState.extensionsLoading}
        extensionsError={studioState.extensionsError}
        onScanExtensions={handleScanExtensions}
      />}

      <div className="ssis-designer-stage">
        {subTab === 'controlFlow' && <ControlFlowCanvasView
          packageId={packageId}
          scopeKey={graphMeta.refId || 'Package'}
          executables={model.executables}
          precedenceConstraints={model.precedenceConstraints}
          layout={model.layout.controlFlow}
          selectedNodes={selectedNodes}
          selectedConstraints={selectedConstraints}
          nodeExecutionStatuses={execState?.nodeStatuses}
          interactionMode={interactionMode}
          showMinimap={showMinimap}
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
          onViewportChanged={handleViewportChanged}
          canvasHandleRef={canvasHandleRef}
          emptyMessage="Drag tasks or containers from the SSIS Toolbox onto the canvas, or double-click any item to insert."
        />}

        {subTab === 'eventHandlers' && <EventHandlersView
          packageId={packageId}
          packageName={graphMeta.packageName}
          packageRefId={graphMeta.refId || 'Package'}
          packageEventHandlers={model.eventHandlers}
          executables={model.executables}
          selectedTargetId={ehTargetId}
          selectedEventName={ehEventName}
          eventHandlerLayouts={model.layout.eventHandlers}
          selectedNodes={selectedNodes}
          selectedConstraints={selectedConstraints}
          interactionMode={interactionMode}
          showMinimap={showMinimap}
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
          onDoubleClickNode={nodeId => openExecutableEditor(nodeId, { forceModal: true })}
          onDoubleClickConstraint={constraintId => {
            setSelectedNodes(new Set())
            setSelectedConstraints(new Set([constraintId]))
            openConstraintEditor(constraintId)
          }}
          onViewportChanged={handleViewportChanged}
          canvasHandleRef={canvasHandleRef}
        />}

        {subTab === 'dataFlow' && (customDataFlowView ? customDataFlowView({
          packageGraph: fullGraphDto,
          dataFlowTasks,
          activeTaskId: activeDataFlowId,
          onSelectTask: setActiveDataFlowId
        }) : <div className="ssis-eh-empty">
          <div className="ssis-eh-empty-card">
            <div className="ssis-eh-empty-icon" aria-hidden="true">
              <Icon name="ssis-dataflow" />
            </div>
            <h3>Data Flow Designer Extension Slot</h3>
            {dataFlowTasks.length > 0 ? <>
              <label className="ssis-eh-field">
                <span>Data Flow Task</span>
                <select
                  aria-label="Data Flow Task"
                  value={activeDataFlowId ?? dataFlowTasks[0]!.id}
                  onChange={event => setActiveDataFlowId(event.target.value)}
                >
                  {dataFlowTasks.map(task => <option key={task.id} value={task.id}>
                    {task.objectName} ({task.dataFlowComponentCount} components)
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
        </div>)}
      </div>
    </div>

    <ExecutionOutputDock
      open={outputOpen}
      activeTab={activeDockTab}
      onSelectTab={setActiveDockTab}
      status={execStatus}
      packageName={graphMeta.packageName || packageName}
      ssisHostPid={execState?.ssisHostPid}
      scriptProxyPid={execState?.scriptProxyPid}
      entries={execState?.logs ?? []}
      errorCount={execState?.errorCount ?? 0}
      warningCount={execState?.warningCount ?? 0}
      droppedCount={execState?.droppedCount ?? 0}
      summary={execState?.summary}
      linterDiagnostics={linterDiagnostics}
      validationDiagnostics={validationDiagnostics}
      linting={diagState?.linting ?? false}
      validating={diagState?.validating ?? false}
      lintError={diagState?.lintError}
      validationSummary={diagState?.validationSummary}
      validationStatus={diagState?.validationStatus ?? 'idle'}
      validationMode={diagState?.validationMode}
      validationElapsedMs={diagState?.validationElapsedMs}
      lintConfigLoaded={diagState?.lintConfigLoaded ?? false}
      diagnosticsTruncated={(diagState?.lintTruncated ?? false) || (diagState?.validationTruncated ?? false)}
      validateDisabledReason={validateDisabledReason}
      onRefreshLint={handleRefreshLint}
      onValidatePackage={() => { void handleValidatePackage() }}
      onClearValidation={() => ssisStudio.clearValidationDiagnostics(packageId)}
      onJumpToDiagnostic={handleJumpToDiagnostic}
      onClear={() => ssisStudio.clearExecutionOutput(packageId)}
      onClose={() => setOutputOpen(false)}
    />

    {editorTarget && <SsisEditorModal
      target={editorTarget}
      projectId={projectId}
      packageId={packageId}
      connections={availableConnections}
      onClose={() => setEditorTarget(null)}
      onOpenInSqlWorkbench={async conn => {
        await ssisStudio.openInSqlWorkbench({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          connectionManagerId: conn.id
        })
      }}
      onOpenWinForms={editorTarget.kind === 'executable' && !editorTarget.executable.isContainer
        ? () => { void handleOpenWinFormsEditor(editorTarget.executable.id) }
        : undefined}
      winFormsDisabledReason={winFormsDisabledReason}
    />}
  </div>
}
