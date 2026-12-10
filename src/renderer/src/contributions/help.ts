import type { VariaApi } from '../../../shared/contracts'
import { formatDiagnosticsReport } from '../../../shared/diagnostics'
import { getUnexpectedErrors } from '../core/errors'
import type { Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'

/** About, diagnostics copy, and fixed project/support links, plus the confirmed Entra token-cache action. */
export function helpContribution(
  { commands, events, help, notifications }: Pick<Workbench, 'commands' | 'events'> & { help: Pick<Workbench['help'], 'open'>; notifications?: Pick<Workbench['notifications'], 'notify'> },
  api: Pick<VariaApi, 'clearEntraTokenCache' | 'openProductLink' | 'openProductDocument'> & Partial<Pick<VariaApi, 'getDiagnostics' | 'writeClipboardText'>>
): Disposable {
  const registrations = [
    commands.register('help.gettingStarted', { run: () => help.open() }),
    commands.register('help.openGuide', { run: args => help.open(args?.guideId ?? '') }),
    commands.register('help.about', { run: () => { events.emit({ type: 'help.aboutRequested' }) } }),
    commands.register('help.openProject', { run: async () => { const result = await api.openProductLink('project'); if (!result.ok) throw new Error(result.error) } }),
    commands.register('help.viewLicense', { run: async () => { const result = await api.openProductDocument('license'); if (!result.ok) throw new Error(result.error) } }),
    commands.register('help.viewThirdPartyNotices', { run: async () => { const result = await api.openProductDocument('notices'); if (!result.ok) throw new Error(result.error) } }),
    commands.register('help.reportIssue', { run: async () => { const result = await api.openProductLink('issues'); if (!result.ok) throw new Error(result.error) } }),
    commands.register('help.clearEntraTokenCache', {
      run: async () => {
        const result = await api.clearEntraTokenCache()
        if (!result.ok) throw new Error(result.error)
        if (result.value) commands.reportWarning('Entra ID token cache cleared.')
      }
    }),
    commands.register('help.copyDiagnostics', {
      run: async () => {
        if (!api.getDiagnostics || !api.writeClipboardText) throw new Error('Diagnostics are unavailable.')
        const snapshot = await api.getDiagnostics()
        if (!snapshot.ok) throw new Error(snapshot.error)
        const report = formatDiagnosticsReport(snapshot.value, getUnexpectedErrors())
        const copied = await api.writeClipboardText(report)
        if (!copied.ok) throw new Error(copied.error)
        if (notifications) notifications.notify({ severity: 'info', message: 'Diagnostics copied to clipboard.' })
        else commands.reportWarning('Diagnostics copied to clipboard.')
      }
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
