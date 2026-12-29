// Interactive pan/viewport minimap rendered strictly via HTML5 <canvas> (no inline vector markup, per tests/icons.test.ts).
import { memo, useCallback, useEffect, useRef } from 'react'
import { toolboxItemForKind } from '../../../../shared/ssis-studio/graph'
import type { SsisColumnTraceDto } from '../../../../shared/ssis-studio/dataflow'
import { windowOf, windows } from '../../core/windows'
import { viewport, type Camera } from '../../plans/geometry'
import type { ControlFlowScene } from './ControlFlowGraph'
import { buildLineageHighlightSets, lineageDims, type DataFlowScene } from './DataFlowGraph'
import type { SsisCanvasColors } from './SsisCanvasEngine'
import { registerVisibleMinimap } from './minimap-visibility'

/** Lightweight camera/viewport subscription source so pan/zoom redraws Minimap without React re-renders (M-01). */
export interface MinimapCameraSource {
  getCamera(): Camera
  getViewportSize(): { readonly width: number; readonly height: number }
  subscribe(listener: () => void): () => void
}

export interface SsisMinimapProps {
  readonly scene?: ControlFlowScene
  readonly dataFlowScene?: DataFlowScene
  readonly activeLineage?: SsisColumnTraceDto | null
  readonly camera?: Camera
  readonly viewportWidth?: number
  readonly viewportHeight?: number
  readonly cameraSource?: MinimapCameraSource
  readonly selectedNodes: ReadonlySet<string>
  readonly colors: SsisCanvasColors
  readonly active?: boolean
  /** False while the canvas engine has not yet reported its initial camera; keeps the box measurable for fit-to-view without drawing a stale top-left frame. */
  readonly ready?: boolean
  readonly onNavigate: (camera: Camera) => void
}

const MINIMAP_W = 172
const MINIMAP_H = 104
const PAD = 6
const DEFAULT_CAMERA: Camera = { x: 0, y: 0, scale: 1 }

const Minimap = memo(function Minimap({
  scene,
  dataFlowScene,
  activeLineage,
  camera,
  viewportWidth,
  viewportHeight,
  cameraSource,
  selectedNodes,
  colors,
  active = true,
  ready = true,
  onNavigate
}: SsisMinimapProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const draggingRef = useRef(false)
  const dragMappingRef = useRef<{ readonly scale: number; readonly offsetX: number; readonly offsetY: number } | null>(null)
  const rafRef = useRef<number | null>(null)
  const rafViewRef = useRef<Window | null>(null)
  const prevReadyRef = useRef(ready)

  const latestPropsRef = useRef({
    scene,
    dataFlowScene,
    activeLineage,
    camera,
    viewportWidth,
    viewportHeight,
    cameraSource,
    selectedNodes,
    colors,
    ready,
    onNavigate
  })
  latestPropsRef.current = {
    scene,
    dataFlowScene,
    activeLineage,
    camera,
    viewportWidth,
    viewportHeight,
    cameraSource,
    selectedNodes,
    colors,
    ready,
    onNavigate
  }

  const getActiveCameraAndViewport = () => {
    const p = latestPropsRef.current
    if (p.cameraSource) {
      const vp = p.cameraSource.getViewportSize()
      return {
        cam: p.cameraSource.getCamera(),
        vpW: Math.max(1, vp.width || 960),
        vpH: Math.max(1, vp.height || 600)
      }
    }
    return {
      cam: p.camera ?? DEFAULT_CAMERA,
      vpW: Math.max(1, p.viewportWidth ?? 960),
      vpH: Math.max(1, p.viewportHeight ?? 600)
    }
  }

  // Compute world-to-minimap transform covering both scene bounds and active viewport
  const computeMapping = () => {
    const p = latestPropsRef.current
    const activeBounds = p.dataFlowScene
      ? p.dataFlowScene.bounds
      : (p.scene?.bounds ?? { x: 0, y: 0, width: 640, height: 360 })
    const { cam, vpW, vpH } = getActiveCameraAndViewport()
    const view = viewport(cam, vpW, vpH)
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

  const drawNow = useCallback(() => {
    const p = latestPropsRef.current
    if (!p.ready) return
    const el = canvasRef.current
    if (!el) return
    const ctx = el.getContext('2d')
    if (!ctx) return

    const dpr = windowOf(el).devicePixelRatio || 1
    if (el.width !== Math.round(MINIMAP_W * dpr) || el.height !== Math.round(MINIMAP_H * dpr)) {
      el.width = Math.round(MINIMAP_W * dpr)
      el.height = Math.round(MINIMAP_H * dpr)
    }

    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, MINIMAP_W, MINIMAP_H)

    // Background fill
    ctx.fillStyle = p.colors.canvas
    ctx.fillRect(0, 0, MINIMAP_W, MINIMAP_H)

    const { cam, vpW, vpH } = getActiveCameraAndViewport()
    const { scale, offsetX, offsetY, view } = dragMappingRef.current
      ? { ...dragMappingRef.current, view: viewport(cam, vpW, vpH) }
      : computeMapping()
    const toX = (wx: number) => wx * scale + offsetX
    const toY = (wy: number) => wy * scale + offsetY

    if (p.dataFlowScene) {
      const lineageSets = buildLineageHighlightSets(p.activeLineage ?? null)
      ctx.lineWidth = 1.1
      for (const edge of p.dataFlowScene.paths) {
        const lit = lineageSets ? lineageSets.paths.has(edge.id) : false
        const dimmed = lineageDims(lineageSets, lit, false)
        // A contrast theme has a gray for what a theme fades, which stays readable.
        const c = (dimmed && p.colors.faded) || p.colors
        ctx.strokeStyle = lit ? c.accent : edge.path.isErrorOutput ? c.error : c.teal
        ctx.globalAlpha = dimmed && !p.colors.faded ? 0.18 : 0.85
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

      for (const comp of p.dataFlowScene.components) {
        const lit = lineageSets ? lineageSets.components.has(comp.id) : false
        const selected = p.selectedNodes.has(comp.id)
        const dimmed = lineageDims(lineageSets, lit, selected)
        const c = (dimmed && p.colors.faded) || p.colors
        ctx.fillStyle = selected || lit
          ? c.accent
          : comp.component.role === 'Source'
            ? c.blue
            : comp.component.role === 'Destination'
              ? c.success
              : c.purple
        ctx.globalAlpha = dimmed && !p.colors.faded ? 0.25 : 0.88
        ctx.fillRect(toX(comp.x), toY(comp.y), Math.max(3, comp.width * scale), Math.max(2.5, comp.height * scale))
      }
    } else if (p.scene) {
      for (const node of p.scene.nodes) {
        if (!node.isContainer) continue
        const x = toX(node.x)
        const y = toY(node.y)
        const w = Math.max(3, node.width * scale)
        const h = Math.max(2.5, node.height * scale)
        ctx.fillStyle = p.colors.cardHeader
        ctx.globalAlpha = 0.72
        ctx.fillRect(x, y, w, h)
        ctx.strokeStyle = p.selectedNodes.has(node.id) ? p.colors.accent : p.colors.borderStrong
        ctx.lineWidth = 1
        ctx.globalAlpha = 0.9
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, h - 1))
      }

      ctx.lineWidth = 1
      ctx.globalAlpha = 0.7
      for (const edge of p.scene.constraints) {
        ctx.strokeStyle = edge.constraint.value === 'Failure'
          ? p.colors.error
          : edge.constraint.value === 'Completion'
            ? p.colors.blue
            : p.colors.success
        ctx.beginPath()
        ctx.moveTo(toX(edge.p0.x), toY(edge.p0.y))
        ctx.bezierCurveTo(
          toX(edge.cp1.x), toY(edge.cp1.y),
          toX(edge.cp2.x), toY(edge.cp2.y),
          toX(edge.p3.x), toY(edge.p3.y)
        )
        ctx.stroke()
      }

      for (const node of p.scene.nodes) {
        if (node.isContainer) continue
        const spec = toolboxItemForKind(node.executable.kind)
        const fill = p.selectedNodes.has(node.id)
          ? p.colors.accent
          : p.colors.faded ? (node.executable.disabled ? p.colors.faded : p.colors).text // In a contrast theme the accent is the selection's color alone.
          : spec.accent === 'blue'
            ? p.colors.blue
            : spec.accent === 'purple'
              ? p.colors.purple
              : spec.accent === 'teal'
                ? p.colors.teal
                : spec.accent === 'warning'
                  ? p.colors.warning
                  : spec.accent === 'success'
                    ? p.colors.success
                    : p.colors.accent
        ctx.fillStyle = fill
        ctx.globalAlpha = node.executable.disabled && !p.colors.faded ? 0.35 : 0.85
        ctx.fillRect(toX(node.x), toY(node.y), Math.max(3, node.width * scale), Math.max(2.5, node.height * scale))
      }
    }

    // Draw live viewport frame
    const vx = toX(view.x)
    const vy = toY(view.y)
    const vw = Math.max(8, view.width * scale)
    const vh = Math.max(6, view.height * scale)
    ctx.fillStyle = p.colors.accent
    ctx.globalAlpha = 0.14
    ctx.fillRect(vx, vy, vw, vh)
    ctx.strokeStyle = p.colors.accent
    ctx.lineWidth = 1.25
    ctx.globalAlpha = 0.92
    ctx.strokeRect(vx + 0.5, vy + 0.5, Math.max(2, vw - 1), Math.max(2, vh - 1))

    ctx.restore()
  }, [])

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return
    const view = canvasRef.current ? windowOf(canvasRef.current) : window
    rafViewRef.current = view
    rafRef.current = view.requestAnimationFrame(() => {
      rafRef.current = null
      rafViewRef.current = null
      drawNow()
    })
  }, [drawNow])

  useEffect(() => {
    if (!active) return
    return registerVisibleMinimap()
  }, [active])

  useEffect(() => {
    drawNow()
  }, [scene, dataFlowScene, activeLineage, camera, viewportWidth, viewportHeight, selectedNodes, colors, drawNow])

  useEffect(() => {
    const wasReady = prevReadyRef.current
    prevReadyRef.current = ready
    if (!wasReady && ready) drawNow()
  }, [ready, drawNow])

  // M-01: Subscribe to imperative camera updates with rAF coalescing (zero parent React re-renders).
  useEffect(() => {
    if (!cameraSource) return
    const unsubscribe = cameraSource.subscribe(scheduleDraw)
    drawNow()
    return () => {
      unsubscribe()
      if (rafRef.current !== null) {
        ;(rafViewRef.current ?? window).cancelAnimationFrame(rafRef.current)
        rafRef.current = null
        rafViewRef.current = null
      }
    }
  }, [cameraSource, scheduleDraw, drawNow])

  // M-05: Listen for display DPR changes (moving window across 100%/150%/200% monitors) so canvas stays sharp.
  useEffect(() => {
    if (typeof window === 'undefined') return
    let activeMql: MediaQueryList | null = null
    let disposed = false

    const handleChange = () => {
      if (disposed) return
      drawNow()
      listen()
    }

    const listen = () => {
      if (activeMql) {
        activeMql.removeEventListener('change', handleChange)
        activeMql = null
      }
      const view = canvasRef.current ? windowOf(canvasRef.current) : window
      if (typeof view.matchMedia !== 'function') return
      const dpr = view.devicePixelRatio || 1
      const mql = view.matchMedia(`(resolution: ${dpr}dppx)`)
      activeMql = mql
      mql.addEventListener('change', handleChange)
    }

    listen()
    const adoption = windows.onDidAdopt(() => {
      if (disposed) return
      listen()
      drawNow()
    })
    return () => {
      disposed = true
      adoption.dispose()
      if (activeMql) {
        activeMql.removeEventListener('change', handleChange)
        activeMql = null
      }
    }
  }, [drawNow])

  const endDrag = () => {
    const hadMapping = dragMappingRef.current !== null
    draggingRef.current = false
    dragMappingRef.current = null
    // M-05: Immediately re-draw with recomputed bounds so the minimap never stays frozen on stale drag transform.
    if (hadMapping) drawNow()
  }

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
    const { cam, vpW, vpH } = getActiveCameraAndViewport()
    latestPropsRef.current.onNavigate({
      scale: cam.scale,
      x: Math.round(vpW / 2 - worldX * cam.scale),
      y: Math.round(vpH / 2 - worldY * cam.scale)
    })
  }

  return <div className="ssis-minimap" role="region" aria-label="Canvas Minimap" style={ready ? undefined : { visibility: 'hidden' }}>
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
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
        endDrag()
      }}
      onPointerCancel={() => {
        endDrag()
      }}
      onLostPointerCapture={() => {
        endDrag()
      }}
    />
  </div>
})

export default Minimap
