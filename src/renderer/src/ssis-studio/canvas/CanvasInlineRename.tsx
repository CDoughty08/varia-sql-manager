import { useLayoutEffect, useRef, useState } from 'react'
import { isElement } from '../../core/focus'
import Icon from '../../Icon'
import type { Camera, Rect } from '../../plans/geometry'
import { isValidSsisObjectName } from './ControlFlowGraph'
import type { MinimapCameraSource } from './Minimap'

export interface CanvasInlineRenameTarget {
  readonly id: string
  readonly initialName: string
  readonly ariaLabel: string
  readonly worldRect: Rect
  readonly existingSiblingNames: ReadonlySet<string>
}

export interface CanvasInlineRenameProps {
  readonly target: CanvasInlineRenameTarget | null
  readonly cameraSource: MinimapCameraSource
  readonly onCommit: (nodeId: string, nextName: string) => void
  readonly onCancel: () => void
  readonly restoreFocus: () => void
}

export const RENAME_SAFE_MARGIN_TOP = 56
export const RENAME_SAFE_MARGIN_BOTTOM = 52
export const RENAME_SAFE_MARGIN_SIDE = 16

/** Validates an inline rename candidate in the exact order enforced by ControlFlowGraph and DataFlowGraph. */
export function validateCanvasInlineRename(
  raw: string,
  existingSiblingNames: ReadonlySet<string>
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Name cannot be empty.'
  if (!isValidSsisObjectName(trimmed)) {
    return 'Name cannot contain SSIS path characters (\\ / : * ? " < > | [ ]).'
  }
  if (existingSiblingNames.has(trimmed.toLowerCase())) {
    return `An item named "${trimmed}" already exists in this scope.`
  }
  return null
}

/**
 * Computes the minimal camera pan needed to bring a node's title box inside safe viewport margins
 * (clearing the top floating HUD and bottom overlays). Returns null when already comfortably visible.
 */
export function computeSafeRenamePan(
  worldRect: Rect,
  camera: Camera,
  viewport: { readonly width: number; readonly height: number }
): Camera | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null
  const left = camera.x + worldRect.x * camera.scale
  const top = camera.y + worldRect.y * camera.scale
  const width = Math.min(Math.max(140, Math.round(worldRect.width * camera.scale)), Math.max(140, viewport.width - 24))
  const height = Math.max(22, Math.round(22 * camera.scale))
  const right = left + width
  const bottom = top + height

  let dx = 0
  if (left < RENAME_SAFE_MARGIN_SIDE) {
    dx = RENAME_SAFE_MARGIN_SIDE - left
  } else if (right > viewport.width - RENAME_SAFE_MARGIN_SIDE) {
    dx = Math.max(RENAME_SAFE_MARGIN_SIDE - left, (viewport.width - RENAME_SAFE_MARGIN_SIDE) - right)
  }

  let dy = 0
  if (top < RENAME_SAFE_MARGIN_TOP) {
    dy = RENAME_SAFE_MARGIN_TOP - top
  } else if (bottom > viewport.height - RENAME_SAFE_MARGIN_BOTTOM) {
    dy = Math.max(RENAME_SAFE_MARGIN_TOP - top, (viewport.height - RENAME_SAFE_MARGIN_BOTTOM) - bottom)
  }

  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return null
  return {
    x: Math.round(camera.x + dx),
    y: Math.round(camera.y + dy),
    scale: camera.scale
  }
}

export default function CanvasInlineRename({
  target,
  cameraSource,
  onCommit,
  onCancel,
  restoreFocus
}: CanvasInlineRenameProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const settledRef = useRef(false)
  const [draft, setDraft] = useState(target?.initialName ?? '')
  const prevTargetIdRef = useRef<string | null>(target?.id ?? null)

  // Synchronously reset draft during render when switching target id so the first paint never flashes stale text.
  if ((target?.id ?? null) !== prevTargetIdRef.current) {
    prevTargetIdRef.current = target?.id ?? null
    settledRef.current = false
    setDraft(target?.initialName ?? '')
  }

  useLayoutEffect(() => {
    if (!target) return
    settledRef.current = false
    const input = inputRef.current
    if (input) {
      input.focus({ preventScroll: true })
      input.select()
    }
  }, [target?.id])

  // Zero-React-rerender camera tracking: mutate the wrapper DOM ref directly on every camera frame.
  useLayoutEffect(() => {
    if (!target) return
    const syncPosition = () => {
      const el = wrapRef.current
      if (!el) return
      const cam = cameraSource.getCamera()
      const vp = cameraSource.getViewportSize()
      const vpW = vp.width > 0 ? vp.width : 960
      const vpH = vp.height > 0 ? vp.height : 600
      const screenX = Math.round(cam.x + target.worldRect.x * cam.scale)
      const screenY = Math.round(cam.y + target.worldRect.y * cam.scale)
      const inputWidth = Math.min(Math.max(140, Math.round(target.worldRect.width * cam.scale)), Math.max(140, vpW - 24))
      const inputHeight = Math.max(22, Math.round(22 * cam.scale))
      const clampedX = Math.min(Math.max(8, screenX), Math.max(8, vpW - inputWidth - 8))
      const clampedY = Math.min(Math.max(8, screenY), Math.max(8, vpH - inputHeight - 8))
      el.style.transform = `translate3d(${clampedX}px, ${clampedY}px, 0)`
      el.style.width = `${inputWidth}px`
      el.style.height = `${inputHeight}px`
      el.dataset.scale = cam.scale >= 1.25 ? 'lg' : 'sm'
      el.dataset.errorPlacement = clampedY + inputHeight + 48 > vpH ? 'above' : 'below'
    }
    syncPosition()
    return cameraSource.subscribe(syncPosition)
  }, [target, cameraSource])

  if (!target) return null

  const validationError = validateCanvasInlineRename(draft, target.existingSiblingNames)
  const errorId = `canvas-inline-rename-error-${target.id}`

  return <div
    ref={wrapRef}
    className="canvas-inline-rename-wrap"
    onPointerDown={event => { event.stopPropagation() }}
    onDoubleClick={event => { event.stopPropagation() }}
    onWheel={event => { event.stopPropagation() }}
  >
    <input
      ref={inputRef}
      type="text"
      className={`canvas-inline-rename-input${validationError ? ' is-invalid' : ''}`}
      aria-label={target.ariaLabel}
      aria-invalid={validationError ? true : undefined}
      aria-describedby={validationError ? errorId : undefined}
      value={draft}
      maxLength={260}
      autoFocus
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          if (validationError) return
          settledRef.current = true
          const trimmed = draft.trim()
          if (trimmed !== target.initialName) onCommit(target.id, trimmed)
          else onCancel()
          restoreFocus()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          settledRef.current = true
          onCancel()
          restoreFocus()
        }
      }}
      onBlur={event => {
        if (settledRef.current) return
        if (event.currentTarget.hasAttribute('data-menu-target')) return
        const related = event.relatedTarget
        if (isElement(related) && related.closest('.menu-layer, .menu, .title-bar-menus')) return
        settledRef.current = true
        const trimmed = draft.trim()
        if (!validationError && trimmed !== target.initialName) {
          onCommit(target.id, trimmed)
        } else {
          onCancel()
        }
      }}
    />
    {validationError && <div id={errorId} className="ssis-inline-rename-error" role="alert">
      <Icon name="error" />
      <span>{validationError}</span>
    </div>}
  </div>
}
