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
/** The object's name before its document's sentence: a toast is read away from the document, and several can wait. */
export const namedNotice = (name: string | undefined, message: string) => name ? `${name}: ${message}` : message

/**
 * The error a document draws above its content: only while nothing is there to move, or while its kept changes wait for
 * their server. Any other one is a toast, so the grid and panels never move under the pointer.
 */
export const errorInDocument = (state: { readonly model?: unknown; readonly restored?: true; readonly error?: ActionError }): ActionError | undefined =>
  !state.model || state.restored ? state.error : undefined

/** What an Agent document's last action did, or why it failed: one toast per document, the newest in place of the one before. */
export class DocumentFeedback {
  private readonly errors = new Map<string, ActionError>()
  private readonly lasting = new Set<string>()

  constructor(private readonly notices?: DocumentNotices) {}

  /** `lasting` stays until the person dismisses it, or the document moves on. */
  say(id: string, message: string, severity: ToastSeverity = 'success', lasting = false): void {
    this.errors.delete(id)
    if (lasting) this.lasting.add(id); else this.lasting.delete(id)
    this.notices?.notify({ key: documentToastKey(id), severity, message, ...lasting ? { autoHide: false } : {} })
  }

  /** Follows the document's error: a new one is shown, and it goes once the document has none. */
  follow(id: string, error: ActionError | undefined, words: () => ErrorWords): void {
    const shown = this.errors.get(id)
    if (shown === error) return
    if (!error) { this.clear(id); return }
    this.errors.set(id, error)
    this.lasting.delete(id)
    const { name, field, context, actions } = words()
    this.notices?.notify({
      key: documentToastKey(id), severity: 'error', message: namedNotice(name, field ? `Not saved: ${field}. ${error.message}` : error.message),
      report: { code: error.code, ...context ? { context } : {} }, ...actions?.length ? { actions } : {}
    })
  }

  /** The document moved on or closed: what waits for the person goes; an outcome leaves by itself. */
  clear(id: string): void {
    const waiting = this.errors.delete(id)
    if (this.lasting.delete(id) || waiting) this.notices?.dismissByKey(documentToastKey(id), { silent: true })
  }
}
