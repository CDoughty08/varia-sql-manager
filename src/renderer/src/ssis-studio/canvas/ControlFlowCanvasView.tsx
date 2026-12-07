// Reusable PixiJS canvas surface shared by Control Flow and Event Handlers tabs (PR 3A).
import { useEffect, useMemo, useRef, useState } from 'react'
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
  buildControlFlowScene,
  findContainerAtPoint,
  type ControlFlowScene,
  type DragReparentTarget,
  type Point
} from './ControlFlowGraph'
import Minimap from './Minimap'
import type { SsisCanvasColors, SsisCanvasEngine } from './SsisCanvasEngine'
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
  getViewportCenterWorld(): Point
  panToNode(nodeId: string): boolean
}

export interface ControlFlowCanvasViewProps {
  readonly packageId: string
  readonly scopeKey: string
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly layout: SsisCanvasLayoutDto
  readonly selectedNodes: ReadonlySet<string>
  readonly selectedConstraints: ReadonlySet<string>
  readonly nodeExecutionStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  readonly heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>
  readonly portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>
  readonly resolveTaskIcon?: (executable: SsisExecutableDto) => string | undefined
  readonly interactionMode: 'select' | 'pan'
  readonly showMinimap: boolean
  readonly onInteractionModeChange: (mode: 'select' | 'pan') => void
  readonly onSelectNodes: (ids: ReadonlySet<string>) => void
  readonly onSelectConstraint: (id: string | null) => void
  readonly onToggleContainerCollapse: (containerId: string) => void
  readonly onCommitDrag: (dx: number, dy: number, reparentTarget?: DragReparentTarget) => void
  readonly onConnect: (fromNodeId: string, toNodeId: string) => void
  readonly onDropToolboxItem: (kind: SsisExecutableKind, position: Point, parentContainerId: string | null) => void
  readonly onDropExtensionTask?: (extension: SsisExtensionTaskView, position: Point, parentContainerId: string | null) => void
  readonly onDropSharedScript?: (payload: SsisSharedScriptDragPayload, position: Point, parentContainerId: string | null) => void
  readonly onDropBlueprint?: (payload: SsisBlueprintDragPayload, position: Point, parentContainerId: string | null) => void
  readonly onDoubleClickNode: (nodeId: string) => void
  readonly onDoubleClickConstraint: (constraintId: string) => void
  readonly onViewportChanged: (camera: Camera) => void
  readonly canvasHandleRef?: React.MutableRefObject<ControlFlowCanvasHandle | null>
  readonly emptyMessage?: string
}

const executableKindSet = new Set<string>(ssisExecutableKinds)

export function useSsisCanvasColors(): SsisCanvasColors {
  const { theme } = useWorkbench()
  const active = useServiceSnapshot(theme).active
  const colors = active.colors
  const isDark = active.type === 'dark'

  return useMemo<SsisCanvasColors>(() => ({
    isDark,
    canvas: colors['editor.background'],
    dots: colors['charts.canvasDots'],
    card: colors['editorWidget.background'],
    cardHeader: colors['sideBar.background'],
    containerBg: colors['sideBar.background'],
    overlay: colors['menu.background'],
    text: colors.foreground,
    textStrong: colors['settings.headerForeground'],
    muted: colors.descriptionForeground,
    border: colors['panel.border'],
    borderStrong: colors['editorWidget.border'],
    accent: colors.focusBorder,
    accentSurface: colors['list.inactiveSelectionBackground'],
    textAccent: colors['list.highlightForeground'],
    selection: colors['list.activeSelectionBackground'],
    success: colors.successForeground,
    error: colors.errorForeground,
    warning: colors.warningForeground,
    blue: colors['charts.blue'],
    purple: colors['charts.purple'],
    teal: colors['charts.green']
  }), [colors, isDark])
}

export default function ControlFlowCanvasView({
  packageId,
  scopeKey,
  executables,
  precedenceConstraints,
  layout,
  selectedNodes,
  selectedConstraints,
  nodeExecutionStatuses,
  heatMapMetrics,
  portabilityTiers,
  resolveTaskIcon,
  interactionMode,
  showMinimap,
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
  canvasHandleRef,
  emptyMessage
}: ControlFlowCanvasViewProps) {
  const { platform, gestures } = useWorkbench()
  const palette = useSsisCanvasColors()
  const hostRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<SsisCanvasEngine | undefined>(undefined)
  const pendingPanNodeIdRef = useRef<string | null>(null)
  const pendingZoomToFitRef = useRef(false)

  const [camera, setCamera] = useState<Camera>(() => (
    layout.viewport
      ? { x: layout.viewport.x, y: layout.viewport.y, scale: layout.viewport.zoom }
      : { x: 0, y: 0, scale: 1 }
  ))
  const [viewportSize, setViewportSize] = useState<{ readonly width: number; readonly height: number }>({ width: 960, height: 600 })
  const [failed, setFailed] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [dropActive, setDropActive] = useState(false)

  const scene: ControlFlowScene = useMemo(
    () => buildControlFlowScene(executables, precedenceConstraints, layout, scopeKey),
    [executables, precedenceConstraints, layout, scopeKey]
  )

  const latestRef = useRef({
    scene,
    palette,
    selectedNodes,
    selectedConstraints,
    nodeExecutionStatuses,
    heatMapMetrics,
    portabilityTiers,
    resolveTaskIcon,
    interactionMode,
    onSelectNodes,
    onSelectConstraint,
    onToggleContainerCollapse,
    onCommitDrag,
    onConnect,
    onDoubleClickNode,
    onDoubleClickConstraint,
    onViewportChanged
  })
  latestRef.current = {
    scene,
    palette,
    selectedNodes,
    selectedConstraints,
    nodeExecutionStatuses,
    heatMapMetrics,
    portabilityTiers,
    resolveTaskIcon,
    interactionMode,
    onSelectNodes,
    onSelectConstraint,
    onToggleContainerCollapse,
    onCommitDrag,
    onConnect,
    onDoubleClickNode,
    onDoubleClickConstraint,
    onViewportChanged
  }

  // Track last pointer client coordinates so MenuService (`useMenuTarget`) can hit-test the exact right-clicked entity
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  const menuTargetRef = useMenuTarget<HTMLDivElement>(() => {
    const engine = engineRef.current
    const curScene = latestRef.current.scene
    const selNodes = latestRef.current.selectedNodes
    const selConstraints = latestRef.current.selectedConstraints

    const pointer = lastPointerRef.current
    lastPointerRef.current = null
    if (engine && pointer) {
      const hit = engine.hitTestClient(pointer.x, pointer.y)
      if (hit.kind === 'node') {
        const node = curScene.nodeById.get(hit.nodeId)
        if (node) {
          return {
            kind: 'ssisCanvas',
            packageId,
            scopeKey,
            targetKind: node.isContainer ? 'container' : 'task',
            nodeId: node.id,
            multiSelected: selNodes.size > 1,
            disabled: node.executable.disabled,
            collapsed: node.collapsed
          } satisfies SsisCanvasTarget
        }
      }
      if (hit.kind === 'constraint') {
        const edge = curScene.constraintById.get(hit.constraintId)
        if (edge) {
          return {
            kind: 'ssisCanvas',
            packageId,
            scopeKey,
            targetKind: 'constraint',
            constraintId: edge.id,
            constraintValue: edge.constraint.value,
            constraintOr: !edge.constraint.logicalAnd,
            disabled: edge.constraint.disabled
          } satisfies SsisCanvasTarget
        }
      }
    }

    // Keyboard context menu (Shift+F10) falls back to active selection
    if (selNodes.size > 0) {
      const firstId = [...selNodes][0]!
      const node = curScene.nodeById.get(firstId)
      if (node) {
        return {
          kind: 'ssisCanvas',
          packageId,
          scopeKey,
          targetKind: node.isContainer ? 'container' : 'task',
          nodeId: node.id,
          multiSelected: selNodes.size > 1,
          disabled: node.executable.disabled,
          collapsed: node.collapsed
        } satisfies SsisCanvasTarget
      }
    }
    if (selConstraints.size > 0) {
      const firstId = [...selConstraints][0]!
      const edge = curScene.constraintById.get(firstId)
      if (edge) {
        return {
          kind: 'ssisCanvas',
          packageId,
          scopeKey,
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
      packageId,
      scopeKey,
      targetKind: 'canvas'
    } satisfies SsisCanvasTarget
  })

  useEffect(() => {
    const element = hostRef.current
    if (!element) return
    let disposed = false
    setFailed(false)

    void import('./SsisCanvasEngine').then(({ SsisCanvasEngine }) => {
      if (disposed) return
      const cur = latestRef.current
      const initialCamera = layout.viewport
        ? { x: layout.viewport.x, y: layout.viewport.y, scale: layout.viewport.zoom }
        : undefined
      engineRef.current = new SsisCanvasEngine({
        root: element,
        scene: cur.scene,
        colors: cur.palette,
        selectedNodes: cur.selectedNodes,
        selectedConstraints: cur.selectedConstraints,
        nodeExecutionStatuses: cur.nodeExecutionStatuses,
        heatMapMetrics: cur.heatMapMetrics,
        portabilityTiers: cur.portabilityTiers,
        resolveTaskIcon: cur.resolveTaskIcon,
        ...(initialCamera ? { camera: initialCamera } : {}),
        interactionMode: cur.interactionMode,
        platform,
        onSelectNodes: ids => latestRef.current.onSelectNodes(ids),
        onSelectConstraint: id => latestRef.current.onSelectConstraint(id),
        onToggleContainerCollapse: id => latestRef.current.onToggleContainerCollapse(id),
        onPreviewDrag: () => {},
        onCommitDrag: (dx, dy, reparentTarget) => {
          latestRef.current.onCommitDrag(dx, dy, reparentTarget)
        },
        onConnect: (fromId, toId) => latestRef.current.onConnect(fromId, toId),
        onDoubleClickNode: id => latestRef.current.onDoubleClickNode(id),
        onDoubleClickConstraint: id => latestRef.current.onDoubleClickConstraint(id),
        onCameraChanged: (nextCam, w, h, userInitiated) => {
          setCamera(nextCam)
          setViewportSize(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
          if (userInitiated) latestRef.current.onViewportChanged(nextCam)
        },
        onInitialized: () => {
          const eng = engineRef.current
          if (!eng) return
          if (pendingZoomToFitRef.current) {
            pendingZoomToFitRef.current = false
            eng.zoomToFit()
          }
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
        },
        onFailed: () => { if (!disposed) setFailed(true) }
      })
    }).catch(() => {
      if (!disposed) setFailed(true)
    })

    return () => {
      disposed = true
      engineRef.current?.dispose()
      engineRef.current = undefined
    }
    // Engine mounts once per scope (re-created on Retry or scope change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, retryCount, platform])

  useEffect(() => {
    const eng = engineRef.current
    eng?.update(scene, selectedNodes, selectedConstraints, interactionMode, nodeExecutionStatuses, resolveTaskIcon, undefined, heatMapMetrics, portabilityTiers)
    if (eng && eng.isReady()) {
      if (pendingZoomToFitRef.current) {
        pendingZoomToFitRef.current = false
        eng.zoomToFit()
      }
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
    }
  }, [scene, selectedNodes, selectedConstraints, interactionMode, nodeExecutionStatuses, resolveTaskIcon, heatMapMetrics, portabilityTiers])

  useEffect(() => {
    engineRef.current?.colors(palette)
  }, [palette])

  useEffect(() => {
    if (!canvasHandleRef) return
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
      }
    }
    return () => { canvasHandleRef.current = null }
  }, [canvasHandleRef])

  const zoomPercent = Math.round(camera.scale * 100)

  return <div
    ref={menuTargetRef}
    className={`ssis-canvas-shell${dropActive ? ' is-drop-active' : ''}`}
    data-ssis-canvas="true"
    onContextMenuCapture={event => {
      lastPointerRef.current = { x: event.clientX, y: event.clientY }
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
      }
    }}
    onDragLeave={event => {
      if (dropActive && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDropActive(false)
      }
    }}
    onDrop={event => {
      setDropActive(false)
      const bpRaw = event.dataTransfer.getData(SSIS_TOOLBOX_BLUEPRINT_MIME)
      if (bpRaw && onDropBlueprint) {
        const parsed = parseBlueprintDragPayload(bpRaw)
        if (parsed) {
          event.preventDefault()
          const eng = engineRef.current
          const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 120, y: 100 }
          const container = findContainerAtPoint(scene, world.x, world.y)
          onDropBlueprint(parsed, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
          return
        }
      }
      const scriptRaw = event.dataTransfer.getData(SSIS_TOOLBOX_SHARED_SCRIPT_MIME)
      if (scriptRaw && onDropSharedScript) {
        const parsed = parseSharedScriptDragPayload(scriptRaw)
        if (parsed) {
          event.preventDefault()
          const eng = engineRef.current
          const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 120, y: 100 }
          const container = findContainerAtPoint(scene, world.x, world.y)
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
          const eng = engineRef.current
          const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 120, y: 100 }
          const container = findContainerAtPoint(scene, world.x, world.y)
          onDropExtensionTask(parsed, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
          return
        }
      }
      const raw = event.dataTransfer.getData(SSIS_TOOLBOX_MIME) || event.dataTransfer.getData('text/plain')
      if (!executableKindSet.has(raw)) return
      event.preventDefault()
      const kind = raw as SsisExecutableKind
      const eng = engineRef.current
      const world = eng ? eng.clientToWorld(event.clientX, event.clientY) : { x: 120, y: 100 }
      const container = findContainerAtPoint(scene, world.x, world.y)
      onDropToolboxItem(kind, { x: world.x - 114, y: world.y - 32 }, container?.id ?? null)
    }}
  >
    <div
      ref={hostRef}
      className="ssis-canvas-surface"
      tabIndex={0}
      role="application"
      aria-label="SSIS Control Flow Canvas"
    />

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
        <Icon name="edit" />
      </button>
      <button
        type="button"
        className={`ssis-hud-btn${interactionMode === 'pan' ? ' is-active' : ''}`}
        title="Pan Mode (or Middle-click + drag)"
        aria-pressed={interactionMode === 'pan'}
        onClick={() => onInteractionModeChange('pan')}
      >
        <Icon name="arrow-swap" />
      </button>
      <span className="ssis-hud-sep" aria-hidden="true" />
      <button type="button" className="ssis-hud-btn" title="Zoom Out (Ctrl+Alt+-)" aria-label="Zoom Out" onClick={() => engineRef.current?.zoom(1 / 1.2)}>
        <Icon name="zoom-out" />
      </button>
      <button type="button" className="ssis-hud-btn ssis-hud-zoom-pct" title="Reset Zoom to 100%" onClick={() => engineRef.current?.resetZoom()}>
        {zoomPercent}%
      </button>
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
      camera={camera}
      viewportWidth={viewportSize.width}
      viewportHeight={viewportSize.height}
      selectedNodes={selectedNodes}
      colors={palette}
      onNavigate={nextCam => engineRef.current?.setCamera(nextCam, true)}
    />}
  </div>
}
