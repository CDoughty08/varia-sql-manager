import type { ToastSeverity } from '../core/notifications'
import { useOptionalWorkbench, useServiceSnapshot } from '../core/WorkbenchContext'
import Icon from '../Icon'

const emptyNotifications = {
  getSnapshot: () => ({ visible: [], queued: 0, tucked: false }),
  subscribe: () => () => {}
}

function highestSeverity(severities: readonly ToastSeverity[]): ToastSeverity {
  if (severities.includes('error')) return 'error'
  if (severities.includes('warning')) return 'warning'
  if (severities.includes('success')) return 'success'
  return 'info'
}

/**
 * The status bar's notification bell, always in its place with room for its count, so a notification that comes or goes
 * moves nothing. It hides and shows the floating toasts; with none it is quiet, and keeps the focus it had.
 */
export default function NotificationBell() {
  const workbench = useOptionalWorkbench()
  const snapshot = useServiceSnapshot(workbench?.notifications ?? emptyNotifications)
  const total = snapshot.visible.length + snapshot.queued
  if (!workbench?.notifications) return null
  const tone = highestSeverity(snapshot.visible.map(toast => toast.severity))
  const noun = total === 1 ? 'notification' : 'notifications'
  const label = !total ? 'No notifications' : snapshot.tucked ? `Show ${total} ${noun}` : `Hide ${total} ${noun}`
  return <button
    type="button"
    className="notification-bell"
    data-tone={total ? tone : undefined}
    aria-label={label}
    aria-disabled={!total || undefined}
    aria-pressed={total ? !snapshot.tucked : undefined}
    title={label}
    onClick={() => { if (total) workbench.notifications.setTucked(!snapshot.tucked) }}
  >
    <Icon name="bell" />
    <span className="notification-bell-count">{total || ''}</span>
  </button>
}
