import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { focusInPlace, focusQueryPrompt, isElement, isNode, waitingQueryOf } from '../core/focus'
import type { PageVisibility } from '../live/LiveService'
import type { WindowRegistry } from '../core/windows'
import type { NotificationService, NotificationSnapshot, Toast, ToastSeverity } from '../core/notifications'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import { copyStatus, copyText, errorDetailsText, type CopyRecord } from './format'
import { keepToastsClear } from './toast-clearance'

// A minimized popout can still own input after focus passes to another application. Prefer main, then a
// visible workbench popout. A dialog is never a host, even when it is the only focused window.
function visiblePopout(doc: Document): boolean {
  return !doc.defaultView?.closed && doc.visibilityState !== 'hidden' && !!doc.querySelector('.popout-root, .popout-window') && !doc.querySelector('.dialog-window-root')
}

export function toastDocument(registry: Pick<WindowRegistry, 'activeDocument' | 'all'>, main: Document, page: PageVisibility): Document {
  const active = registry.activeDocument()
  if (active && active !== main && visiblePopout(active)) return active
  if (page.hidden()) {
    for (const view of registry.all()) {
      if (view.document !== main && visiblePopout(view.document)) return view.document
    }
  }
  return main
}

export function watchToastWindow(registry: Pick<WindowRegistry, 'all' | 'main' | 'onDidChangeActive' | 'onDidChangeWindows'>, page: PageVisibility, sync: () => void) {
  let children: Document[] = []
  const detach = () => children.forEach(doc => doc.removeEventListener('visibilitychange', sync))
  const bind = () => {
    detach()
    children = registry.all().filter(view => view !== registry.main).map(view => view.document)
    for (const doc of children) doc.addEventListener('visibilitychange', sync)
  }
  bind()
  const windows = registry.onDidChangeWindows(() => { bind(); sync() })
  const active = registry.onDidChangeActive(sync)
  const stopPage = page.subscribe(sync)
  return () => { detach(); windows.dispose(); active.dispose(); stopPage() }
}

// Returning focus after a dismissal must never foreground a different SQL or SSIS window.
export function focusToastOwner(owner: Document, editor?: { getContainerDomNode(): HTMLElement; focus(): void }): void {
  if (owner.defaultView?.closed || owner.visibilityState === 'hidden') return
  const visible = (node: HTMLElement) => node.ownerDocument === owner && node.isConnected && !node.closest('[inert], [hidden]') && node.checkVisibility?.({ visibilityProperty: true }) !== false
  const container = editor?.getContainerDomNode()
  // A query that waits at its own prompt: the prompt.
  if (container?.ownerDocument === owner && focusQueryPrompt(waitingQueryOf(container), { raise: false })) return
  if (editor && container && visible(container)) { editor.focus(); return }
  for (const selector of ['.editor-groups .dv-active-group [role="tab"][aria-selected="true"]', '[data-pane-focus]', '.popout-dock', '.workspace-layer[data-active="true"] button:not(:disabled)']) {
    for (const target of owner.querySelectorAll<HTMLElement>(selector)) {
      if (!visible(target)) continue
      target.focus({ preventScroll: true })
      if (owner.activeElement === target) return
    }
  }
}

type Clipboard = (text: string) => Promise<{ readonly ok: boolean }>
type Notifications = Pick<NotificationService, 'dismiss' | 'run' | 'hold' | 'clear'>

/** The glyph and the word screen readers hear for each severity (the colour alone says nothing to them). */
export const toastSeverities: Readonly<Record<ToastSeverity, { readonly icon: IconId; readonly label: string }>> = {
  info: { icon: 'info', label: 'Information' },
  success: { icon: 'pass', label: 'Success' },
  warning: { icon: 'warning', label: 'Warning' },
  error: { icon: 'error', label: 'Error' }
}
const mainClipboard: Clipboard = text => typeof window !== 'undefined' && window.varia ? window.varia.writeClipboardText(text) : Promise.resolve({ ok: false })

function ToastView({ toast, notifications, writeClipboard, leave }: { toast: Toast; notifications: Notifications; writeClipboard: Clipboard; leave: (element: HTMLElement | null, acted?: boolean) => void }) {
  const [copied, setCopied] = useState<CopyRecord>()
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => box.current ? toast.onMount?.(box.current) : undefined, [toast.onMount])
  // Release any active hold on unmount (for instance when switching between inline main and popout portal).
  useEffect(() => () => notifications.hold(toast.id, false), [notifications, toast.id])
  // Focus Notifications lands on the toast itself: its name says the severity, and its description reads the sentence.
  const messageId = useId()
  const countId = useId()
  const severity = toastSeverities[toast.severity]
  const details = toast.report && toast.severity === 'error' ? errorDetailsText({ ...toast.report, message: toast.full ?? toast.message }) : undefined
  // Focus leaves a dismissed toast for its neighbour, or for where it came from, before the toast goes.
  const dismiss = () => { leave(box.current); notifications.dismiss(toast.id) }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    dismiss()
  }
  const blur = (event: FocusEvent<HTMLDivElement>) => {
    if (!isNode(event.relatedTarget) || !event.currentTarget.contains(event.relatedTarget)) notifications.hold(toast.id, false)
  }
  return <div ref={box} className="toast" data-severity={toast.severity} data-toast-key={toast.key} role="group" aria-label={severity.label} aria-describedby={toast.count ? `${messageId} ${countId}` : messageId} tabIndex={-1} onKeyDown={keyDown}
    onPointerEnter={() => notifications.hold(toast.id, true)}
    onPointerLeave={() => {
      const active = box.current?.ownerDocument.activeElement
      if (!isNode(active) || !box.current?.contains(active)) notifications.hold(toast.id, false)
    }}
    onFocus={() => notifications.hold(toast.id, true)} onBlur={blur}>
    <Icon name={severity.icon} className="toast-icon" />
    <div className="toast-body">
      <p id={messageId} className="toast-message" data-whole={toast.whole ? '' : undefined} title={toast.whole ? undefined : toast.full}>{toast.whole ? toast.full ?? toast.message : toast.message}</p>
      {(!!toast.actions?.length || details !== undefined) && <div className="toast-actions">
        {toast.actions?.map(action => <button key={action.label} type="button" onClick={() => { leave(box.current, true); notifications.run(toast.id, action) }}>{action.label}</button>)}
        {details !== undefined && <button type="button" onClick={() => { void copyText(writeClipboard, details).then(setCopied) }}>Copy details</button>}
        {details !== undefined && <span className="toast-status" role="status">{copyStatus(copied, details)}</span>}
      </div>}
    </div>
    {toast.count !== undefined && <span id={countId} className="toast-count" title={`Shown ${toast.count} times`}>
      <span aria-hidden="true">{toast.count > 99 ? '99+' : toast.count}</span><span className="visually-hidden">{`Shown ${toast.count} times`}</span>
    </span>}
    <button type="button" className="icon-button toast-close" aria-label="Dismiss notification" title="Dismiss (Escape)" onClick={dismiss}><Icon name="close" /></button>
  </div>
}

/**
 * The two live regions, always present so a new toast's sentence is announced as it changes. Each announcement is a node
 * of its own (keyed by its id), so a sentence that repeats the last one still changes the region and is read again.
 */
export function ToastAnnouncements({ announcement }: Pick<NotificationSnapshot, 'announcement'>) {
  const text = (assertive: boolean) => announcement && announcement.assertive === assertive ? <span key={announcement.id}>{announcement.text}</span> : null
  return <>
    <div className="visually-hidden" role="status">{text(false)}</div>
    <div className="visually-hidden" role="alert">{text(true)}</div>
  </>
}

interface Props {
  readonly snapshot: NotificationSnapshot
  readonly notifications: Notifications
  /** Main's clipboard API by default: the page never touches the clipboard itself. */
  readonly writeClipboard?: Clipboard
  /** Where focus goes when the last focused toast leaves and nothing outside the stack had focus before. */
  readonly focusFallback?: () => void
  /** Raises the toast stack above the SSIS canvas minimap when one is visible in the bottom-right corner. */
  readonly minimapVisible?: boolean
}

/**
 * The toast stack, above the status bar at the bottom right, and clear of a popover open there (toast-clearance.ts): up to three toasts, newest last, and two live regions that
 * read each new toast once (errors at once, the rest politely). With more than one toast, a header above them counts
 * them all (shown and waiting) and offers Clear all; a repeated notice shows how many times it came (a count badge) instead of stacking copies. It never takes focus by itself; Notifications: Focus
 * Notifications moves focus to the newest toast, and Escape there dismisses it.
 */
export default function Toasts({ snapshot, notifications, writeClipboard = mainClipboard, focusFallback, minimapVisible }: Props) {
  const cameFrom = useRef<HTMLElement | null>(null)
  const entered = (event: FocusEvent<HTMLElement>) => {
    if (isElement(event.relatedTarget) && !event.currentTarget.contains(event.relatedTarget)) cameFrom.current = event.relatedTarget
  }
  const returnFocus = (owner: Document) => {
    const previous = cameFrom.current
    if (previous?.isConnected && previous.ownerDocument === owner) focusInPlace(previous, { raise: false })
    // A waiting editor sends focus to its prompt instead of the original element.
    const current = owner.activeElement
    if (!previous || !current || current === owner.body || current.closest('.toast-stack')) focusFallback?.()
  }
  // An action (Undo, Reload) is about the work the focus came from, so it goes back there past any other toast.
  const leave = (element: HTMLElement | null, acted = false) => {
    const active = element?.ownerDocument.activeElement
    if (!element || !isNode(active) || !element.contains(active)) return
    // The header and the waiting count are neighbours too, but focus belongs on a toast.
    const sibling = acted ? undefined : [element.nextElementSibling, element.previousElementSibling].find(node => node?.classList.contains('toast')) as HTMLElement | undefined
    if (sibling) sibling.focus()
    else returnFocus(element.ownerDocument)
  }
  // Clear all empties the whole stack, so focus inside it goes back to where it came from before the stack unmounts.
  const clearAll = (event: MouseEvent<HTMLButtonElement>) => {
    const stack = event.currentTarget.closest('.toast-stack')
    const active = stack?.ownerDocument.activeElement
    if (stack && isNode(active) && stack.contains(active)) returnFocus(stack.ownerDocument)
    notifications.clear()
  }
  // The header goes when the stack drops to one toast (one hiding by itself, say). React detaches its ref before the node
  // leaves the document, so focus on Clear all is noted there and sent to the newest toast left once the commit is done.
  const stack = useRef<HTMLElement>(null)
  const headerHadFocus = useRef<Document | null>(null)
  const header = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    return () => {
      const active = node.ownerDocument.activeElement
      if (isNode(active) && node.contains(active)) headerHadFocus.current = node.ownerDocument
    }
  }, [])
  useLayoutEffect(() => {
    const owner = headerHadFocus.current
    if (!owner) return
    headerHadFocus.current = null
    if (owner.activeElement && owner.activeElement !== owner.body) return
    const newest = [...stack.current?.querySelectorAll<HTMLElement>('.toast') ?? []].at(-1)
    if (newest) newest.focus()
    else returnFocus(owner)
  })
  const total = snapshot.visible.length + snapshot.queued
  const showStack = !snapshot.tucked && snapshot.visible.length > 0
  useLayoutEffect(() => showStack && stack.current ? keepToastsClear(stack.current) : undefined, [showStack])
  return <div className="toast-layer">
    {showStack && <section ref={stack} className="toast-stack" aria-label="Notifications" data-minimap-inset={minimapVisible ? 'true' : undefined} onFocus={entered}>
      {total > 1 && <div ref={header} className="toast-stack-header">
        <span className="toast-stack-count">{`${total} notifications`}</span>
        <button type="button" className="toast-clear-all" aria-label="Clear all notifications" title="Clear All Notifications" onClick={clearAll}><Icon name="clear-all" />Clear all</button>
      </div>}
      {snapshot.visible.map(toast => <ToastView key={toast.id} toast={toast} notifications={notifications} writeClipboard={writeClipboard} leave={leave} />)}
      {snapshot.queued > 0 && <p className="toast-more" data-has-error={(snapshot.queuedErrors ?? 0) > 0 ? '' : undefined}>
        {(snapshot.queuedErrors ?? 0) > 0 && <Icon name="error" className="toast-more-icon" />}
        {`${snapshot.queued === 1 ? '1 more notification' : `${snapshot.queued} more notifications`}${(snapshot.queuedErrors ?? 0) > 0 ? `, ${snapshot.queuedErrors === 1 ? '1 error' : `${snapshot.queuedErrors} errors`}` : ''}`}
      </p>}
    </section>}
    <ToastAnnouncements announcement={snapshot.announcement} />
  </div>
}
