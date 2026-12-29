import { useEffect, useRef } from 'react'
import { useOptionalWorkbench } from '../core/WorkbenchContext'

/**
 * Says a grid document's failures and outcomes in toasts, so that nothing mounts above its grid. A failure stays until it
 * is dismissed or the document clears it (its next edit or save), and shows again when the document comes back to the
 * front. An outcome is said once.
 */
export function useSsisDocumentToasts({ id, error, clearError, notice = '', clearNotice }: {
  /** One per document ("params:<project>"). */
  readonly id: string
  readonly error: string
  readonly clearError: () => void
  readonly notice?: string
  readonly clearNotice?: () => void
}): void {
  const notifications = useOptionalWorkbench()?.notifications
  const latest = useRef({ clearError, clearNotice })
  latest.current = { clearError, clearNotice }
  useEffect(() => {
    if (!notifications || !error) return
    const key = `ssis:document-error:${id}`
    notifications.notify({ key, severity: 'error', message: error, onDismiss: () => latest.current.clearError() })
    return () => notifications.dismissByKey(key, { silent: true })
  }, [error, id, notifications])
  useEffect(() => {
    if (!notifications || !notice) return
    notifications.notify({ key: `ssis:document-notice:${id}`, severity: 'info', message: notice })
    latest.current.clearNotice?.()
  }, [id, notice, notifications])
}
