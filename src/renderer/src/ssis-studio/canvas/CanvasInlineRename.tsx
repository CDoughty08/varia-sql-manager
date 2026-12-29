import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { isElement } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import type { Camera, Rect } from '../../plans/geometry'
import { isValidSsisObjectName } from './ControlFlowGraph'
import type { MinimapCameraSource } from './Minimap'

export interface CanvasInlineRenameTarget {
  readonly id: string
  /** The id it had when the rename began, if a save gave it another since: what is typed stays. */
  readonly startedAs?: string | undefined
  readonly initialName: string
  readonly ariaLabel: string
  readonly worldRect: Rect
  readonly existingSiblingNames: ReadonlySet<string>
}

export interface CanvasInlineRenameProps {
  readonly target: CanvasInlineRenameTarget | null
  readonly cameraSource: MinimapCameraSource
  /** False when the name cannot be changed now: the field then stays with what was typed. */
  readonly onCommit: (nodeId: string, nextName: string) => boolean | void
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
  const workbench = useOptionalWorkbench()
  const errorId = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const settledRef = useRef(false)
  const deferredByMenuRef = useRef(false)

  const targetId = target ? target.startedAs ?? target.id : null
  const [prevTargetId, setPrevTargetId] = useState<string | null>(targetId)
  const [draft, setDraft] = useState(target?.initialName ?? '')

  // Reset draft synchronously via React's derived-state pattern when switching target id.
  if (targetId !== prevTargetId) {
    setPrevTargetId(targetId)
    setDraft(target?.initialName ?? '')
  }

  const validationError = target ? validateCanvasInlineRename(draft, target.existingSiblingNames) : null

  const latestRef = useRef({ target, draft, validationError, onCommit, onCancel })
  latestRef.current = { target, draft, validationError, onCommit, onCancel }

  useLayoutEffect(() => {
    settledRef.current = false
    deferredByMenuRef.current = false
    if (!target) return
    const input = inputRef.current
    if (input) {
      input.focus({ preventScroll: true })
      input.select()
    }
  }, [targetId])

  // Settle an unfocused input that previously bailed out of blur for a context menu or menubar click.
  useEffect(() => {
    if (!target) return
    const settleWithoutFocusSteal = () => {
      if (settledRef.current) return
      const cur = latestRef.current
      if (!cur.target) return
      settledRef.current = true
      deferredByMenuRef.current = false
      const trimmed = cur.draft.trim()
      if (!cur.validationError && trimmed !== cur.target.initialName) {
        if (cur.onCommit(cur.target.id, trimmed) === false) settledRef.current = false
      } else {
        cur.onCancel()
      }
    }

    const doc = inputRef.current?.ownerDocument ?? document
    const onFocusIn = (event: FocusEvent) => {
      if (!deferredByMenuRef.current || settledRef.current) return
      const input = inputRef.current
      if (!input) return
      if (event.target === input) {
        deferredByMenuRef.current = false
        return
      }
      if (isElement(event.target) && event.target.closest('.menu-layer, .menu, .title-bar-menus')) return
      settleWithoutFocusSteal()
    }
    doc.addEventListener('focusin', onFocusIn, true)

    const menuController = workbench?.menus?.controller
    const unsubMenus = menuController?.subscribe(() => {
      if (!deferredByMenuRef.current || settledRef.current) return
      const view = menuController.view
      if (view.levels.length > 0 || view.menubar.open !== null) return
      // Wait one microtask so MenuService's synchronous activate/escape focus restoration lands first.
      queueMicrotask(() => {
        if (!deferredByMenuRef.current || settledRef.current) return
        const input = inputRef.current
        if (!input || input.hasAttribute('data-menu-target')) return
        if (input.ownerDocument.activeElement === input) {
          deferredByMenuRef.current = false
          return
        }
        settleWithoutFocusSteal()
      })
    })

    return () => {
      doc.removeEventListener('focusin', onFocusIn, true)
      unsubMenus?.()
    }
  }, [targetId, workbench])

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
      el.dataset.errorAlign = clampedX + 300 > vpW - 8 ? 'right' : 'left'
    }
    syncPosition()
    return cameraSource.subscribe(syncPosition)
  }, [target, cameraSource])

  if (!target) return null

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
      onFocus={() => { deferredByMenuRef.current = false }}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          if (validationError) return
          settledRef.current = true
          deferredByMenuRef.current = false
          const trimmed = draft.trim()
          if (trimmed === target.initialName) onCancel()
          else if (onCommit(target.id, trimmed) === false) {
            settledRef.current = false
            return
          }
          restoreFocus()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          settledRef.current = true
          deferredByMenuRef.current = false
          onCancel()
          restoreFocus()
        }
      }}
      onBlur={event => {
        if (settledRef.current) return
        if (event.currentTarget.hasAttribute('data-menu-target')) {
          deferredByMenuRef.current = true
          return
        }
        const related = event.relatedTarget
        if (isElement(related) && related.closest('.menu-layer, .menu, .title-bar-menus')) {
          deferredByMenuRef.current = true
          return
        }
        settledRef.current = true
        deferredByMenuRef.current = false
        const trimmed = draft.trim()
        if (!validationError && trimmed !== target.initialName) {
          if (onCommit(target.id, trimmed) === false) settledRef.current = false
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
