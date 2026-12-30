import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { isNode, ssisDocumentOf } from '../core/focus'
import { modalOpen } from '../core/modal'
import { coveredLayer, observeResize, watchModals, windows } from '../core/windows'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import {
  getStatePopoverStackOffset,
  registerStatePopover,
  updateStatePopoverHeight,
  type StatePopoverEdge,
  type StatePopoverPlacement
} from './state-popover-coordinator'
import { handOnFrom } from './focus-lost'
import { popoverMoved, useToastClearance } from './toast-clearance'

export type StateChipTone = 'info' | 'success' | 'warning' | 'error'

export interface StateChipPopoverProps {
  readonly open: boolean
  /** `pressed` when a press outside closed it: what is pressed may take the focus right after. */
  readonly onOpenChange: (open: boolean, pressed?: boolean) => void
  /** Only warning and error draw an alert frame. Info and success can still tint icons and the trigger. */
  readonly tone: StateChipTone
  /** Anchors the floating popover above (status bar) or below (toolbar/RunBar) the chip trigger. */
  readonly placement?: StatePopoverPlacement
  /** Horizontal alignment relative to the chip trigger. */
  readonly align?: StatePopoverEdge
  /** When false (pinned states), stays open on outside pointer presses and unfocused Escape. */
  readonly dismissOnOutsideClick?: boolean
  /** When false (pinned states), stays open while a modal dialog opens. */
  readonly dismissOnModal?: boolean
  /** When false, hides a pinned popover (preserving open state) or closes a transient one while its surface is hidden. */
  readonly visible?: boolean
  /** Pass `null` to render inline (tests); omit to stay in the trigger’s modal or its document body. */
  readonly portalTarget?: HTMLElement | null
  /**
   * The control the popover belongs to when that is not a chip of its own (a header's Stop Operation, whose question this
   * is): no trigger is drawn, Tab stays among the popover's own controls, the popover keeps to the control's document, not
   * the one beside it, and it closes when the control goes out of sight. One opened while the other workspace covers the
   * control (Restore's question, asked after a read) waits until that workspace is left. Called as the popover opens.
   */
  readonly anchor?: () => HTMLElement | null
  /** Draws the trigger as a button instead of a chip, with its neighbouring buttons' metrics; 'verb' is a header's borderless one. */
  readonly triggerButton?: { readonly size?: 'dense'; readonly variant?: 'secondary' } | 'verb'
  readonly triggerClassName?: string
  readonly triggerTitle?: string
  readonly triggerAriaLabel?: string
  readonly triggerDisabled?: boolean
  readonly triggerDataAttributes?: Readonly<Record<string, string | undefined>>
  readonly triggerOnPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void
  /** What the chip shows; needed unless `anchor` names another control. */
  readonly triggerContent?: ReactNode
  /** Fit a toolbar popover beside its trigger, flipping above when needed. Include the scroll area's hidden content when measuring. */
  readonly fitBelow?: { readonly scrollArea: RefObject<HTMLElement | null>; readonly onOverflow: (overflow: boolean) => void }
  /** In a button dialog, ArrowDown opens it, keyboard focus starts on its first available button and cycles inside, and window blur dismisses it. */
  readonly buttonDialog?: boolean
  readonly popoverOnPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly popoverClassName?: string
  readonly popoverRole?: 'dialog' | 'alertdialog' | 'alert' | 'status' | 'region'
  readonly popoverAriaLabel?: string
  readonly popoverAriaDescribedBy?: string
  readonly popoverAriaLive?: 'polite' | 'assertive' | 'off'
  readonly popoverDataAttributes?: Readonly<Record<string, string | undefined>>
  /** When true, moves focus into the popover (first focusable descendant or popover container) when opened. */
  readonly autoFocusPopover?: boolean
  /** When true, moves focus into the popover only when opened via keyboard activation (Enter/Space), not pointer or programmatic open. */
  readonly autoFocusOnKeyboard?: boolean
  /** When true, Tab past either end closes the popover and returns focus to the trigger, as Escape does. */
  readonly tabCloses?: boolean
  /** For a chip that goes away by itself: places the focus that it or its open popover had, which would otherwise be left on the page. */
  readonly onFocusLost?: () => void
  /** Form actions can dismiss and return focus to the trigger just like Escape. */
  readonly children: ReactNode | ((dismiss: () => void) => ReactNode)
}

const VIEWPORT_MARGIN = 8
const TRIGGER_GAP = 6
const focusableIn = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]):not([data-popover-edge])'
/** Tab walks through the parts of these (day, year, hour) before it leaves them. */
const partedInput = 'input:is([type="date"], [type="time"], [type="datetime-local"], [type="month"], [type="week"])'

function isTriggerHidden(trigger: HTMLElement): boolean {
  if (!trigger.isConnected) return true
  if (coveredLayer(trigger.closest('.workspace-layer'))) return true
  return trigger.getClientRects().length === 0
}

/** The document a control is in; a preview's frame is within its document's. */
function documentOf(control: Element): Element | null {
  const own = control.closest('[data-document-frame]')
  return own?.parentElement?.closest('[data-document-frame]') ?? own
}

/**
 * Reusable Tier 2 zero-shift feedback primitive: renders an interactive status/toolbar chip directly in a Fragment
 * (zero wrapper node, preserving `>` and `+` status-bar selectors) paired with a viewport-clamped floating popover
 * portaled into the trigger's own `ownerDocument`.
 */
export default function StateChipPopover({
  open,
  onOpenChange,
  tone,
  placement = 'above',
  align = 'start',
  dismissOnOutsideClick = true,
  dismissOnModal = true,
  visible = true,
  portalTarget,
  anchor,
  triggerButton,
  triggerClassName,
  triggerTitle,
  triggerAriaLabel,
  triggerDisabled,
  triggerDataAttributes,
  triggerOnPointerDown,
  triggerContent,
  fitBelow,
  buttonDialog = false,
  popoverOnPointerDown,
  popoverClassName,
  popoverRole = 'dialog',
  popoverAriaLabel,
  popoverAriaDescribedBy,
  popoverAriaLive,
  popoverDataAttributes,
  autoFocusPopover = false,
  autoFocusOnKeyboard = false,
  tabCloses = false,
  onFocusLost,
  children
}: StateChipPopoverProps) {
  const workbench = useOptionalWorkbench()
  const menus = workbench?.menus
  const quickInput = workbench?.quickInput
  const popoverId = useId()
  const triggerStyle = triggerButton === 'verb' ? undefined : triggerButton
  const triggerRef = useRef<HTMLElement | null>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [triggerNode, setTriggerNodeState] = useState<HTMLElement | null>(null)
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const [triggerHidden, setTriggerHidden] = useState(false)
  const setTriggerNode = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node
    setTriggerNodeState(node)
    // The modal guard redirects focus outside the active dialog. Keep its popovers in the same focus scope.
    setPortalRoot(node?.closest<HTMLElement>('[aria-modal="true"]') ?? node?.ownerDocument.body ?? null)
    setTriggerHidden(node ? isTriggerHidden(node) : false)
  }, [])
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const fitBelowRef = useRef(fitBelow)
  fitBelowRef.current = fitBelow
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor
  const onFocusLostRef = useRef(onFocusLost)
  onFocusLostRef.current = onFocusLost
  // Both are still on the page here, whichever of them has the focus.
  useLayoutEffect(() => () => { if (onFocusLostRef.current) handOnFrom([triggerRef.current, popoverRef.current], onFocusLostRef.current) }, [])
  const anchored = anchor !== undefined
  const [covered, setCovered] = useState(false)
  // Before the effects below, which read the trigger.
  useLayoutEffect(() => {
    if (!anchored || !open) return
    const place = () => {
      const node = anchorRef.current?.() ?? null, layer = node?.closest('.workspace-layer')
      setTriggerNode(node)
      setCovered(coveredLayer(layer))
      return layer
    }
    const layer = place()
    const switched = layer && typeof MutationObserver === 'function' ? new MutationObserver(place) : undefined
    if (layer) switched?.observe(layer, { attributes: true, attributeFilter: ['data-workspace-hidden'] })
    return () => { switched?.disconnect(); setTriggerNode(null); setCovered(false) }
  }, [anchored, open, setTriggerNode])

  const close = useCallback((restoreFocus: boolean, pressed?: boolean) => {
    const popover = popoverRef.current
    const active = popover?.ownerDocument.activeElement
    const wasInside = !!popover && isNode(active) && popover.contains(active)
    onOpenChangeRef.current(false, pressed)
    if (restoreFocus && wasInside) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current
    const popover = popoverRef.current
    if (!trigger || !popover || isTriggerHidden(trigger)) return
    const doc = trigger.ownerDocument
    const view = doc.defaultView ?? window
    const vw = view.innerWidth || 1024
    const vh = view.innerHeight || 700
    const tr = trigger.getBoundingClientRect()
    const frame = anchorRef.current ? documentOf(trigger)?.getBoundingClientRect() : undefined, page = frame?.width ? frame : undefined
    // Before it is measured: a question no wider than its document (`.ssis-stop-popover`).
    if (page) popover.style.setProperty('--document-room', `${Math.floor(page.width - 2 * VIEWPORT_MARGIN)}px`)
    const fit = placement === 'below' && fitBelowRef.current
    if (!fit && popover.style.maxHeight) popover.style.maxHeight = ''
    const pr = popover.getBoundingClientRect()
    const popW = pr.width || popover.offsetWidth || 260
    const popH = pr.height || popover.offsetHeight || 64
    updateStatePopoverHeight(doc, popoverId, popH)
    const stackOffset = getStatePopoverStackOffset(doc, popoverId)

    const besideTrigger = align === 'end' ? tr.right - popW : tr.left
    const rawLeft = page ? Math.max(page.left + VIEWPORT_MARGIN, Math.min(besideTrigger, page.right - popW - VIEWPORT_MARGIN)) : besideTrigger
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN)
    const left = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft))
    popover.style.left = `${left}px`

    if (fit) {
      // A list already cut down to fit must still be measured in full, or it oscillates between sizes.
      const clipped = (element: HTMLElement | null) => element ? element.scrollHeight - element.clientHeight : 0
      const height = (popover.offsetHeight || popH) + clipped(fit.scrollArea.current) + clipped(popover)
      const gap = 4 + stackOffset
      const below = vh - tr.bottom - gap - VIEWPORT_MARGIN, above = tr.top - gap - VIEWPORT_MARGIN
      const up = height > below && above > below, maxHeight = Math.max(0, up ? above : below)
      popover.style.top = `${up ? Math.max(VIEWPORT_MARGIN, tr.top - gap - height) : tr.bottom + gap}px`
      popover.style.bottom = ''
      popover.style.maxHeight = `${maxHeight}px`
      fit.onOverflow(height > maxHeight)
    } else if (placement === 'above') {
      const rawBottom = tr.top > 0 ? (vh - tr.top + TRIGGER_GAP + stackOffset) : (32 + stackOffset)
      const maxBottom = Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN)
      const bottom = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawBottom), maxBottom))
      popover.style.top = ''
      popover.style.bottom = `${bottom}px`
      popoverMoved(doc)
    } else {
      const rawTop = tr.bottom > 0 ? (tr.bottom + TRIGGER_GAP + stackOffset) : (48 + stackOffset)
      const maxTop = Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN)
      const top = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop))
      popover.style.bottom = ''
      popover.style.top = `${top}px`
    }
  }, [align, placement, popoverId])

  const portaled = portalTarget !== null
  const target = portaled ? (portalTarget ?? portalRoot) : null
  const effectiveOpen = open && !triggerDisabled && !covered
  // Layout-free DOM check prevents a hidden/detached already-mounted trigger from transiently mounting a portal before effects run.
  const domHidden = triggerNode !== null && (
    !triggerNode.isConnected
    || coveredLayer(triggerNode.closest('.workspace-layer'))
  )
  const canRenderPopover = effectiveOpen && visible && (!portaled || (!triggerHidden && !domHidden && triggerNode !== null && target !== null))
  useToastClearance(popoverRef, canRenderPopover && placement === 'above', 'window', target)
  const wasPopoverOpenRef = useRef(false)
  const pointerDownRef = useRef(false)
  const keyboardActivatedRef = useRef(false)

  useLayoutEffect(() => {
    if (triggerDisabled && open) onOpenChangeRef.current(false)
  }, [triggerDisabled, open])

  useLayoutEffect(() => {
    if (!visible && effectiveOpen && dismissOnOutsideClick) close(false)
  }, [visible, effectiveOpen, dismissOnOutsideClick, close])

  // Watch the trigger's workspace layer and layout visibility whenever open and visible, even while DOM-hidden:
  // transient popovers close when their surface hides; pinned popovers hide and reappear on return.
  useLayoutEffect(() => {
    if (!effectiveOpen || !visible || !triggerNode || !portaled) return
    let closed = false
    let watchedLayer: Element | null = null
    let layerObserver: MutationObserver | undefined
    let observedAncestors: Element[] = []
    let resizeObs: { dispose(): void } | undefined

    const view = triggerNode.ownerDocument.defaultView ?? window

    const syncVisibility = (reposition = false) => {
      if (closed) return
      const nextRoot = triggerNode.closest<HTMLElement>('[aria-modal="true"]') ?? triggerNode.ownerDocument.body ?? null
      setPortalRoot(prev => (prev === nextRoot ? prev : nextRoot))

      const nextLayer = triggerNode.closest('.workspace-layer')
      if (nextLayer !== watchedLayer) {
        layerObserver?.disconnect()
        layerObserver = undefined
        watchedLayer = nextLayer
        if (watchedLayer && typeof MutationObserver === 'function') {
          layerObserver = new MutationObserver(() => syncVisibility(true))
          layerObserver.observe(watchedLayer, { attributes: true, attributeFilter: ['data-workspace-hidden'] })
        }
      }

      const nextAncestors: Element[] = []
      for (let at: Element | null = triggerNode; at; at = at.parentElement) nextAncestors.push(at)
      if (nextAncestors.length !== observedAncestors.length || nextAncestors.some((el, idx) => el !== observedAncestors[idx])) {
        resizeObs?.dispose()
        observedAncestors = nextAncestors
        resizeObs = observeResize(observedAncestors, () => syncVisibility(true))
      }

      const hidden = isTriggerHidden(triggerNode)
      if (hidden && dismissOnOutsideClick) {
        closed = true
        close(false)
        return
      }
      setTriggerHidden(prev => (prev === hidden ? prev : hidden))
      if (!hidden && reposition) positionPopover()
    }

    syncVisibility(false)

    const onResize = () => syncVisibility(true)
    view.addEventListener('resize', onResize)
    const adoption = windows.onDidAdopt(() => {
      if (dismissOnOutsideClick) {
        if (!closed) {
          closed = true
          close(false)
        }
      } else {
        syncVisibility(true)
      }
    })

    return () => {
      layerObserver?.disconnect()
      view.removeEventListener('resize', onResize)
      resizeObs?.dispose()
      adoption.dispose()
    }
  }, [effectiveOpen, visible, triggerNode, portaled, portalRoot, dismissOnOutsideClick, close, positionPopover])

  // A list may change without resizing its constrained popover. Fit it before moving keyboard focus.
  useLayoutEffect(() => {
    if (canRenderPopover && fitBelow) positionPopover()
  }, [canRenderPopover, fitBelow, positionPopover])

  useLayoutEffect(() => {
    if (!effectiveOpen) {
      wasPopoverOpenRef.current = false
      keyboardActivatedRef.current = false
      return
    }
    if (!canRenderPopover) return
    if (portaled && triggerRef.current && isTriggerHidden(triggerRef.current)) return
    const shouldFocus = autoFocusPopover || ((autoFocusOnKeyboard || buttonDialog) && keyboardActivatedRef.current)
    keyboardActivatedRef.current = false
    if (shouldFocus && !wasPopoverOpenRef.current) {
      wasPopoverOpenRef.current = true
      const popover = popoverRef.current
      if (popover) {
        const firstFocusable = popover.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
          ?? popover.querySelector<HTMLElement>(buttonDialog ? 'button:not(:disabled):not([tabindex="-1"])' : focusableIn)
        const target = firstFocusable ?? popover
        if (buttonDialog) target.focus()
        else target.focus({ preventScroll: true })
      }
    } else if (!wasPopoverOpenRef.current) {
      wasPopoverOpenRef.current = true
    }
  }, [effectiveOpen, canRenderPopover, portaled, autoFocusPopover, autoFocusOnKeyboard, buttonDialog])

  useLayoutEffect(() => {
    if (!canRenderPopover) return
    const trigger = triggerRef.current
    const popover = popoverRef.current
    if (portaled && trigger && isTriggerHidden(trigger)) return
    const doc = trigger?.ownerDocument ?? popover?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
    if (!doc) return

    const pinned = !dismissOnOutsideClick
    const unregister = registerStatePopover(doc, {
      id: popoverId,
      pinned,
      placement,
      edge: align,
      close: () => onOpenChangeRef.current(false),
      notify: () => positionPopover()
    })

    positionPopover()

    const view = doc.defaultView ?? window
    const onScroll = () => positionPopover()
    view.addEventListener('scroll', onScroll, true)
    // Portaled popovers observe the trigger's ancestor chain in the visibility effect above; here we only watch
    // the popover itself (and the trigger chain when rendered inline without a portal).
    const observed: Element[] = []
    if (!portaled) {
      for (let at: Element | null = trigger; at; at = at.parentElement) observed.push(at)
      view.addEventListener('resize', onScroll)
    }
    if (popover) observed.push(popover)
    const resizeObs = observed.length > 0 ? observeResize(observed, onScroll) : undefined

    const disposers: (() => void)[] = []
    if (dismissOnOutsideClick) {
      if (buttonDialog) {
        const onBlur = () => close(false)
        view.addEventListener('blur', onBlur)
        disposers.push(() => view.removeEventListener('blur', onBlur))
      }
      const onPointerDown = (event: PointerEvent) => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : []
        const eventTarget = isNode(event.target) ? event.target : null
        const inTrigger = !!trigger && (path.includes(trigger) || (!!eventTarget && trigger.contains(eventTarget)))
        const inPopover = !!popover && (path.includes(popover) || (!!eventTarget && popover.contains(eventTarget)))
        if (inTrigger || inPopover) return
        // What is pressed takes the focus next, unless it takes none (a filter's chip, a count): then it is not lost.
        close(true, true)
      }
      doc.addEventListener('pointerdown', onPointerDown, true)
      disposers.push(() => doc.removeEventListener('pointerdown', onPointerDown, true))

      // Tabbing to another action in a modal should dismiss its transient menu just like clicking outside.
      if (trigger?.closest('[aria-modal="true"]')) {
        const onFocusIn = (event: FocusEvent) => {
          if (isNode(event.target) && !trigger.contains(event.target) && !popover?.contains(event.target)) close(false)
        }
        doc.addEventListener('focusin', onFocusIn, true)
        disposers.push(() => doc.removeEventListener('focusin', onFocusIn, true))
      }

      type CloseWatcherLike = {
        addEventListener(type: 'close', listener: () => void): void
        removeEventListener(type: 'close', listener: () => void): void
        destroy(): void
      }
      const ViewCloseWatcher = (view as unknown as { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher
      if (typeof ViewCloseWatcher === 'function') {
        try {
          const watcher = new ViewCloseWatcher()
          const onClose = () => close(true)
          watcher.addEventListener('close', onClose)
          disposers.push(() => {
            watcher.removeEventListener('close', onClose)
            watcher.destroy()
          })
        } catch {
          // CloseWatcher may be unavailable or disabled in headless/test environments.
        }
      }

      const stopMenus = menus?.controller?.subscribe?.(() => {
        const menuView = menus.controller.view
        if (menus.ownsKeyboard?.() || (menuView && (menuView.levels.length > 0 || menuView.menubar.open !== null))) close(false)
      })
      if (stopMenus) disposers.push(stopMenus)

      const quickInputVis = quickInput?.visibility
      if (quickInputVis?.getSnapshot?.().visible) {
        close(false)
      } else {
        const stopQuickInput = quickInputVis?.subscribe?.(() => {
          if (quickInputVis.getSnapshot?.().visible) close(false)
        })
        if (stopQuickInput) disposers.push(stopQuickInput)
      }
    }

    if (dismissOnModal) {
      if (modalOpen()) {
        close(false)
      } else {
        const modalWatcher = watchModals(doc, () => close(false))
        disposers.push(() => modalWatcher.dispose())
        if (typeof document !== 'undefined' && doc !== document) {
          const mainModalWatcher = watchModals(document, () => close(false))
          disposers.push(() => mainModalWatcher.dispose())
        }
      }
    }

    return () => {
      unregister()
      if (!portaled) view.removeEventListener('resize', onScroll)
      view.removeEventListener('scroll', onScroll, true)
      resizeObs?.dispose()
      for (const dispose of disposers) dispose()
    }
  }, [canRenderPopover, portaled, target, popoverId, placement, align, dismissOnOutsideClick, dismissOnModal, menus, quickInput, positionPopover, close, buttonDialog])

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    // A pointer press released off the button has no click to clear its activation state.
    if (event.key === 'Enter' || event.key === ' ') pointerDownRef.current = false
    if (buttonDialog && !open && event.key === 'ArrowDown' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault()
      pointerDownRef.current = false
      keyboardActivatedRef.current = true
      onOpenChange(true)
      return
    }
    if (event.key !== 'Escape' || !open) return
    event.preventDefault()
    event.stopPropagation()
    onOpenChange(false)
  }

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Keep Enter local to the popover. Allow native button activation without invoking the modal's default action.
    if (event.key === 'Enter' && event.currentTarget.closest('[aria-modal="true"]')) event.stopPropagation()
    if (buttonDialog && event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      // A segmented control has one tab stop. Scroll the next stop into view in a short window.
      const panel = event.currentTarget
      const stops = [...panel.querySelectorAll<HTMLElement>(':is(button, [tabindex="0"]):not(:disabled, [tabindex="-1"])')]
      if (!stops.length) return
      const at = stops.indexOf(panel.ownerDocument.activeElement as HTMLElement)
      const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length
      event.preventDefault()
      event.stopPropagation()
      stops[next].focus()
      return
    }
    // It is last in the document, so Tab past its ends would go to the title bar or the status bar.
    if (event.key === 'Tab' && (anchored || tabCloses) && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const popover = event.currentTarget, stops = [...popover.querySelectorAll<HTMLElement>(focusableIn)]
      const active = popover.ownerDocument.activeElement as HTMLElement, at = stops.indexOf(active)
      if (tabCloses && active?.matches(partedInput)) return
      if (event.shiftKey ? at > 0 : at < stops.length - 1) return
      event.preventDefault()
      if (anchored) stops.at(event.shiftKey ? -1 : 0)?.focus({ preventScroll: true })
      else close(true)
      return
    }
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }

  // Drawn outside its trigger's output, it still belongs to that query: F5 in it runs the query, whose prompt sets it aside.
  const outputOwner = triggerNode?.closest('[data-output-owner]')?.getAttribute('data-output-owner') ?? undefined
  // Takes the focus the browser moves past either end, which only it knows for a field with parts of its own.
  const edge = tabCloses && !anchored && <span className="visually-hidden" tabIndex={0} aria-hidden="true" data-popover-edge="" onFocus={() => close(true)} />
  const popoverNode = canRenderPopover ? <div
    ref={popoverRef}
    id={popoverId}
    className={popoverClassName ? `state-chip-popover ${popoverClassName}` : 'state-chip-popover'}
    data-tone={tone}
    data-placement={placement}
    role={popoverRole}
    aria-label={popoverAriaLabel}
    aria-describedby={popoverAriaDescribedBy}
    aria-live={popoverAriaLive}
    tabIndex={-1}
    data-output-owner={outputOwner}
    data-ssis-doc-owner={ssisDocumentOf(triggerNode)}
    onPointerDown={popoverOnPointerDown}
    onKeyDown={handlePopoverKeyDown}
    {...popoverDataAttributes}
  >
    {edge}
    {typeof children === 'function' ? children(() => close(true)) : children}
    {edge}
  </div> : null

  return <>
    {!anchored && <button
      ref={setTriggerNode}
      type="button"
      className={[triggerButton ? `${triggerButton === 'verb' ? 'document-verb' : 'ui-button'} state-button-trigger` : 'state-chip-trigger', triggerClassName].filter(Boolean).join(' ')}
      data-control-size={triggerStyle?.size}
      data-control-variant={triggerStyle?.variant}
      data-tone={tone}
      title={triggerTitle}
      aria-label={triggerAriaLabel}
      disabled={triggerDisabled}
      aria-haspopup={buttonDialog ? 'dialog' : undefined}
      aria-expanded={canRenderPopover}
      aria-controls={canRenderPopover ? popoverId : undefined}
      onPointerDown={event => {
        pointerDownRef.current = true
        triggerOnPointerDown?.(event)
      }}
      onClick={event => {
        const fromPointer = pointerDownRef.current
        pointerDownRef.current = false
        if (open && buttonDialog) { close(true); return }
        if (!open) keyboardActivatedRef.current = (autoFocusOnKeyboard || buttonDialog) && !fromPointer && event.detail === 0
        onOpenChange(!open)
      }}
      onKeyDown={handleTriggerKeyDown}
      {...triggerDataAttributes}
    >
      {triggerContent}
    </button>}
    {popoverNode && (target ? createPortal(popoverNode, target) : popoverNode)}
  </>
}
