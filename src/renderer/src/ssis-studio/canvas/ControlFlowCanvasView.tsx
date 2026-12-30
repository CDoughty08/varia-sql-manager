// Reusable PixiJS canvas surface shared by Control Flow and Event Handlers tabs (PR 3A).
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ssisExecutableKinds, type SsisCanvasLayoutDto, type SsisExecutableDto, type SsisExecutableKind, type SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import { parseExtensionTaskDragPayload, type SsisExtensionTaskView } from '../../../../shared/ssis-studio/extensions'
import {
  parseBlueprintDragPayload,
  parseSharedScriptDragPayload,
  type SsisBlueprintDragPayload,
  type SsisSharedScriptDragPayload
} from '../../../../shared/ssis-studio/blueprints'
import type { SsisNodeExecutionStatus } from '../../../../shared/ssis-studio/execution'
import type { SsisNodeHeatMetric } from '../../../../shared/ssis-studio/perf'
import type { SsisPortabilityTier } from '../../../../shared/ssis-studio/portability'
import { useServiceSnapshot, useWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import type { SsisCanvasTarget } from '../../menus/targets'
import { useMenuTarget } from '../../menus/useMenuTarget'
import type { Camera } from '../../plans/geometry'
import {
  CONTAINER_HEADER_HEIGHT,
  CONTAINER_TITLE_LEFT,
  buildControlFlowScene,
  constraintBadgeRoom,
  findContainerAtPoint,
  findSiblingExecutableNames,
  shownNodesFor,
  type ControlFlowScene,
  type DragReparentTarget,
  type Point
} from './ControlFlowGraph'
import { itemBeside } from './canvas-selection'
import { CANVAS_TOP_INSET, computeRevealItemsCamera, computeRevealLineCamera, measureCanvasOverlays, showsNone, type CanvasCamera } from './canvas-overlays'
import CanvasInlineRename, { computeSafeRenamePan, type CanvasInlineRenameTarget } from './CanvasInlineRename'
import { useCanvasReveal } from './useCanvasReveal'
import { useMinimapFits } from './useMinimapFits'
import Minimap, { type MinimapCameraSource } from './Minimap'
import { useSsisPalette } from './canvas-colors'
import type { SsisCanvasColors, SsisCanvasEngine } from './SsisCanvasEngine'
import { getLoadedCanvasEngine, loadCanvasEngine, type SsisCanvasEngineClass } from './canvas-engine-loader'
import {
  SSIS_TOOLBOX_BLUEPRINT_MIME,
  SSIS_TOOLBOX_EXT_MIME,
  SSIS_TOOLBOX_MIME,
  SSIS_TOOLBOX_SHARED_SCRIPT_MIME
} from './Toolbox'

export interface ControlFlowCanvasHandle {
  zoomIn(): void
  zoomOut(): void
  zoomToFit(): void
  resetZoom(): void
  cancelInteraction(): boolean
  getViewportCenterWorld(): Point
  panToNode(nodeId: string): boolean
  /** Pans just enough to show the given nodes clear of what floats over the canvas, once they are in the scene. */
  revealNodes(nodeIds: readonly string[]): void
  /** The node after (1) or before (-1) the selected ones. */
  nodeBeside(step: 1 | -1): string | undefined
  /** The same for one task or constraint of the package, by id. One inside a collapsed container shows the container. */
  revealItem(id: string): void
  /** Brings the first task a starting run reaches into view, once. */
  revealNextRunningTask(): void
  /** Takes that back when the run did not start or is over. */
  cancelRunReveal(): void
}

export interface ControlFlowCanvasViewProps {
  readonly packageId: string
  readonly scopeKey: string
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly layout: SsisCanvasLayoutDto
  /** Goes up each time the diagram is read from the package file. It keeps its place, but is fitted when nothing of it would be in view. */
  readonly fileReads?: number
  readonly selectedNodes: ReadonlySet<string>
  readonly selectedConstraints: ReadonlySet<string>
  readonly nodeExecutionStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  /** The package runs, or is about to. */
  readonly runActive?: boolean
  readonly heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>
  readonly portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>
  readonly resolveTaskIcon?: (executable: SsisExecutableDto) => string | undefined
  readonly interactionMode: 'select' | 'pan'
  readonly showMinimap: boolean
  /** Whether the canvas has room for the minimap, whenever that changes and when the canvas becomes active. */
  readonly onMinimapFits?: (fits: boolean) => void
  readonly onInteractionModeChange: (mode: 'select' | 'pan') => void
  readonly onSelectNodes: (ids: ReadonlySet<string>) => void
  readonly onSelectConstraint: (id: string | null) => void
  readonly onToggleContainerCollapse: (containerId: string) => void
  readonly onCommitDrag: (dx: number, dy: number, reparentTarget?: DragReparentTarget, draggedIds?: ReadonlySet<string>) => void
  readonly onConnect: (fromNodeId: string, toNodeId: string) => void
  readonly onDropToolboxItem: (kind: SsisExecutableKind, position: Point, parentContainerId: string | null) => void
  readonly onDropExtensionTask?: (extension: SsisExtensionTaskView, position: Point, parentContainerId: string | null) => void
  readonly onDropSharedScript?: (payload: SsisSharedScriptDragPayload, position: Point, parentContainerId: string | null) => void
  readonly onDropBlueprint?: (payload: SsisBlueprintDragPayload, position: Point, parentContainerId: string | null) => void
  readonly onDoubleClickNode: (nodeId: string) => void
  readonly onDoubleClickConstraint: (constraintId: string) => void
  readonly onViewportChanged: (camera: CanvasCamera, scopeKey: string) => void
  readonly initialCamera?: CanvasCamera
  readonly onCameraLiveChanged?: (camera: CanvasCamera, scopeKey: string) => void
  readonly canvasHandleRef?: React.MutableRefObject<ControlFlowCanvasHandle | null>
  readonly active?: boolean
  readonly emptyMessage?: string
  readonly renamingNodeId?: string | null
  readonly onCommitRename?: (nodeId: string, nextName: string) => boolean | void
  readonly onCancelRename?: () => void
  readonly topHud?: ReactNode
}

/** Lightweight zoom percentage leaf that re-renders ONLY when rounded zoom % changes (zero re-renders on pan, M-01). */
export const CanvasZoomPercentButton = memo(function CanvasZoomPercentButton({
  cameraSource,
  onResetZoom
}: {
  readonly cameraSource: MinimapCameraSource
  readonly onResetZoom: () => void
}) {
  const [zoomPct, setZoomPct] = useState(() => Math.round(cameraSource.getCamera().scale * 100))
  useEffect(() => {
    const sync = () => {
      const next = Math.round(cameraSource.getCamera().scale * 100)
      setZoomPct(prev => (prev === next ? prev : next))
    }
    sync()
    return cameraSource.subscribe(sync)
  }, [cameraSource])
  return <button type="button" className="ssis-hud-btn ssis-hud-zoom-pct" title="Reset Zoom to 100%" onClick={onResetZoom}>
    {zoomPct}%
  </button>
})

const executableKindSet = new Set<string>(ssisExecutableKinds)

export function useSsisCanvasColors(): SsisCanvasColors {
  const { theme } = useWorkbench()
  return useSsisPalette(useServiceSnapshot(theme).active)
}

export default function ControlFlowCanvasView({
  packageId,
  scopeKey,
  executables,
  precedenceConstraints,
  layout,
  fileReads,
  selectedNodes,
  selectedConstraints,
  nodeExecutionStatuses,
  heatMapMetrics,
  portabilityTiers,
  resolveTaskIcon,
  interactionMode,
  showMinimap,
  onMinimapFits,
  onInteractionModeChange,
  onSelectNodes,
  onSelectConstraint,
  onToggleContainerCollapse,
  onCommitDrag,
  onConnect,
  onDropToolboxItem,
  onDropExtensionTask,
  onDropSharedScript,
  onDropBlueprint,
  onDoubleClickNode,
  onDoubleClickConstraint,
  onViewportChanged,
  initialCamera,
  onCameraLiveChanged,
  canvasHandleRef,
  active = true,
  emptyMessage,
  renamingNodeId = null,
  onCommitRename,
  onCancelRename,
  topHud,
  runActive = false
}: ControlFlowCanvasViewProps) {
  const { platform, gestures } = useWorkbench()
  const palette = useSsisCanvasColors()
  // The system colors leave no hue to tell a constraint's outcome by.
  const nameOutcomes = palette.faded !== undefined
  const hostRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<SsisCanvasEngine | undefined>(undefined)
  const pendingPanNodeIdRef = useRef<string | null>(null)
  const pendingRevealRef = useRef<{ readonly ids: readonly string[]; readonly constraintId?: string; readonly from: ControlFlowScene } | null>(null)
  const pendingZoomToFitRef = useRef(false)
  /** The read that each scope was last looked at for. */
  const checkedReadsRef = useRef(new Map<string, number>())
  const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingViewportRef = useRef<{
    readonly camera: CanvasCamera
    readonly scopeKey: string
    readonly callback: (camera: CanvasCamera, scopeKey: string) => void
  } | null>(null)
  const lastScopeKeyRef = useRef<string>(`${packageId}::${scopeKey}`)

  // M-01: Keep live camera/viewport in refs + subscription set so pan/zoom frames trigger ZERO React re-renders.
  const cameraRef = useRef<CanvasCamera>(
    initialCamera
      ?? (layout.viewport
        ? { x: layout.viewport.x, y: layout.viewport.y, scale: layout.viewport.zoom }
        : { x: 0, y: 0, scale: 1 })
  )
  const viewportSizeRef = useRef<{ readonly width: number; readonly height: number }>({ width: 960, height: 600 })
  const cameraListenersRef = useRef<Set<() => void>>(new Set())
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

  const minimapHasRoom = useMinimapFits(hostRef)
  useLayoutEffect(() => { if (active) onMinimapFits?.(minimapHasRoom) }, [active, minimapHasRoom, onMinimapFits])

  const [failed, setFailed] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [dropActive, setDropActive] = useState(false)
  const [engineReadyTick, setEngineReadyTick] = useState(0)
  const reveal = useCanvasReveal(hostRef, active)

  const scene: ControlFlowScene = useMemo(
    () => buildControlFlowScene(executables, precedenceConstraints, layout, scopeKey, undefined, nameOutcomes),
    [executables, precedenceConstraints, layout, scopeKey, nameOutcomes]
  )

  const latestRef = useRef({
    packageId,
    scopeKey,
    layout,
    executables,
    fileReads,
    scene,
    palette,
    selectedNodes,
    selectedConstraints,
    nodeExecutionStatuses,
    heatMapMetrics,
    portabilityTiers,
    resolveTaskIcon,
    renamingNodeId,
    interactionMode,
    onSelectNodes,
    onSelectConstraint,
    onToggleContainerCollapse,
    onCommitDrag,
    onConnect,
    onDoubleClickNode,
    onDoubleClickConstraint,
    onViewportChanged,
    initialCamera,
    onCameraLiveChanged,
    active
  })
  latestRef.current = {
    packageId,
    scopeKey,
    layout,
    executables,
    fileReads,
    scene,
    palette,
    selectedNodes,
    selectedConstraints,
    nodeExecutionStatuses,
    heatMapMetrics,
    portabilityTiers,
    resolveTaskIcon,
    renamingNodeId,
    interactionMode,
    onSelectNodes,
    onSelectConstraint,
    onToggleContainerCollapse,
    onCommitDrag,
    onConnect,
    onDoubleClickNode,
    onDoubleClickConstraint,
    onViewportChanged,
    initialCamera,
    onCameraLiveChanged,
    active
  }

  const flushViewportTimer = useCallback(() => {
    if (viewportSaveTimerRef.current !== null) {
      clearTimeout(viewportSaveTimerRef.current)
      viewportSaveTimerRef.current = null
    }
    const pending = pendingViewportRef.current
    if (pending) {
      pendingViewportRef.current = null
      pending.callback(pending.camera, pending.scopeKey)
    }
  }, [])

  const scheduleViewportCommit = useCallback((nextCam: CanvasCamera) => {
    // M-02: Capture the originating scopeKey + callback at pan/zoom time so switching
    // sub-tabs or Event Handler scopes can never flush a stale viewport into the new scope.
    pendingViewportRef.current = {
      camera: nextCam,
      scopeKey: latestRef.current.scopeKey,
      callback: latestRef.current.onViewportChanged
    }
    if (viewportSaveTimerRef.current !== null) clearTimeout(viewportSaveTimerRef.current)
    viewportSaveTimerRef.current = setTimeout(() => {
      viewportSaveTimerRef.current = null
      const pending = pendingViewportRef.current
      if (pending) {
        pendingViewportRef.current = null
        pending.callback(pending.camera, pending.scopeKey)
      }
    }, 160)
  }, [])

  // Track last pointer client coordinates so MenuService (`useMenuTarget`) can hit-test the exact right-clicked entity
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  const menuTargetRef = useMenuTarget<HTMLDivElement>(() => {
    const engine = engineRef.current
    const cur = latestRef.current
    const curScene = cur.scene
    const selNodes = cur.selectedNodes
    const selConstraints = cur.selectedConstraints

    const pointer = lastPointerRef.current
    lastPointerRef.current = null
    if (engine && pointer) {
      const hit = engine.hitTestClient(pointer.x, pointer.y)
      // M-15: Right-clicking a node's port or collapse button targets that node rather than empty canvas.
      if (hit.kind === 'node' || hit.kind === 'port' || hit.kind === 'collapseButton') {
        const node = curScene.nodeById.get(hit.nodeId)
        if (node) {
          return {
            kind: 'ssisCanvas',
            packageId: cur.packageId,
            scopeKey: cur.scopeKey,
            targetKind: node.isContainer ? 'container' : 'task',
            nodeId: node.id,
            multiSelected: selNodes.size > 1,
            disabled: node.executable.disabled,
            collapsed: node.collapsed,
            isScript: node.executable.kind === 'ScriptTask'
          } satisfies SsisCanvasTarget
        }
      }
      if (hit.kind === 'constraint') {
        const edge = curScene.constraintById.get(hit.constraintId)
        if (edge) {
          return {
            kind: 'ssisCanvas',
            packageId: cur.packageId,
            scopeKey: cur.scopeKey,
            targetKind: 'constraint',
            constraintId: edge.id,
            constraintValue: edge.constraint.value,
            constraintOr: !edge.constraint.logicalAnd,
            disabled: edge.constraint.disabled
          } satisfies SsisCanvasTarget
        }
      }
      return { kind: 'ssisCanvas', packageId: cur.packageId, scopeKey: cur.scopeKey, targetKind: 'canvas' } satisfies SsisCanvasTarget
    }

    // The keyboard's context menu (Shift+F10) has no position and is for the selection; a click on the background is not.
    if (selNodes.size > 0) {
      const firstId = [...selNodes][0]!
      const node = curScene.nodeById.get(firstId)
      if (node) {
        return {
          kind: 'ssisCanvas',
          packageId: cur.packageId,
          scopeKey: cur.scopeKey,
          targetKind: node.isContainer ? 'container' : 'task',
          nodeId: node.id,
          multiSelected: selNodes.size > 1,
          disabled: node.executable.disabled,
          collapsed: node.collapsed,
          isScript: node.executable.kind === 'ScriptTask'
        } satisfies SsisCanvasTarget
      }
    }
    if (selConstraints.size > 0) {
      const firstId = [...selConstraints][0]!
      const edge = curScene.constraintById.get(firstId)
      if (edge) {
        return {
          kind: 'ssisCanvas',
          packageId: cur.packageId,
          scopeKey: cur.scopeKey,
          targetKind: 'constraint',
          constraintId: edge.id,
          constraintValue: edge.constraint.value,
          constraintOr: !edge.constraint.logicalAnd,
          disabled: edge.constraint.disabled
        } satisfies SsisCanvasTarget
      }
    }

    return {
      kind: 'ssisCanvas',
      packageId: cur.packageId,
      scopeKey: cur.scopeKey,
      targetKind: 'canvas'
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
    if (!active || failed || !renamingNodeId) return null
    const node = scene.nodeById.get(renamingNodeId)
    if (!node) return null
    const worldRect = node.isContainer
      ? (() => {
        const hdrH = node.collapsed ? node.height : CONTAINER_HEADER_HEIGHT
        return {
          x: node.x + CONTAINER_TITLE_LEFT - 2,
          y: node.y + Math.round((hdrH - 22) / 2),
          width: Math.max(120, node.width - CONTAINER_TITLE_LEFT - 8),
          height: 22
        }
      })()
      : {
        x: node.x + 42,
        y: node.y + 11,
        width: Math.max(120, node.width - 52),
        height: 22
      }
    return {
      id: node.id,
      initialName: node.executable.objectName,
      ariaLabel: 'Executable name',
      worldRect,
      existingSiblingNames: findSiblingExecutableNames(executables, node.id)
    }
  }, [active, failed, renamingNodeId, scene, executables])

  // Clear stale rename target if the node disappears from the active scene (e.g., deleted or scope changed).
  useEffect(() => {
    if (active && renamingNodeId && !scene.nodeById.has(renamingNodeId)) {
      onCancelRename?.()
    }
  }, [active, renamingNodeId, scene, onCancelRename])

  // Safe-margin minimal auto-pan once per rename session before first paint (zero 1-frame flash).
  const pannedRenameIdRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!active || failed || !renamingNodeId) {
      pannedRenameIdRef.current = null
      return
    }
    if (pannedRenameIdRef.current === renamingNodeId) return
    const eng = engineRef.current
    if (!eng || !eng.isReady() || !renameTarget) return
    pannedRenameIdRef.current = renamingNodeId
    const nextCam = computeSafeRenamePan(renameTarget.worldRect, eng.getCamera(), eng.getViewportSize())
    if (nextCam) eng.setCamera(nextCam, true)
  }, [active, failed, renamingNodeId, renameTarget, engineReadyTick])

  // Before the browser lays out the output that a starting run opens over the canvas.
  useLayoutEffect(() => { engineRef.current?.setRunActive(runActive) }, [runActive, engineReadyTick])

  // Shows nodes just added, once the scene has them; a scene without them (a collapsed container) drops the request.
  const applyPendingReveal = useCallback((current: ControlFlowScene) => {
    const pending = pendingRevealRef.current, eng = engineRef.current
    if (!pending || !eng?.isReady()) return
    const placed = pending.ids.flatMap(id => current.nodeById.get(id) ?? [])
    if (placed.length < pending.ids.length && current === pending.from) return
    pendingRevealRef.current = null
    const line = pending.constraintId ? current.constraintById.get(pending.constraintId) : undefined
    const now = [eng.getCamera(), eng.getViewportSize(), measureCanvasOverlays(hostRef.current)] as const
    const next = line ? computeRevealLineCamera(placed, line.samples, constraintBadgeRoom(line), ...now) : computeRevealItemsCamera(placed, ...now)
    if (next) eng.setCamera(next, true)
  }, [])

  const fitIfLost = useCallback(() => {
    const eng = engineRef.current, { scene, scopeKey, fileReads } = latestRef.current
    if (!eng?.isReady() || !fileReads || checkedReadsRef.current.get(scopeKey) === fileReads) return
    checkedReadsRef.current.set(scopeKey, fileReads)
    if (showsNone(scene.nodes, eng.getCamera(), eng.getViewportSize())) eng.zoomToFit(false)
  }, [])

  // M-02: Mount PixiJS SsisCanvasEngine ONCE per canvas view (never destroy/recreate WebGL on scopeKey or sub-tab switch!).
  useEffect(() => {
    const element = hostRef.current
    if (!element) return
    let disposed = false
    setFailed(false)
    reveal.hold()

    const mountEngine = (EngineClass: SsisCanvasEngineClass) => {
      if (disposed) return
      const cur = latestRef.current
      const restoredCamera = cur.initialCamera
        ?? (cur.layout.viewport
          ? { x: cur.layout.viewport.x, y: cur.layout.viewport.y, scale: cur.layout.viewport.zoom }
          : undefined)
      engineRef.current = new EngineClass({
        root: element,
        scene: cur.scene,
        colors: cur.palette,
        selectedNodes: cur.selectedNodes,
        selectedConstraints: cur.selectedConstraints,
        nodeExecutionStatuses: cur.nodeExecutionStatuses,
        heatMapMetrics: cur.heatMapMetrics,
        portabilityTiers: cur.portabilityTiers,
        resolveTaskIcon: cur.resolveTaskIcon,
        renamingNodeId: cur.renamingNodeId,
        fitTopInset: CANVAS_TOP_INSET,
        overlays: () => measureCanvasOverlays(element),
        ...(restoredCamera ? { camera: restoredCamera } : {}),
        interactionMode: cur.interactionMode,
        platform,
        initialActive: cur.active,
        onSelectNodes: ids => latestRef.current.onSelectNodes(ids),
        onSelectConstraint: id => latestRef.current.onSelectConstraint(id),
        onToggleContainerCollapse: id => latestRef.current.onToggleContainerCollapse(id),
        onPreviewDrag: () => {},
        onCommitDrag: (dx, dy, reparentTarget, draggedIds) => {
          latestRef.current.onCommitDrag(dx, dy, reparentTarget, draggedIds)
        },
        onConnect: (fromId, toId) => latestRef.current.onConnect(fromId, toId),
        onDoubleClickNode: id => latestRef.current.onDoubleClickNode(id),
        onDoubleClickConstraint: id => latestRef.current.onDoubleClickConstraint(id),
        onCameraChanged: (nextCam, w, h, userInitiated) => {
          cameraRef.current = nextCam
          if (w > 0 && h > 0) {
            viewportSizeRef.current = { width: w, height: h }
          }
          notifyCameraListeners()
          latestRef.current.onCameraLiveChanged?.(nextCam, latestRef.current.scopeKey)
          if (userInitiated) scheduleViewportCommit(nextCam)
        },
        onInitialized: () => {
          const eng = engineRef.current
          if (!eng) return
          if (!disposed) setEngineReadyTick(t => t + 1)
          if (pendingZoomToFitRef.current) {
            pendingZoomToFitRef.current = false
            eng.zoomToFit(false)
          }
          fitIfLost()
          const pendingNodeId = pendingPanNodeIdRef.current
          if (pendingNodeId) {
            const node = latestRef.current.scene.nodeById.get(pendingNodeId)
            if (node) {
              pendingPanNodeIdRef.current = null
              const cam = eng.getCamera()
              const vp = eng.getViewportSize()
              eng.setCamera({
                x: Math.round(vp.width / 2 - (node.x + node.width / 2) * cam.scale),
                y: Math.round(vp.height / 2 - (node.y + node.height / 2) * cam.scale),
                scale: cam.scale
              }, true)
            }
          }
          applyPendingReveal(latestRef.current.scene)
        },
        onDrawn: reveal.drawn,
        onFailed: () => fail()
      })
      if (!engineRef.current.canDraw()) reveal.show()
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
      flushViewportTimer()
      engineRef.current?.dispose()
      engineRef.current = undefined
    }
    // Engine mounts once for the lifetime of ControlFlowCanvasView (re-created only on Retry or platform change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryCount, platform])

  // M-02 & M-04: Re-apply saved viewport or zoomToFit when packageId or scopeKey switches, without recreating WebGL.
  useEffect(() => {
    const nextCompositeKey = `${packageId}::${scopeKey}`
    if (lastScopeKeyRef.current === nextCompositeKey) return
    lastScopeKeyRef.current = nextCompositeKey
    flushViewportTimer()
    const eng = engineRef.current
    const vp = latestRef.current.layout.viewport
    if (vp) {
      pendingZoomToFitRef.current = false
      const nextCam: Camera = { x: vp.x, y: vp.y, scale: vp.zoom }
      cameraRef.current = nextCam
      if (eng) {
        eng.setCamera(nextCam, false)
      }
      notifyCameraListeners()
    } else if (latestRef.current.executables.length > 0) {
      // M-04: Always defer zoomToFit to the subsequent scene-update effect so eng.update(scene, ...)
      // loads the new scope's bounds BEFORE zoomToFit measures them.
      pendingZoomToFitRef.current = true
    } else {
      pendingZoomToFitRef.current = false
      const resetCam: Camera = { x: 0, y: 0, scale: 1 }
      cameraRef.current = resetCam
      if (eng) eng.setCamera(resetCam, false)
      notifyCameraListeners()
    }
  }, [packageId, scopeKey, flushViewportTimer, notifyCameraListeners])

  // M-02 & Path A WebGL budget: immediately release hidden sub-tab WebGL contexts to 2D snapshots on inactive,
  // and rehydrate + resync cleanly when active again.
  useEffect(() => {
    engineRef.current?.setActive?.(active)
    if (active) {
      engineRef.current?.syncSurface?.()
      if (engineRef.current && !engineRef.current.canDraw()) reveal.show()
    } else {
      flushViewportTimer()
    }
  }, [active, flushViewportTimer, reveal])

  useEffect(() => {
    const eng = engineRef.current
    eng?.update(scene, selectedNodes, selectedConstraints, interactionMode, nodeExecutionStatuses, resolveTaskIcon, undefined, heatMapMetrics, portabilityTiers, renamingNodeId)
    if (eng && eng.isReady()) {
      if (pendingZoomToFitRef.current) {
        pendingZoomToFitRef.current = false
        eng.zoomToFit(false)
      }
      fitIfLost()
      const pendingNodeId = pendingPanNodeIdRef.current
      if (pendingNodeId) {
        const node = scene.nodeById.get(pendingNodeId)
        if (node) {
          pendingPanNodeIdRef.current = null
          const cam = eng.getCamera()
          const vp = eng.getViewportSize()
          eng.setCamera({
            x: Math.round(vp.width / 2 - (node.x + node.width / 2) * cam.scale),
            y: Math.round(vp.height / 2 - (node.y + node.height / 2) * cam.scale),
            scale: cam.scale
          }, true)
        }
      }
      applyPendingReveal(scene)
    }
  }, [scene, selectedNodes, selectedConstraints, interactionMode, nodeExecutionStatuses, resolveTaskIcon, heatMapMetrics, portabilityTiers, renamingNodeId, fileReads, fitIfLost, applyPendingReveal])

  useEffect(() => {
    engineRef.current?.colors(palette)
  }, [palette])

  useEffect(() => {
    if (!canvasHandleRef) return
    const revealNodes = (nodeIds: readonly string[], constraintId?: string) => {
      const current = latestRef.current.scene
      pendingRevealRef.current = { ids: nodeIds, constraintId, from: current }
      applyPendingReveal(current)
    }
    canvasHandleRef.current = {
      zoomIn: () => engineRef.current?.zoom(1.2),
      zoomOut: () => engineRef.current?.zoom(1 / 1.2),
      zoomToFit: () => {
        const eng = engineRef.current
        if (!eng || !eng.isReady()) {
          pendingZoomToFitRef.current = true
          return
        }
        pendingZoomToFitRef.current = false
        eng.zoomToFit()
      },
      resetZoom: () => engineRef.current?.resetZoom(),
      cancelInteraction: () => engineRef.current?.cancelInteraction() ?? false,
      getViewportCenterWorld: () => {
        const eng = engineRef.current
        if (!eng) return { x: 160, y: 120 }
        const cam = eng.getCamera()
        const vp = eng.getViewportSize()
        return {
          x: Math.round((vp.width / 2 - cam.x) / cam.scale - 114),
          y: Math.round((vp.height / 2 - cam.y) / cam.scale - 32)
        }
      },
      panToNode: (nodeId: string): boolean => {
        const eng = engineRef.current
        const node = latestRef.current.scene.nodeById.get(nodeId)
        if (!eng || !eng.isReady() || !node) {
          pendingPanNodeIdRef.current = nodeId
          return false
        }
        pendingPanNodeIdRef.current = null
        const cam = eng.getCamera()
        const vp = eng.getViewportSize()
        const cx = node.x + node.width / 2
        const cy = node.y + node.height / 2
        eng.setCamera({
          x: Math.round(vp.width / 2 - cx * cam.scale),
          y: Math.round(vp.height / 2 - cy * cam.scale),
          scale: cam.scale
        }, true)
        return true
      },
      nodeBeside: step => {
        const { scene, executables, selectedNodes } = latestRef.current
        // A selected task may be in a collapsed container, which then stands for it.
        return itemBeside(scene.nodes, new Set([...selectedNodes].flatMap(id => shownNodesFor(scene, executables, id))), step)
      },
      revealNodes: nodeIds => revealNodes(nodeIds),
      revealItem: id => revealNodes(shownNodesFor(latestRef.current.scene, latestRef.current.executables, id), id),
      revealNextRunningTask: () => engineRef.current?.revealNextRunningTask(),
      cancelRunReveal: () => engineRef.current?.cancelRunReveal()
    }
    return () => { canvasHandleRef.current = null }
  }, [canvasHandleRef, applyPendingReveal])

  const handleResetZoom = useCallback(() => { engineRef.current?.resetZoom() }, [])
  /** Where a drag from outside the canvas is, and the container that takes what is dropped there. */
  const dropAt = (event: { readonly clientX: number; readonly clientY: number }) => {
    const world = engineRef.current?.clientToWorld(event.clientX, event.clientY) ?? { x: 120, y: 100 }
    return { world, container: findContainerAtPoint(scene, world.x, world.y) }
  }
  const handleMinimapNavigate = useCallback((nextCam: Camera) => { engineRef.current?.setCamera(nextCam, true) }, [])
  const selectedName = selectedNodes.size === 1 ? scene.nodeById.get([...selectedNodes][0]!)?.executable.objectName : undefined

  return <div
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
      if (latestRef.current.selectedNodes.size > 0 || latestRef.current.selectedConstraints.size > 0) {
        event.preventDefault()
        latestRef.current.onSelectNodes(new Set())
        latestRef.current.onSelectConstraint(null)
      }
    }}
    onDragOver={event => {
      if (
        event.dataTransfer.types.includes(SSIS_TOOLBOX_BLUEPRINT_MIME)
        || event.dataTransfer.types.includes(SSIS_TOOLBOX_SHARED_SCRIPT_MIME)
        || event.dataTransfer.types.includes(SSIS_TOOLBOX_EXT_MIME)
        || event.dataTransfer.types.includes(SSIS_TOOLBOX_MIME)
        || event.dataTransfer.types.includes('text/plain')
      ) {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        if (!dropActive) setDropActive(true)
        engineRef.current?.setDropContainer(dropAt(event).container?.id ?? null)
      }
    }}
    onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDropActive(false)
        engineRef.current?.setDropContainer(null)
      }
    }}
    onDrop={event => {
      setDropActive(false)
      engineRef.current?.setDropContainer(null)
      const bpRaw = event.dataTransfer.getData(SSIS_TOOLBOX_BLUEPRINT_MIME)
      if (bpRaw && onDropBlueprint) {
        const parsed = parseBlueprintDragPayload(bpRaw)
        if (parsed) {
          event.preventDefault()
          const { world, container } = dropAt(event)
          onDropBlueprint(parsed, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
          return
        }
      }
      const scriptRaw = event.dataTransfer.getData(SSIS_TOOLBOX_SHARED_SCRIPT_MIME)
      if (scriptRaw && onDropSharedScript) {
        const parsed = parseSharedScriptDragPayload(scriptRaw)
        if (parsed) {
          event.preventDefault()
          const { world, container } = dropAt(event)
          const effectivePayload: SsisSharedScriptDragPayload = gestures.matches('ssisLibrary.insertCopy', event)
            ? { ...parsed, mode: 'copy' }
            : parsed
          onDropSharedScript(effectivePayload, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
          return
        }
      }
      const extRaw = event.dataTransfer.getData(SSIS_TOOLBOX_EXT_MIME)
      if (extRaw && onDropExtensionTask) {
        const parsed = parseExtensionTaskDragPayload(extRaw)
        if (parsed) {
          event.preventDefault()
          const { world, container } = dropAt(event)
          onDropExtensionTask(parsed, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
          return
        }
      }
      const raw = event.dataTransfer.getData(SSIS_TOOLBOX_MIME) || event.dataTransfer.getData('text/plain')
      if (!executableKindSet.has(raw)) return
      event.preventDefault()
      const kind = raw as SsisExecutableKind
      const { world, container } = dropAt(event)
      onDropToolboxItem(kind, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
    }}
  >
    <div
      ref={setSurfaceRef}
      className="ssis-canvas-surface"
      tabIndex={0}
      role="application"
      aria-label="SSIS Control Flow Canvas"
      onContextMenuCapture={event => {
        lastPointerRef.current = { x: event.clientX, y: event.clientY }
      }}
    />
    {/* Read out, since the focus stays on the canvas. Always there, because a region that comes with its text is not announced. */}
    <span className="visually-hidden" role="status" data-ssis-selected-name="">{selectedName}</span>

    {active && !failed && topHud && <div className="ssis-canvas-hud-top">
      {topHud}
    </div>}

    {active && !failed && renameTarget && onCommitRename && onCancelRename && <CanvasInlineRename
      target={renameTarget}
      cameraSource={cameraSource}
      onCommit={onCommitRename}
      onCancel={onCancelRename}
      restoreFocus={restoreCanvasFocus}
    />}

    {failed && <div className="ssis-canvas-fallback" role="alert">
      <Icon name="warning" />
      <span>WebGL canvas context was unavailable.</span>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setRetryCount(c => c + 1)}>
        <Icon name="refresh" />
        <span>Retry Canvas</span>
      </button>
    </div>}

    {!failed && executables.length === 0 && emptyMessage && <div className="ssis-canvas-empty-hint" aria-live="polite">
      <Icon name="ssis-controlflow" />
      <span>{emptyMessage}</span>
    </div>}

    {/* Bottom-left Calm Pro Zoom & Mode HUD */}
    <div className="ssis-canvas-hud-bl" role="toolbar" aria-label="Canvas navigation controls">
      <button
        type="button"
        className={`ssis-hud-btn${interactionMode === 'select' ? ' is-active' : ''}`}
        title="Select & Marquee Mode (drag empty area to box-select)"
        aria-pressed={interactionMode === 'select'}
        onClick={() => onInteractionModeChange('select')}
      >
        <Icon name="cursor" />
      </button>
      <button
        type="button"
        className={`ssis-hud-btn${interactionMode === 'pan' ? ' is-active' : ''}`}
        title="Pan Mode (or Middle-click + drag)"
        aria-pressed={interactionMode === 'pan'}
        onClick={() => onInteractionModeChange('pan')}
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

    {/* Bottom-right Interactive <canvas> Minimap */}
    {showMinimap && !failed && <Minimap
      scene={scene}
      cameraSource={cameraSource}
      selectedNodes={selectedNodes}
      colors={palette}
      active={active && minimapHasRoom}
      onNavigate={handleMinimapNavigate}
    />}
  </div>
}
