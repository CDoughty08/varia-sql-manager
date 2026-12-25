import type { ToastSeverity } from '../core/notifications'
import { useOptionalWorkbench, useServiceSnapshot } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { useFocusLost } from './focus-lost'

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
 * Status-bar notification bell segment: renders nothing (0 px, 0 DOM nodes) when there are no active notifications,
 * and toggles tucking/showing the floating toast stack when notifications are present.
 */
export default function NotificationBell({ onFocusLost }: { /** Takes the focus the bell had when its last notification left. */ readonly onFocusLost?: () => void }) {
  const workbench = useOptionalWorkbench()
  const snapshot = useServiceSnapshot(workbench?.notifications ?? emptyNotifications)
  const total = snapshot.visible.length + snapshot.queued
  if (total === 0 || !workbench?.notifications) return null
  const tone = highestSeverity(snapshot.visible.map(toast => toast.severity))
  const noun = total === 1 ? 'notification' : 'notifications'
  const label = snapshot.tucked ? `Show ${total} ${noun}` : `Hide ${total} ${noun}`
  return <Bell tone={tone} label={label} total={total} pressed={!snapshot.tucked} onToggle={() => workbench.notifications.setTucked(!snapshot.tucked)} onFocusLost={onFocusLost} />
}

function Bell({ tone, label, total, pressed, onToggle, onFocusLost }: { readonly tone: ToastSeverity; readonly label: string; readonly total: number; readonly pressed: boolean; readonly onToggle: () => void; readonly onFocusLost?: () => void }) {
  const bell = useFocusLost<HTMLButtonElement>(onFocusLost)
  return <button
    ref={bell}
    type="button"
    className="notification-bell"
    data-tone={tone}
    aria-label={label}
    aria-pressed={pressed}
    title={label}
    onClick={onToggle}
  >
    <Icon name="bell" />
    <span className="notification-bell-count">{total}</span>
  </button>
}
