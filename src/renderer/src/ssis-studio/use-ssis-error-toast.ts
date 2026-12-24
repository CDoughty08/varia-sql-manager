import { useEffect } from 'react'
import type { NotificationService } from '../core/notifications'
import { useServiceSelector } from '../core/WorkbenchContext'
import type { SsisStudioService } from './SsisStudioService'

/** Shows SSIS Studio's last failure as a toast. A dialog that shows its own failure keeps it to itself. */
export function useSsisErrorToast(
  ssisStudio: Pick<SsisStudioService, 'subscribe' | 'getSnapshot' | 'clearError'>,
  notifications: Pick<NotificationService, 'notify' | 'dismissByKey'> | undefined
): void {
  const error = useServiceSelector(ssisStudio, s => s.packageNameModal || s.solutionAppearanceModal ? '' : s.error)
  useEffect(() => {
    if (error) {
      notifications?.notify({
        key: 'ssis:shell-error',
        severity: 'error',
        priority: 'high',
        autoHide: false,
        message: error,
        onDismiss: () => ssisStudio.clearError()
      })
    } else {
      notifications?.dismissByKey('ssis:shell-error', { silent: true })
    }
  }, [error, notifications, ssisStudio])
}
