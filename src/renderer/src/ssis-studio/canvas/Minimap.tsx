// Interactive pan/viewport minimap rendered strictly via HTML5 <canvas> (no inline vector markup, per tests/icons.test.ts).
import { useEffect, useRef } from 'react'
import { toolboxItemForKind } from '../../../../shared/ssis-studio/graph'
import type { SsisColumnTraceDto } from '../../../../shared/ssis-studio/dataflow'
import { viewport, type Camera } from '../../plans/geometry'
import type { ControlFlowScene } from './ControlFlowGraph'
import { buildLineageHighlightSets, type DataFlowScene } from './DataFlowGraph'
import type { SsisCanvasColors } from './SsisCanvasEngine'

export interface SsisMinimapProps {
  readonly scene?: ControlFlowScene
  readonly dataFlowScene?: DataFlowScene
  readonly activeLineage?: SsisColumnTraceDto | null
  readonly camera: Camera
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly selectedNodes: ReadonlySet<string>
  readonly colors: SsisCanvasColors
  readonly onNavigate: (camera: Camera) => void
}

const MINIMAP_W = 172
const MINIMAP_H = 104
const PAD = 6

export default function Minimap({
  scene,
  dataFlowScene,
  activeLineage,
  camera,
  viewportWidth,
  viewportHeight,
  selectedNodes,
  colors,
  onNavigate
}: SsisMinimapProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const draggingRef = useRef(false)
  const dragMappingRef = useRef<{ readonly scale: number; readonly offsetX: number; readonly offsetY: number } | null>(null)
  const activeBounds = dataFlowScene ? dataFlowScene.bounds : (scene?.bounds ?? { x: 0, y: 0, width: 640, height: 360 })

  // Compute world-to-minimap transform covering both scene bounds and active viewport
  const computeMapping = () => {
    const view = viewport(camera, Math.max(1, viewportWidth), Math.max(1, viewportHeight))
    const minX = Math.min(activeBounds.x, view.x)
    const minY = Math.min(activeBounds.y, view.y)
    const maxX = Math.max(activeBounds.x + activeBounds.width, view.x + view.width)
    const maxY = Math.max(activeBounds.y + activeBounds.height, view.y + view.height)
    const worldW = Math.max(1, maxX - minX)
    const worldH = Math.max(1, maxY - minY)
    const innerW = MINIMAP_W - PAD * 2
    const innerH = MINIMAP_H - PAD * 2
    const scale = Math.min(innerW / worldW, innerH / worldH)
    const offsetX = PAD + (innerW - worldW * scale) / 2 - minX * scale
    const offsetY = PAD + (innerH - worldH * scale) / 2 - minY * scale
    return { scale, offsetX, offsetY, view }
  }

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const ctx = el.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    if (el.width !== Math.round(MINIMAP_W * dpr) || el.height !== Math.round(MINIMAP_H * dpr)) {
      el.width = Math.round(MINIMAP_W * dpr)
      el.height = Math.round(MINIMAP_H * dpr)
    }

    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, MINIMAP_W, MINIMAP_H)

    // Background fill
    ctx.fillStyle = colors.canvas
    ctx.fillRect(0, 0, MINIMAP_W, MINIMAP_H)

    const { scale, offsetX, offsetY, view } = dragMappingRef.current
      ? { ...dragMappingRef.current, view: viewport(camera, Math.max(1, viewportWidth), Math.max(1, viewportHeight)) }
      : computeMapping()
    const toX = (wx: number) => wx * scale + offsetX
    const toY = (wy: number) => wy * scale + offsetY

    if (dataFlowScene) {
      const lineageSets = buildLineageHighlightSets(activeLineage ?? null)
      // Draw Data Flow paths (stroke corridor-routed samples cleanly, P2-08)
      ctx.lineWidth = 1.1
      for (const edge of dataFlowScene.paths) {
        const lit = lineageSets ? lineageSets.paths.has(edge.id) : false
        ctx.strokeStyle = lit ? colors.accent : edge.path.isErrorOutput ? colors.error : colors.teal
        ctx.globalAlpha = lineageSets && !lit ? 0.18 : 0.85
        ctx.setLineDash(edge.path.isErrorOutput ? [3, 2] : [])
        ctx.beginPath()
        if (edge.routedViaSamples && edge.samples.length >= 2) {
          ctx.moveTo(toX(edge.samples[0]!.x), toY(edge.samples[0]!.y))
          for (let i = 1; i < edge.samples.length; i++) {
            ctx.lineTo(toX(edge.samples[i]!.x), toY(edge.samples[i]!.y))
          }
        } else {
          ctx.moveTo(toX(edge.p0.x), toY(edge.p0.y))
          ctx.bezierCurveTo(
            toX(edge.cp1.x), toY(edge.cp1.y),
            toX(edge.cp2.x), toY(edge.cp2.y),
            toX(edge.p3.x), toY(edge.p3.y)
          )
        }
        ctx.stroke()
      }
      ctx.setLineDash([])

      // Draw Data Flow component cards
      for (const comp of dataFlowScene.components) {
        const lit = lineageSets ? lineageSets.components.has(comp.id) : false
        ctx.fillStyle = selectedNodes.has(comp.id) || lit
          ? colors.accent
          : comp.component.role === 'Source'
            ? colors.blue
            : comp.component.role === 'Destination'
              ? colors.success
              : colors.purple
        ctx.globalAlpha = lineageSets && !lit ? 0.25 : 0.88
        ctx.fillRect(toX(comp.x), toY(comp.y), Math.max(3, comp.width * scale), Math.max(2.5, comp.height * scale))
      }
    } else if (scene) {
      // Draw containers first
      for (const node of scene.nodes) {
        if (!node.isContainer) continue
        const x = toX(node.x)
        const y = toY(node.y)
        const w = Math.max(3, node.width * scale)
        const h = Math.max(3, node.height * scale)
        ctx.fillStyle = colors.cardHeader
        ctx.globalAlpha = 0.72
        ctx.fillRect(x, y, w, h)
        ctx.strokeStyle = selectedNodes.has(node.id) ? colors.accent : colors.borderStrong
        ctx.lineWidth = 1
        ctx.globalAlpha = 0.9
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, h - 1))
      }

      // Draw constraints
      ctx.lineWidth = 1
      ctx.globalAlpha = 0.7
      for (const edge of scene.constraints) {
        ctx.strokeStyle = edge.constraint.value === 'Failure'
          ? colors.error
          : edge.constraint.value === 'Completion'
            ? colors.blue
            : colors.success
        ctx.beginPath()
        ctx.moveTo(toX(edge.p0.x), toY(edge.p0.y))
        ctx.bezierCurveTo(
          toX(edge.cp1.x), toY(edge.cp1.y),
          toX(edge.cp2.x), toY(edge.cp2.y),
          toX(edge.p3.x), toY(edge.p3.y)
        )
        ctx.stroke()
      }

      // Draw task nodes
      for (const node of scene.nodes) {
        if (node.isContainer) continue
        const spec = toolboxItemForKind(node.executable.kind)
        const fill = selectedNodes.has(node.id)
          ? colors.accent
          : spec.accent === 'blue'
            ? colors.blue
            : spec.accent === 'purple'
              ? colors.purple
              : spec.accent === 'teal'
                ? colors.teal
                : spec.accent === 'warning'
                  ? colors.warning
                  : spec.accent === 'success'
                    ? colors.success
                    : colors.accent
        ctx.fillStyle = fill
        ctx.globalAlpha = node.executable.disabled ? 0.35 : 0.85
        ctx.fillRect(toX(node.x), toY(node.y), Math.max(3, node.width * scale), Math.max(2.5, node.height * scale))
      }
    }

    // Draw live viewport frame
    const vx = toX(view.x)
    const vy = toY(view.y)
    const vw = Math.max(8, view.width * scale)
    const vh = Math.max(6, view.height * scale)
    ctx.fillStyle = colors.accent
    ctx.globalAlpha = 0.14
    ctx.fillRect(vx, vy, vw, vh)
    ctx.strokeStyle = colors.accent
    ctx.lineWidth = 1.25
    ctx.globalAlpha = 0.92
    ctx.strokeRect(vx + 0.5, vy + 0.5, Math.max(2, vw - 1), Math.max(2, vh - 1))

    ctx.restore()
  }, [scene, dataFlowScene, activeLineage, camera, viewportWidth, viewportHeight, selectedNodes, colors])

  const panToClientPoint = (clientX: number, clientY: number) => {
    const el = canvasRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const mx = clientX - rect.left
    const my = clientY - rect.top
    const { scale, offsetX, offsetY } = dragMappingRef.current ?? computeMapping()
    if (scale <= 0) return
    const worldX = (mx - offsetX) / scale
    const worldY = (my - offsetY) / scale
    onNavigate({
      scale: camera.scale,
      x: Math.round(viewportWidth / 2 - worldX * camera.scale),
      y: Math.round(viewportHeight / 2 - worldY * camera.scale)
    })
  }

  return <div className="ssis-minimap" role="region" aria-label="Canvas Minimap">
    <div className="ssis-minimap-label">Minimap</div>
    <canvas
      ref={canvasRef}
      className="ssis-minimap-canvas"
      width={MINIMAP_W}
      height={MINIMAP_H}
      style={{ width: `${MINIMAP_W}px`, height: `${MINIMAP_H}px` }}
      aria-label="Pan canvas viewport"
      onPointerDown={event => {
        if (event.button !== 0) return
        event.preventDefault()
        draggingRef.current = true
        const frozen = computeMapping()
        dragMappingRef.current = { scale: frozen.scale, offsetX: frozen.offsetX, offsetY: frozen.offsetY }
        event.currentTarget.setPointerCapture(event.pointerId)
        panToClientPoint(event.clientX, event.clientY)
      }}
      onPointerMove={event => {
        if (!draggingRef.current) return
        panToClientPoint(event.clientX, event.clientY)
      }}
      onPointerUp={event => {
        draggingRef.current = false
        dragMappingRef.current = null
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      }}
      onPointerCancel={() => {
        draggingRef.current = false
        dragMappingRef.current = null
      }}
      onLostPointerCapture={() => {
        draggingRef.current = false
        dragMappingRef.current = null
      }}
    />
  </div>
}
