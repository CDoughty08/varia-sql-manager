import type { Platform } from '../../../shared/commands/keybindings'
import type { SsisHostStatusView } from '../../../shared/ssis-studio/contracts'

const words: Record<SsisHostStatusView['status'], string> = {
  standby: 'Standby', stopped: 'Standby', starting: 'Starting', ready: 'Ready', unresponsive: 'Unavailable', failed: 'Unavailable', unsupported: 'Unavailable'
}

/** The status bar's words for the SSIS host. No other place repeats them all the time. */
export function ssisHostStatusText(platform: Platform, host: SsisHostStatusView): { readonly label: string; readonly title?: string } {
  if (platform !== 'win32') return { label: 'Varia.Ssis.Core · Cross-Platform' }
  return {
    label: `Varia.SsisHost · ${words[host.status]}`,
    ...(host.installedBands?.length ? { title: `Installed SSIS runtimes: ${host.installedBands.join(', ')}` } : {})
  }
}
