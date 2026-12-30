import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react'
import type { SsisRemoteWinFormsMode } from '../../../shared/ssis-studio/portability'
import { pageTitle } from '../../../shared/page-title'
import type {
  SsisRemoteWinFormsClipboardInput,
  SsisRemoteWinFormsClipboardResult,
  SsisRemoteWinFormsEvent,
  SsisRemoteWinFormsInputCommand,
  SsisRemoteWinFormsInputResult,
  SsisRemoteWinFormsResizeInput,
  SsisRemoteWinFormsResizeResult,
  SsisRemoteWinFormsTile
} from '../../../shared/ssis-studio/remote-winforms'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import Segmented from '../kit/Segmented'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface RemoteWinFormsTileBatch {
  readonly revision: number
  readonly fullFrame: boolean
  readonly width: number
  readonly height: number
  readonly tiles: readonly SsisRemoteWinFormsTile[]
}

export interface RemoteWinFormsSessionView {
  readonly sessionId: string
  readonly mode: SsisRemoteWinFormsMode
  readonly availableModes: readonly SsisRemoteWinFormsMode[]
  readonly targetLabel: string
  readonly targetName: string
  readonly status: 'connecting' | 'streaming' | 'remoteapp-waiting' | 'locked' | 'completed' | 'error'
  readonly width: number
  readonly height: number
  readonly dpi: number
  readonly dpiScale: number
  readonly virtualOriginX: number
  readonly virtualOriginY: number
  readonly frameCount: number
  readonly hostDesktopVisibleWarning: string
  readonly rdpHost?: string
  readonly rdpPort?: number
  readonly remoteAppAlias?: string
  readonly rdpExpiresAtUtc?: string
  readonly rdpClientCommand?: string
  readonly statusMessage?: string
  readonly errorMessage?: string
  readonly pendingTiles: readonly SsisRemoteWinFormsTile[]
  readonly tilesRevision: number
  /** FIFO queue of incoming tile batches so multi-batch <= 192 KiB frames are never dropped under React batching. */
  readonly tileQueue?: readonly RemoteWinFormsTileBatch[]
}

export interface RemoteWinFormsModalProps {
  readonly session: RemoteWinFormsSessionView
  readonly onSendInput: (cmd: SsisRemoteWinFormsInputCommand) => Promise<SsisRemoteWinFormsInputResult>
  readonly onClipboard: (input: SsisRemoteWinFormsClipboardInput) => Promise<SsisRemoteWinFormsClipboardResult>
  readonly onResize: (input: SsisRemoteWinFormsResizeInput) => Promise<SsisRemoteWinFormsResizeResult>
  readonly onSwitchMode?: (mode: SsisRemoteWinFormsMode) => void
  readonly onCancel: () => Promise<void>
  readonly onClose: () => void
}

/** Decodes a base64 tile string into a Uint8Array without using `data:` URLs (strict Electron CSP safe). */
export function decodeBase64TileBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const buf = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buf)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function decodeTileBitmap(tile: SsisRemoteWinFormsTile): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== 'function') return null
  const bytes = decodeBase64TileBytes(tile.dataBase64)
  const mime = tile.format === 'jpeg' ? 'image/jpeg' : 'image/png'
  const blob = new Blob([bytes], { type: mime })
  return createImageBitmap(blob)
}

/**
 * Renders one PNG/JPEG tile onto a 2D `<canvas>` strictly via `createImageBitmap(new Blob(...))`,
 * complying with Varia's Electron CSP without `blob:` or `data:` `<img>` URLs.
 */
export async function drawTileToCanvas(
  ctx: CanvasRenderingContext2D,
  tile: SsisRemoteWinFormsTile
): Promise<boolean> {
  const bitmap = await decodeTileBitmap(tile)
  if (!bitmap) return false
  try {
    ctx.drawImage(bitmap, tile.x, tile.y, tile.width, tile.height)
    return true
  } finally {
    bitmap.close()
  }
}

const MAX_QUEUED_TILE_BATCHES = 128

/**
 * Drains a sequence of FIFO tile batches onto a `<canvas>` in exact order without cancelling mid-frame.
 * On `fullFrame` batches using `createImageBitmap`, decodes all tiles BEFORE resizing backing canvas dimensions
 * so the canvas never flashes blank while async decoding is in flight.
 */
export async function drainTileBatchesToCanvas(
  canvas: HTMLCanvasElement,
  batches: readonly RemoteWinFormsTileBatch[],
  isCancelled: () => boolean = () => false,
  drawTile: (ctx: CanvasRenderingContext2D, tile: SsisRemoteWinFormsTile) => Promise<boolean> = drawTileToCanvas
): Promise<number> {
  const ctx = canvas.getContext('2d')
  if (!ctx) return 0
  let drawnCount = 0
  for (const batch of batches) {
    if (isCancelled()) return drawnCount
    if (batch.fullFrame && drawTile === drawTileToCanvas) {
      const decoded: { tile: SsisRemoteWinFormsTile; bitmap: ImageBitmap }[] = []
      try {
        for (const tile of batch.tiles) {
          if (isCancelled()) return drawnCount
          try {
            const bitmap = await decodeTileBitmap(tile)
            if (bitmap) decoded.push({ tile, bitmap })
          } catch {
            // Ignore transient decode failure on partial/cancelled frames.
          }
        }
        if (isCancelled()) return drawnCount
        if (canvas.width !== batch.width || canvas.height !== batch.height) {
          canvas.width = batch.width
          canvas.height = batch.height
        }
        for (const entry of decoded) {
          ctx.drawImage(entry.bitmap, entry.tile.x, entry.tile.y, entry.tile.width, entry.tile.height)
          drawnCount++
        }
      } finally {
        for (const entry of decoded) entry.bitmap.close()
      }
      continue
    }
    if (batch.fullFrame && (canvas.width !== batch.width || canvas.height !== batch.height)) {
      canvas.width = batch.width
      canvas.height = batch.height
    }
    for (const tile of batch.tiles) {
      if (isCancelled()) return drawnCount
      try {
        if (await drawTile(ctx, tile)) drawnCount++
      } catch {
        // Ignore transient decode failure on partial/cancelled frames.
      }
    }
  }
  return drawnCount
}

/**
 * Bootstraps a `RemoteWinFormsSessionView` from an incoming main-process `winforms.sessionReady` or
 * `winforms.remoteAppLaunched` event when no modal was pre-mounted (e.g., `openWinFormsEditor` routing
 * directly through `RemoteWinFormsClient` in `auto` mode).
 */
export function bootstrapRemoteWinFormsSessionFromEvent(
  event: SsisRemoteWinFormsEvent
): RemoteWinFormsSessionView | null {
  if (event.type === 'winforms.sessionReady') {
    const base: RemoteWinFormsSessionView = {
      sessionId: event.sessionId,
      mode: event.mode,
      availableModes: [event.mode],
      targetLabel: event.targetLabel,
      targetName: event.targetName,
      status: 'connecting',
      width: event.width,
      height: event.height,
      dpi: event.dpi,
      dpiScale: event.dpiScale,
      virtualOriginX: event.virtualOriginX,
      virtualOriginY: event.virtualOriginY,
      frameCount: 0,
      hostDesktopVisibleWarning: event.hostDesktopVisibleWarning,
      pendingTiles: [],
      tilesRevision: 0,
      tileQueue: []
    }
    return applyRemoteWinFormsEvent(base, event)
  }
  if (event.type === 'winforms.remoteAppLaunched') {
    const base: RemoteWinFormsSessionView = {
      sessionId: event.sessionId,
      mode: 'rdp-remoteapp',
      availableModes: ['rdp-remoteapp'],
      targetLabel: `${event.rdpHost}:${event.rdpPort}`,
      targetName: event.remoteAppAlias,
      status: 'connecting',
      width: 960,
      height: 640,
      dpi: 96,
      dpiScale: 1,
      virtualOriginX: 0,
      virtualOriginY: 0,
      frameCount: 0,
      hostDesktopVisibleWarning: '',
      pendingTiles: [],
      tilesRevision: 0,
      tileQueue: []
    }
    return applyRemoteWinFormsEvent(base, event)
  }
  return null
}

/** Reduces an incoming `SsisRemoteWinFormsEvent` into the active `RemoteWinFormsSessionView`. */
export function applyRemoteWinFormsEvent(
  current: RemoteWinFormsSessionView,
  event: SsisRemoteWinFormsEvent
): RemoteWinFormsSessionView {
  if (event.sessionId !== current.sessionId) return current
  switch (event.type) {
    case 'winforms.sessionReady':
      return {
        ...current,
        mode: event.mode,
        targetLabel: event.targetLabel || current.targetLabel,
        targetName: event.targetName || current.targetName,
        status: 'streaming',
        width: event.width,
        height: event.height,
        dpi: event.dpi,
        dpiScale: event.dpiScale,
        virtualOriginX: event.virtualOriginX,
        virtualOriginY: event.virtualOriginY,
        hostDesktopVisibleWarning: event.hostDesktopVisibleWarning,
        statusMessage: `Streaming the Windows SSIS editor (${event.width}×${event.height} @ ${Math.round(event.dpiScale * 100)}% DPI)`
      }
    case 'winforms.frame': {
      const nextRevision = current.tilesRevision + 1
      const nextBatch: RemoteWinFormsTileBatch = {
        revision: nextRevision,
        fullFrame: event.fullFrame,
        width: event.width,
        height: event.height,
        tiles: event.tiles
      }
      // H3: Preserve every multi-batch <= 192 KiB chunk in FIFO order (a new fullFrame resets stale earlier diffs).
      const prevQueue = event.fullFrame ? [] : (current.tileQueue ?? [])
      const combined = [...prevQueue, nextBatch]
      const boundedQueue = combined.length > MAX_QUEUED_TILE_BATCHES
        ? combined.slice(combined.length - MAX_QUEUED_TILE_BATCHES)
        : combined
      return {
        ...current,
        status: 'streaming',
        width: event.width,
        height: event.height,
        dpi: event.dpi,
        dpiScale: event.dpiScale,
        virtualOriginX: event.virtualOriginX,
        virtualOriginY: event.virtualOriginY,
        frameCount: current.frameCount + 1,
        pendingTiles: event.tiles,
        tilesRevision: nextRevision,
        tileQueue: boundedQueue
      }
    }
    case 'winforms.desktopLocked':
      return {
        ...current,
        status: 'locked',
        errorMessage: event.reason
      }
    case 'winforms.remoteAppLaunched':
      return {
        ...current,
        mode: 'rdp-remoteapp',
        status: 'remoteapp-waiting',
        rdpHost: event.rdpHost,
        rdpPort: event.rdpPort,
        remoteAppAlias: event.remoteAppAlias,
        rdpExpiresAtUtc: event.expiresAtUtc,
        rdpClientCommand: event.clientCommand,
        statusMessage: `Launched RDS RemoteApp (${event.remoteAppAlias}) on ${event.rdpHost}:${event.rdpPort}.`
      }
    case 'winforms.sessionClosed':
      return {
        ...current,
        status: event.error ? 'error' : 'completed',
        statusMessage: event.changed
          ? 'Changes saved from the Windows SSIS editor.'
          : event.message ?? (event.cancelled ? 'The Windows SSIS editor was canceled.' : 'The Windows SSIS editor session finished.'),
        ...(event.error ? { errorMessage: event.error } : {})
      }
  }
}

function mouseButtonName(button: number): 'left' | 'right' | 'middle' {
  if (button === 2) return 'right'
  if (button === 1) return 'middle'
  return 'left'
}

function isPrintableTextKey(event: KeyboardEvent<HTMLCanvasElement>, platform: string): boolean {
  if (event.key.length !== 1 || event.metaKey) return false
  const isAltGraph = Boolean(event.getModifierState?.('AltGraph')) || (event.ctrlKey && event.altKey)
  if (isAltGraph) return true
  if (platform === 'darwin' && event.altKey && !event.ctrlKey) return true
  return !event.ctrlKey && !event.altKey
}

/**
 * Tier 2 remote Windows SSIS editor Modal (`RemoteWinFormsModal`):
 * - Tier 2A (`embedded-stream`): CSP-compliant `createImageBitmap(new Blob(...))` `<canvas>` player,
 *   explicit interactive-host desktop visibility warning banner, explicit copy/paste clipboard bar,
 *   pointer/wheel/keyboard forwarding, and debounced ResizeObserver viewport sync.
 * - Tier 2B (`rdp-remoteapp`): Verified Windows Server RDS RemoteApp handoff status view showing
 *   hardened `.rdp` redirection lock-down and mTLS `.dtsx` XML await state.
 */
export default function RemoteWinFormsModal({
  session,
  onSendInput,
  onClipboard,
  onResize,
  onSwitchMode,
  onCancel,
  onClose
}: RemoteWinFormsModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const modeId = useId()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const doneBtnRef = useRef<HTMLButtonElement | null>(null)
  const lastMoveSentRef = useRef(0)
  const lastEnqueuedRevisionRef = useRef(0)
  const paintChainRef = useRef<Promise<void>>(Promise.resolve())
  const activePaintEpochRef = useRef(0)
  const cancelledByUserRef = useRef(false)
  const activeMouseButtonsRef = useRef<Set<'left' | 'right' | 'middle'>>(new Set())
  const sessionSizeRef = useRef({ width: session.width, height: session.height })
  sessionSizeRef.current = { width: session.width, height: session.height }
  const onResizeRef = useRef(onResize)
  onResizeRef.current = onResize
  const onSendInputRef = useRef(onSendInput)
  onSendInputRef.current = onSendInput
  const lastRequestedSizeRef = useRef<{ width: number; height: number } | null>(null)

  const [clipboardDraft, setClipboardDraft] = useState('')
  const [clipboardStatus, setClipboardStatus] = useState('')
  const [clipboardBusy, setClipboardBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  const isActive = session.status === 'connecting' || session.status === 'streaming' || session.status === 'remoteapp-waiting'
  const unmountCancelRef = useRef({ isActive, onCancel })
  unmountCancelRef.current = { isActive, onCancel }

  // M7: Cancel any active remote session if the modal unmounts unexpectedly (guarded against double cancel).
  useEffect(() => {
    return () => {
      activePaintEpochRef.current += 1
      activeMouseButtonsRef.current.clear()
      if (unmountCancelRef.current.isActive && !cancelledByUserRef.current) {
        cancelledByUserRef.current = true
        void unmountCancelRef.current.onCancel().catch(() => {})
      }
    }
  }, [])

  // Reset paint epoch and clear potentially sensitive clipboard draft whenever sessionId changes or session ends.
  useEffect(() => {
    activePaintEpochRef.current += 1
    lastEnqueuedRevisionRef.current = 0
    paintChainRef.current = Promise.resolve()
    cancelledByUserRef.current = false
    lastRequestedSizeRef.current = null
    activeMouseButtonsRef.current.clear()
    setClipboardDraft('')
    setClipboardStatus('')
  }, [session.sessionId])

  useEffect(() => {
    if (!isActive) {
      setClipboardDraft('')
    }
  }, [isActive])

  // L3: Auto-focus canvas (when streaming) or primary action button on mount so Escape/shortcuts work immediately.
  useEffect(() => {
    if (session.mode === 'embedded-stream' && session.status === 'streaming') {
      canvasRef.current?.focus()
    } else if (isActive) {
      cancelBtnRef.current?.focus()
    } else {
      doneBtnRef.current?.focus()
    }
  }, [session.sessionId, session.mode, session.status, isActive])

  // H3: Paint incoming PNG/JPEG tile batches via a serialized FIFO promise chain that only cancels on unmount
  // or sessionId change — NEVER dropping multi-batch <= 192 KiB frames under React 18 batching!
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || session.mode !== 'embedded-stream') return

    const queue = session.tileQueue && session.tileQueue.length > 0
      ? session.tileQueue.filter(batch => batch.revision > lastEnqueuedRevisionRef.current)
      : (session.pendingTiles.length > 0 && session.tilesRevision > lastEnqueuedRevisionRef.current
        ? [{
          revision: session.tilesRevision,
          fullFrame: false,
          width: session.width,
          height: session.height,
          tiles: session.pendingTiles
        }]
        : [])

    if (queue.length === 0) return
    lastEnqueuedRevisionRef.current = queue[queue.length - 1]!.revision
    const epoch = activePaintEpochRef.current

    paintChainRef.current = paintChainRef.current.then(async () => {
      if (activePaintEpochRef.current !== epoch) return
      const liveCanvas = canvasRef.current
      if (!liveCanvas) return
      await drainTileBatchesToCanvas(liveCanvas, queue, () => activePaintEpochRef.current !== epoch)
    })
  }, [session.mode, session.sessionId, session.tilesRevision, session.tileQueue, session.pendingTiles, session.width, session.height])

  // Debounced ResizeObserver sync for Tier 2A viewport resizing (stabilized via refs to avoid resize loops).
  useEffect(() => {
    if (session.mode !== 'embedded-stream' || session.status !== 'streaming') return
    const container = viewportRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (!rect) return
      const nextW = Math.max(320, Math.min(3840, Math.round(rect.width)))
      const nextH = Math.max(240, Math.min(2160, Math.round(rect.height)))
      const cur = sessionSizeRef.current
      if (Math.abs(nextW - cur.width) < 16 && Math.abs(nextH - cur.height) < 16) return
      const prevReq = lastRequestedSizeRef.current
      if (prevReq && prevReq.width === nextW && prevReq.height === nextH) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        lastRequestedSizeRef.current = { width: nextW, height: nextH }
        void onResizeRef.current({ sessionId: session.sessionId, width: nextW, height: nextH }).catch(() => {})
      }, 180)
    })
    observer.observe(container)
    return () => {
      if (timer) clearTimeout(timer)
      observer.disconnect()
    }
  }, [session.mode, session.status, session.sessionId])

  const close = useCallback(() => {
    setClipboardDraft('')
    setClipboardStatus('')
    onClose()
    returnFocusTo(returnFocus)
  }, [onClose, returnFocus])

  const handleCancelAndClose = useCallback(async () => {
    if (cancelling || cancelledByUserRef.current) return
    cancelledByUserRef.current = true
    setCancelling(true)
    try {
      if (session.status === 'connecting' || session.status === 'streaming' || session.status === 'remoteapp-waiting') {
        await onCancel().catch(() => {})
      }
    } finally {
      setCancelling(false)
      close()
    }
  }, [cancelling, session.status, onCancel, close])

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (closesDialogWindow(event, platform)) {
      event.preventDefault()
      event.stopPropagation()
      void handleCancelAndClose()
    }
  }

  const canvasCoordsFromClient = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const { width, height } = sessionSizeRef.current
    const rect = canvas.getBoundingClientRect()
    const scaleX = rect.width > 0 ? width / rect.width : 1
    const scaleY = rect.height > 0 ? height / rect.height : 1
    return {
      x: Math.max(0, Math.min(width, (clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(height, (clientY - rect.top) * scaleY))
    }
  }, [])

  const canvasCoords = (event: MouseEvent<HTMLCanvasElement>): { x: number; y: number } =>
    canvasCoordsFromClient(event.clientX, event.clientY)

  // Release any held mouse button if mouseup happens outside the canvas (prevents stuck drag).
  useEffect(() => {
    if (session.mode !== 'embedded-stream' || session.status !== 'streaming') {
      activeMouseButtonsRef.current.clear()
      return
    }
    const win = canvasRef.current?.ownerDocument.defaultView ?? window
    const onWindowMouseUp = (event: globalThis.MouseEvent) => {
      if (event.target === canvasRef.current) return
      const button = mouseButtonName(event.button)
      if (!activeMouseButtonsRef.current.delete(button)) return
      const { x, y } = canvasCoordsFromClient(event.clientX, event.clientY)
      void onSendInputRef.current({
        sessionId: session.sessionId,
        kind: 'mouseUp',
        x,
        y,
        button,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey
      }).catch(() => {})
    }
    win.addEventListener('mouseup', onWindowMouseUp, true)
    return () => {
      win.removeEventListener('mouseup', onWindowMouseUp, true)
    }
  }, [session.mode, session.status, session.sessionId, canvasCoordsFromClient])

  const handleCanvasMouseMove = (event: MouseEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    const now = Date.now()
    if (now - lastMoveSentRef.current < 32) return
    lastMoveSentRef.current = now
    const { x, y } = canvasCoords(event)
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'mouseMove',
      x,
      y,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCanvasMouseDown = (event: MouseEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    canvasRef.current?.focus()
    const button = mouseButtonName(event.button)
    activeMouseButtonsRef.current.add(button)
    const { x, y } = canvasCoords(event)
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'mouseDown',
      x,
      y,
      button,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCanvasMouseUp = (event: MouseEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    const button = mouseButtonName(event.button)
    activeMouseButtonsRef.current.delete(button)
    const { x, y } = canvasCoords(event)
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'mouseUp',
      x,
      y,
      button,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCanvasWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    if (event.deltaY === 0) return
    event.preventDefault()
    const { x, y } = canvasCoords(event)
    const deltaY = event.deltaY < 0 ? 120 : -120
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'mouseWheel',
      x,
      y,
      deltaY,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCanvasKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    event.preventDefault()
    event.stopPropagation()
    if (isPrintableTextKey(event, platform)) {
      void onSendInput({
        sessionId: session.sessionId,
        kind: 'textInput',
        text: event.key,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey
      }).catch(() => {})
      return
    }
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'keyDown',
      keyCode: event.keyCode || event.which || (event.key === 'Tab' ? 9 : 0),
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCanvasKeyUp = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (session.status !== 'streaming') return
    event.preventDefault()
    event.stopPropagation()
    // M3: Printable keys were dispatched via `textInput` (WM_CHAR) on keyDown; suppress unmatched keyUp.
    if (isPrintableTextKey(event, platform)) return
    void onSendInput({
      sessionId: session.sessionId,
      kind: 'keyUp',
      keyCode: event.keyCode || event.which || (event.key === 'Tab' ? 9 : 0),
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey
    }).catch(() => {})
  }

  const handleCopyFromRemote = async () => {
    setClipboardBusy(true)
    setClipboardStatus('')
    try {
      const res = await onClipboard({ sessionId: session.sessionId, action: 'get' })
      if (res.ok) {
        const text = res.text ?? ''
        setClipboardDraft(text)
        try { await navigator.clipboard?.writeText(text) } catch { /* sandbox fallback keeps text in explicit input */ }
        setClipboardStatus(res.truncated ? 'Copied from remote host (truncated to 256 KiB).' : 'Copied text from remote host clipboard.')
      } else {
        setClipboardStatus('Remote clipboard is currently unavailable.')
      }
    } catch (err) {
      setClipboardStatus(err instanceof Error ? err.message : 'Failed to read remote clipboard.')
    } finally {
      setClipboardBusy(false)
    }
  }

  const handlePasteToRemote = async () => {
    setClipboardBusy(true)
    setClipboardStatus('')
    try {
      const res = await onClipboard({ sessionId: session.sessionId, action: 'set', text: clipboardDraft })
      setClipboardStatus(res.ok ? 'Sent text to remote host clipboard (press Ctrl+V inside the dialog).' : 'Could not update remote host clipboard.')
    } catch (err) {
      setClipboardStatus(err instanceof Error ? err.message : 'Failed to send clipboard text.')
    } finally {
      setClipboardBusy(false)
    }
  }

  const statusPillClass = session.status === 'streaming' || session.status === 'completed'
    ? 'is-ok'
    : session.status === 'locked' || session.status === 'error'
      ? 'is-err'
      : 'is-warn'
  const statusPillLabel = session.status === 'streaming'
    ? 'Live stream'
    : session.status === 'remoteapp-waiting'
      ? 'RemoteApp active'
      : session.status === 'connecting'
        ? 'Connecting…'
        : session.status === 'locked'
          ? 'Host desktop locked'
          : session.status === 'completed'
            ? 'Completed'
            : 'Error'

  const title = pageTitle('Remote Windows SSIS Editor', session.targetName)
  return <DialogWindow
    kind="ssisRemoteWinForms"
    title={title}
    onClose={() => { void handleCancelAndClose() }}
  >
    <div
      className="connection-modal ssis-modal ssis-rwf-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-rwf-title"
      data-testid="ssis-remote-winforms-modal"
      onKeyDown={onDialogKeyDown}
    >
      <DialogHeading
        id="ssis-rwf-title"
        title={title}
        icon="window"
        closeLabel="Close Remote Windows SSIS Editor"
        disabled={cancelling}
        onClose={() => { void handleCancelAndClose() }}
      />

      <div className="ssis-rwf-topbar">
        <div className="ssis-rwf-meta">
          <span className={`ssis-rhost-pill ${statusPillClass}`} data-testid="ssis-rwf-status-pill">{statusPillLabel}</span>
          <span className="options-badge">{session.targetLabel}</span>
          <span className="options-badge">
            {session.mode === 'embedded-stream' ? 'Tier 2A · PNG tiles ≤ 192 KiB' : 'Tier 2B · verified RDS RemoteApp'}
          </span>
          {session.mode === 'embedded-stream' && <span className="options-badge">
            {session.width}×{session.height} · {Math.round(session.dpiScale * 100)}% DPI
          </span>}
          {session.mode === 'embedded-stream' && session.frameCount > 0 && <span className="options-badge" data-testid="ssis-rwf-frame-count">
            {session.frameCount} {session.frameCount === 1 ? 'frame' : 'frames'}
          </span>}
        </div>
        {session.availableModes.length > 1 && onSwitchMode && <Segmented id={modeId} label="Remote Windows SSIS Editor Transport Mode" manual value={session.mode} busy={cancelling} onChange={next => onSwitchMode(next as typeof session.mode)}
          segments={session.availableModes.map(mode => ({ value: mode, label: mode === 'embedded-stream' ? 'Embedded Stream' : 'RDS RemoteApp' }))} />}
      </div>

      {session.mode === 'embedded-stream' && <div className="ssis-rwf-warning" role="alert" data-testid="ssis-rwf-desktop-warning">
        <Icon name="warning" />
        <span>{session.hostDesktopVisibleWarning}</span>
      </div>}

      {session.errorMessage && <div className="ssis-rwf-error" role="alert" data-testid="ssis-rwf-error">
        <Icon name="error" />
        <span>{session.errorMessage}</span>
      </div>}

      {session.mode === 'embedded-stream' ? <>
        <div className="ssis-rwf-clipboard-bar" data-testid="ssis-rwf-clipboard-bar">
          <div className="ssis-rwf-clipboard-label">
            <Icon name="shield" />
            <span>Explicit clipboard bridge</span>
          </div>
          <input
            type="text"
            className="ui-field ssis-rwf-clipboard-input"
            aria-label="Explicit Remote Clipboard Buffer"
            placeholder="Paste text here to send to remote host, or click Copy from Host…"
            value={clipboardDraft}
            disabled={clipboardBusy || session.status !== 'streaming'}
            onChange={e => setClipboardDraft(e.target.value)}
          />
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={clipboardBusy || session.status !== 'streaming'}
            data-testid="ssis-rwf-clipboard-get"
            onClick={() => void handleCopyFromRemote()}
          >
            <Icon name="copy" />
            <span>Copy from Host</span>
          </button>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={clipboardBusy || session.status !== 'streaming' || clipboardDraft.length === 0}
            data-testid="ssis-rwf-clipboard-set"
            onClick={() => void handlePasteToRemote()}
          >
            <Icon name="insert" />
            <span>Send to Host</span>
          </button>
        </div>
        {clipboardStatus && <div className="ssis-rwf-clipboard-status" role="status">{clipboardStatus}</div>}

        <div ref={viewportRef} className="ssis-rwf-stage" data-testid="ssis-rwf-canvas-stage">
          <canvas
            ref={canvasRef}
            className="ssis-rwf-canvas"
            tabIndex={0}
            aria-label={`Remote Windows SSIS editor for ${session.targetName}`}
            data-testid="ssis-rwf-canvas"
            data-takes-keys={session.status === 'streaming' ? '' : undefined}
            onMouseMove={handleCanvasMouseMove}
            onMouseDown={handleCanvasMouseDown}
            onMouseUp={handleCanvasMouseUp}
            onWheel={handleCanvasWheel}
            onKeyDown={handleCanvasKeyDown}
            onKeyUp={handleCanvasKeyUp}
            onContextMenu={e => e.preventDefault()}
          />
          {session.status === 'connecting' && <div className="ssis-rwf-overlay">
            <Icon name="loading" spin />
            <span>Opening the Windows SSIS editor on {session.targetLabel}…</span>
          </div>}
        </div>
      </> : <div className="connection-scroll ssis-modal-body ssis-rwf-remoteapp-body" data-testid="ssis-rwf-remoteapp-panel">
        <div className="ssis-rwf-remoteapp-card">
          <div className="ssis-rwf-remoteapp-head">
            <Icon name="remote" />
            <div>
              <h3>Verified Windows Server RDS RemoteApp handoff</h3>
              <p>
                An atomically single-use RemoteApp session was allocated over pinned TLS 1.3 mTLS and bound to your
                mapped Windows user SID over an ACL&apos;d local Named Pipe.
              </p>
            </div>
          </div>

          <div className="ssis-rwf-remoteapp-grid">
            <div className="ssis-rwf-kv">
              <span>RDS Host</span>
              <code>{session.rdpHost ? `${session.rdpHost}:${session.rdpPort ?? 3389}` : session.targetLabel}</code>
            </div>
            <div className="ssis-rwf-kv">
              <span>RemoteApp Alias</span>
              <code>{session.remoteAppAlias ?? 'VariaSsisHost'}</code>
            </div>
            <div className="ssis-rwf-kv">
              <span>RDP Client Launcher</span>
              <code>{session.rdpClientCommand ?? (platform === 'darwin' ? 'Windows App' : platform === 'linux' ? 'xfreerdp3' : 'mstsc.exe')}</code>
            </div>
            <div className="ssis-rwf-kv">
              <span>Session Expiry</span>
              <code>{session.rdpExpiresAtUtc ? new Date(session.rdpExpiresAtUtc).toLocaleTimeString() : '60 s single-use'}</code>
            </div>
          </div>

          <div className="ssis-rhost-banner is-info" role="note">
            <Icon name="shield" />
            <span>
              Hardened temporary <code>.rdp</code> posture: Drives, Printers, Clipboard, COM ports, and Smart Cards
              redirection are forced OFF (<code>0600</code> inside a <code>0700</code> temp folder, unlinked automatically
              on exit or within 30 s). Click <strong>OK</strong> or <strong>Cancel</strong> inside the RemoteApp
              dialog to return updated package XML over mTLS HTTP/2.
            </span>
          </div>

          {session.statusMessage && <div className="ssis-rhost-banner is-ok" role="status">
            <Icon name={isActive ? 'loading' : 'pass'} spin={isActive} />
            <span>{session.statusMessage}</span>
          </div>}
        </div>
      </div>}

      <DialogFooter
        wrap
        status={<span className="ssis-rwf-footer-note">
          {session.mode === 'embedded-stream'
            ? 'Click OK or Cancel inside the streamed Windows SSIS editor to save or discard changes.'
            : 'Mutated .dtsx XML streams back over mTLS HTTP/2 with sensitive buffers zeroed.'}
        </span>}
        trailing={<>
          {isActive && <button
            ref={cancelBtnRef}
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={cancelling}
            data-testid="ssis-rwf-cancel-btn"
            onClick={() => void handleCancelAndClose()}
          >
            <span>{cancelling ? 'Canceling…' : 'Cancel Session'}</span>
          </button>}
          {!isActive && <button
            ref={doneBtnRef}
            type="button"
            className="ui-button primary"
            data-testid="ssis-rwf-close-btn"
            onClick={close}
          >
            <span>Done</span>
          </button>}
        </>}
      />
    </div>
  </DialogWindow>
}
