import type { ErrorReport } from '../kit/format'
import { onUnexpectedError } from './errors'
import { SnapshotStore } from './store'
import { browserTimers, type Timers } from './timers'
import type { Disposable } from './types'

export type ToastSeverity = 'info' | 'success' | 'warning' | 'error'
export type ToastPriority = 'normal' | 'high'
export interface ToastAction { readonly label: string; readonly run: () => void }
export interface ToastInput {
  readonly severity: ToastSeverity
  /** One or two sentences, shown as they are; cut at `notificationLimits.message`. */
  readonly message: string
  /** Shows the message to `notificationLimits.fullMessage`, its line breaks kept, scrolling where it is long: for text that must be read whole. */
  readonly whole?: boolean
  /** At most `notificationLimits.actions` buttons, such as "Show results". Running one dismisses the toast. */
  readonly actions?: readonly ToastAction[]
  /** A failure's code and details: an error toast then offers Copy details (`errorDetailsText`). */
  readonly report?: Omit<ErrorReport, 'message'>
  /**
   * A toast with the same key replaces the one shown, so a repeated outcome never stacks up. The replacement keeps the
   * toast's id and place, so focus and the pointer stay on it and a held toast stays held; its time starts over.
   */
  readonly key?: string
  /**
   * The source an unkeyed repeat belongs to: a repeat counts up only on a toast of the same group, so a service that
   * dismisses its own toast by id never takes down another source's notice with the same sentence folded into it.
   */
  readonly group?: string
  /** High-priority toasts preempt non-high toasts in the visible stack and automatically untuck hidden notifications. */
  readonly priority?: ToastPriority
  /** Explicitly controls whether the toast auto-hides, overriding the default severity/action rule. */
  readonly autoHide?: boolean
  /** Invoked once when the toast is removed via dismiss, dismissByKey (unless silent), or clear (never on key replacement). */
  readonly onDismiss?: () => void
  /** Observe the actual card while it is mounted in the toast stack. */
  readonly onMount?: (element: HTMLElement) => (() => void) | undefined
}
export interface Toast extends ToastInput {
  readonly id: number
  /** How many times this same notice has been raised while it was there (absent for once); see `sameNotice`. */
  readonly count?: number
  /** The whole sentence where `message` is cut (to `notificationLimits.fullMessage`), for its tooltip and Copy details, or for the card itself (`whole`). */
  readonly full?: string
}
export interface NotificationSnapshot {
  /** The toasts on screen, oldest first; at most `notificationLimits.visible`. */
  readonly visible: readonly Toast[]
  /** How many more wait for a place. */
  readonly queued: number
  /** How many of the waiting toasts are errors. */
  readonly queuedErrors?: number
  /** The highest severity across all toasts, waiting ones included; absent when empty. */
  readonly highestSeverity?: ToastSeverity
  /** Whether the toast stack is temporarily tucked into the status bar notification bell. */
  readonly tucked: boolean
  /**
   * The newest toast's sentence for the live regions: errors are read at once, the rest politely. Every notify gives it a
   * new id, so a sentence that repeats the last one is read again; it goes when its toast does.
   */
  readonly announcement?: { readonly id: number; readonly toastId: number; readonly text: string; readonly assertive: boolean }
}

/**
 * Toasts are bounded: three on screen and twenty waiting (the oldest waiting one goes first), each sentence at most 500
 * characters (its tooltip and Copy details, or a `whole` toast's card, hold up to 4,500: a script's eight warnings). A toast that is only information leaves by itself after 8 s, paused while the pointer or focus is on it;
 * errors and toasts with actions stay until dismissed, so nobody has to race a timer to act on one.
 */
export const notificationLimits = { visible: 3, queued: 20, message: 500, fullMessage: 4500, actions: 2, autoHideMs: 8000 } as const

const bounded = (text: string, limit: number = notificationLimits.message) => text.length > limit ? text.slice(0, limit - 1) + '…' : text
const sameReport = (a: ToastInput['report'], b: ToastInput['report']) => a === b || (!!a && !!b && JSON.stringify(a) === JSON.stringify(b))
/**
 * Whether an unkeyed toast repeats one already there (same group, severity, sentence, details, priority and autoHide), so a notice raised again
 * counts up one toast instead of stacking copies. Keyed toasts already replace their own. A toast with actions is never
 * merged: two toasts can share a sentence and button labels yet act on different things (Move beside for two runs), and
 * merging would keep only the newest callbacks; a report's Copy details is not an action, so a repeated error with the same
 * report counts up. A toast with `onDismiss` or `onMount` keeps its own lifecycle.
 */
const sameNotice = (toast: Toast, input: ToastInput, message: string, full: string | undefined) => toast.key === undefined && input.key === undefined
  && !toast.actions?.length && !input.actions?.length
  && !toast.onDismiss && !input.onDismiss && !toast.onMount && !input.onMount
  && toast.group === input.group && toast.severity === input.severity && toast.message === message && toast.full === full && toast.whole === input.whole && toast.priority === input.priority && toast.autoHide === input.autoHide
  && sameReport(toast.report, input.report)
/** Whether a toast leaves by itself. */
export const autoHides = (toast: ToastInput) => toast.autoHide !== undefined ? toast.autoHide : toast.severity !== 'error' && !toast.actions?.length
/** Highest severity across a list of toasts (`error > warning > success > info`). */
export function highestToastSeverity(toasts: readonly Pick<Toast, 'severity'>[]): ToastSeverity | undefined {
  if (!toasts.length) return undefined
  if (toasts.some(toast => toast.severity === 'error')) return 'error'
  if (toasts.some(toast => toast.severity === 'warning')) return 'warning'
  if (toasts.some(toast => toast.severity === 'success')) return 'success'
  return 'info'
}

/**
 * Toasts for transient outcomes, errors, and warnings across the workbench (zero viewport shift). The page holds them
 * only in memory.
 */
export class NotificationService extends SnapshotStore<NotificationSnapshot> implements Disposable {
  private toasts: Toast[] = []
  private nextId = 1
  private nextAnnouncement = 1
  private readonly timers: Timers
  private readonly hideTimers = new Map<number, unknown>()
  private readonly held = new Set<number>()
  private tucked = false
  private announcement: NotificationSnapshot['announcement']
  private disposed = false

  constructor(options: { timers?: Timers } = {}) {
    super({ visible: [], queued: 0, queuedErrors: 0, tucked: false })
    this.timers = options.timers ?? browserTimers
  }

  /** Shows a toast (or queues it behind three, or counts up the same notice already there), and returns its id for `dismiss`. */
  notify(input: ToastInput): number {
    if (this.disposed) return 0
    const previouslyVisible = this.toasts.slice(0, notificationLimits.visible)
    const message = bounded(input.message), full = message === input.message ? undefined : bounded(input.message, notificationLimits.fullMessage)
    const repeated = input.key === undefined ? this.toasts.findIndex(item => sameNotice(item, input, message, full)) : -1
    const replaced = repeated >= 0 ? repeated : input.key === undefined ? -1 : this.toasts.findIndex(item => item.key === input.key)
    const id = replaced >= 0 ? this.toasts[replaced].id : this.nextId++
    const count = repeated >= 0 ? (this.toasts[repeated].count ?? 1) + 1 : undefined
    // A repeat keeps the toast's place, as a key does.
    const toast: Toast = { ...input, id, message, actions: input.actions?.slice(0, notificationLimits.actions), ...count ? { count } : {}, ...full ? { full } : {} }
    let dropped: Toast | undefined
    if (replaced >= 0) {
      // Its hold stays (the pointer or focus is still on it); only its time starts over, for the new sentence.
      this.clearTimer(id)
      this.toasts[replaced] = toast
      if (toast.priority === 'high' && replaced >= notificationLimits.visible) {
        this.toasts.splice(replaced, 1)
        const insertAt = this.toasts.findIndex(item => item.priority !== 'high')
        if (insertAt >= 0) this.toasts.splice(insertAt, 0, toast)
        else this.toasts.push(toast)
      }
    } else {
      if (toast.priority === 'high') {
        const insertAt = this.toasts.findIndex(item => item.priority !== 'high')
        if (insertAt >= 0) this.toasts.splice(insertAt, 0, toast)
        else this.toasts.push(toast)
      } else {
        this.toasts.push(toast)
      }
      // Over the bound, the oldest non-high toast still waiting for a place goes; the ones on screen stay.
      if (this.toasts.length > notificationLimits.visible + notificationLimits.queued) {
        const dropIndex = this.toasts.findIndex((item, idx) => idx >= notificationLimits.visible && item.priority !== 'high')
        const [evicted] = this.toasts.splice(dropIndex >= 0 ? dropIndex : notificationLimits.visible, 1)
        if (evicted) {
          this.forget(evicted.id)
          dropped = evicted
        }
      }
    }
    const nowVisibleIds = new Set(this.toasts.slice(0, notificationLimits.visible).map(item => item.id))
    for (const prev of previouslyVisible) {
      if (!nowVisibleIds.has(prev.id)) this.forget(prev.id)
    }
    if (toast.severity === 'error' || toast.priority === 'high') this.tucked = false
    this.announcement = { id: this.nextAnnouncement++, toastId: id, text: toast.message, assertive: toast.severity === 'error' }
    this.update()
    if (dropped) this.invokeOnDismiss([dropped])
    return id
  }

  /**
   * Takes the actions off the toast with this key, when what they act on is gone (its query closed, say): it stays on
   * screen, read once already, and then leaves by itself as plain information does.
   */
  dropActions(key: string): void {
    const index = this.toasts.findIndex(toast => toast.key === key)
    if (index < 0 || !this.toasts[index].actions?.length) return
    this.toasts[index] = { ...this.toasts[index], actions: [] }
    this.update()
  }

  dismiss(id: number): void {
    const index = this.toasts.findIndex(toast => toast.id === id)
    if (index < 0) return
    const [removed] = this.toasts.splice(index, 1)
    this.forget(id)
    if (this.announcement?.toastId === id) this.announcement = undefined
    if (this.toasts.length === 0) this.tucked = false
    this.update()
    this.invokeOnDismiss([removed])
  }

  /** Dismisses a keyed toast programmatically when its owning service clears; `silent: true` skips `onDismiss`. */
  dismissByKey(key: string, options?: { readonly silent?: boolean }): void {
    const index = this.toasts.findIndex(toast => toast.key === key)
    if (index < 0) return
    const [removed] = this.toasts.splice(index, 1)
    this.forget(removed.id)
    if (this.announcement?.toastId === removed.id) this.announcement = undefined
    if (this.toasts.length === 0) this.tucked = false
    this.update()
    if (!options?.silent) this.invokeOnDismiss([removed])
  }

  /** Tucks or untucks the toast stack into the status bar notification bell. */
  setTucked(tucked: boolean): void {
    if (this.disposed) return
    const next = tucked && this.toasts.length > 0
    if (next === this.tucked) return
    this.tucked = next
    if (this.tucked) {
      for (const timer of this.hideTimers.values()) this.timers.clearTimeout(timer)
      this.hideTimers.clear()
      this.held.clear()
    }
    this.update()
  }

  /** Clear All Notifications, from the palette or the stack's Clear all button: every toast, shown or waiting. */
  clear(): void {
    const removed = this.toasts
    for (const toast of removed) this.forget(toast.id)
    this.toasts = []
    this.announcement = undefined
    this.tucked = false
    this.update()
    this.invokeOnDismiss(removed)
  }

  /** Runs one of a toast's actions and dismisses the toast; a failing action still dismisses it. */
  run(id: number, action: ToastAction): void {
    this.dismiss(id)
    try { action.run() } catch (error) { onUnexpectedError(error) }
  }

  /** The pointer or focus is on the toast (`true`), or left it: its timer waits meanwhile, then starts over. */
  hold(id: number, holding: boolean): void {
    if (holding === this.held.has(id) || !this.toasts.some(toast => toast.id === id)) return
    if (holding) {
      this.held.add(id)
      this.clearTimer(id)
    } else {
      this.held.delete(id)
      this.schedule()
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.hideTimers.values()) this.timers.clearTimeout(timer)
    this.hideTimers.clear()
    this.held.clear()
    this.toasts = []
    this.tucked = false
    this.clearListeners()
  }

  private invokeOnDismiss(removed: readonly Toast[]): void {
    for (const toast of removed) {
      if (!toast.onDismiss) continue
      try { toast.onDismiss() } catch (error) { onUnexpectedError(error) }
    }
  }

  private forget(id: number): void {
    this.clearTimer(id)
    this.held.delete(id)
  }

  private clearTimer(id: number): void {
    const timer = this.hideTimers.get(id)
    if (timer !== undefined) this.timers.clearTimeout(timer)
    this.hideTimers.delete(id)
  }

  /** Only toasts on screen count down: a queued one gets its full time once it shows. */
  private schedule(): void {
    if (this.tucked) return
    for (const toast of this.toasts.slice(0, notificationLimits.visible)) {
      if (!autoHides(toast) || this.held.has(toast.id) || this.hideTimers.has(toast.id)) continue
      this.hideTimers.set(toast.id, this.timers.setTimeout(() => { this.hideTimers.delete(toast.id); this.dismiss(toast.id) }, notificationLimits.autoHideMs))
    }
  }

  private update(): void {
    if (this.disposed) return
    this.schedule()
    const visible = this.toasts.slice(0, notificationLimits.visible)
    const waiting = this.toasts.slice(notificationLimits.visible)
    const queuedErrors = waiting.filter(toast => toast.severity === 'error').length
    const highestSeverity = highestToastSeverity(this.toasts)
    this.publish({
      visible,
      queued: waiting.length,
      queuedErrors,
      ...highestSeverity ? { highestSeverity } : {},
      tucked: this.tucked,
      ...this.announcement ? { announcement: this.announcement } : {}
    })
  }
}
