import type { ActionError } from '../../../shared/actions/schema.ts'
import type { NotificationService, ToastAction, ToastSeverity } from '../core/notifications'

export type DocumentNotices = Pick<NotificationService, 'notify' | 'dismissByKey'>
interface ErrorWords {
  /** The object the error is about, when its sentence does not say. */
  readonly name?: string
  /** The field a refused save landed on, whose own row says so too. */
  readonly field?: string
  /** What was being done, for Copy details. */
  readonly context?: string
  readonly actions?: readonly ToastAction[]
}

export const documentToastKey = (id: string) => `agent.document:${id}`
/** What a read dropped is said beside that toast, so the outcome of the save the read followed does not take its place. */
export const documentLossKey = (id: string) => `agent.document.lost:${id}`
/** The object's name (or, where there is none yet, the document's and its server's) before the document's sentence: a toast is read away from
 *  the document, and several can wait. */
export const namedNotice = (name: string | undefined, message: string) => name ? `${name}: ${message}` : message

/** The error a document draws itself: only while it has no content. Any other one is a toast, so the grid and panels never move under the pointer. */
export const errorInDocument = (state: { readonly model?: unknown; readonly error?: ActionError }): ActionError | undefined => state.model ? undefined : state.error

/** What an Agent document's last action did, or why it failed: one toast per document, the newest in place of the one before. */
export class DocumentFeedback {
  /** The error each document has, once said: it is not said again while the document keeps it, even under a newer message. */
  private readonly errors = new Map<string, ActionError>()
  /** The documents whose shown message waits for the person: an error or a `lasting` one. */
  private readonly waiting = new Set<string>()
  /** The documents whose shown message is a `fail`. */
  private readonly failed = new Set<string>()
  /** The documents that say what a read dropped. */
  private readonly losses = new Set<string>()
  /** The documents reading again after a refusal (`hold`), with the error to show when they are done. */
  private readonly held = new Map<string, (() => void) | undefined>()

  constructor(private readonly notices?: DocumentNotices) {}

  /** `lasting` stays until the person dismisses it, or the document moves on. */
  say(id: string, message: string, severity: ToastSeverity = 'success', lasting = false): void {
    this.failed.delete(id)
    if (lasting) this.waiting.add(id); else this.waiting.delete(id)
    this.notices?.notify({ key: documentToastKey(id), severity, message, ...lasting ? { autoHide: false } : {} })
  }

  /** What the person asked for failed, but the document itself has no error (a link that opens another one): it stays until the next one
   *  that works (`worked`) or it is dismissed. */
  fail(id: string, message: string): void {
    this.say(id, message, 'error', true)
    this.failed.add(id)
  }
  worked(id: string): void { if (this.failed.has(id)) this.drop(id) }

  /** The document now draws the answer itself: whatever was said of it before, a success too, would contradict it. */
  drop(id: string): void {
    this.failed.delete(id)
    this.waiting.delete(id)
    this.notices?.dismissByKey(documentToastKey(id), { silent: true })
  }

  /** Unsaved changes a read had to drop: a warning of its own that later outcomes and errors leave standing, until it is dismissed or `clear`. */
  sayLost(id: string, message: string): void {
    this.losses.add(id)
    this.notices?.notify({ key: documentLossKey(id), severity: 'warning', message, autoHide: false })
  }

  /** Follows the document's error: a new one is shown, and it goes once the document has none. */
  follow(id: string, error: ActionError | undefined, words: () => ErrorWords): void {
    if (this.held.has(id)) { this.held.set(id, () => this.follow(id, error, words)); return }
    if (this.errors.get(id) === error) return
    if (!error) { this.settle(id); return }
    this.errors.set(id, error)
    this.failed.delete(id)
    this.waiting.add(id)
    const { name, field, context, actions } = words()
    this.notices?.notify({
      key: documentToastKey(id), severity: 'error', message: namedNotice(name, field ? `Not saved: ${field}. ${error.message}` : error.message),
      report: { code: error.code, ...context ? { context } : {} }, ...actions?.length ? { actions } : {}
    })
  }

  /** A refusal is being looked into (the object is read again): the document's error waits for `release`, so one refused save says one
   *  thing, in its final words. */
  hold(id: string): void { this.held.set(id, undefined) }
  release(id: string): void {
    const follow = this.held.get(id)
    this.held.delete(id)
    follow?.()
  }

  /** The document moved on or closed: what waits for the person goes; an outcome leaves by itself. */
  clear(id: string): void {
    this.held.delete(id)
    this.settle(id)
    if (this.losses.delete(id)) this.notices?.dismissByKey(documentLossKey(id), { silent: true })
  }
  private settle(id: string): void {
    this.errors.delete(id)
    if (this.waiting.has(id)) this.drop(id)
  }
}
