import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { watchedSsisText, type WatchedSsisEntry } from './SsisWatchedService'

const isRunning = (entry: WatchedSsisEntry) => entry.phase === 'running'

/** Opens a watched SSIS execution monitor in SQL Workbench, switching workspaces if SSIS Studio is active. */
export function openWatchedSsisExecution(
  workspace: { readonly active: string; switchTo(id: 'sql' | 'ssis'): boolean },
  operations: { openExecution(connectionId: string, executionId: number): unknown },
  reportError: (message: string) => void,
  entry: Pick<WatchedSsisEntry, 'connectionId' | 'executionId'>
): void {
  try {
    if (workspace.active !== 'sql') workspace.switchTo('sql')
    operations.openExecution(entry.connectionId, entry.executionId)
  } catch (error) {
    reportError(error instanceof Error ? error.message : 'Could not open SSIS execution.')
  }
}

/**
 * Status bar pill for SSIS package executions started from Varia (mirroring AgentJobStatus): shows the newest watched
 * execution with click-to-open Run Page, Stop while running, +N for additional executions, and Dismiss.
 */
export default function SsisExecutionStatus() {
  const { ssisWatched, operations, commands, workspace } = useWorkbench()
  const { runs } = useServiceSnapshot(ssisWatched)
  const newest = runs[0]
  if (!newest) return null
  const more = runs.length - 1
  const text = watchedSsisText(newest)
  const icon = isRunning(newest) ? 'pulse' : newest.status === 7 ? 'pass' : newest.status === 4 || newest.status === 6 ? 'error' : 'warning'
  const openRun = () => openWatchedSsisExecution(workspace, operations, message => commands.reportError(message), newest)
  return <span className="ssis-watched-status" role="status" data-phase={newest.phase} data-status={newest.status}>
    <button type="button" className="ssis-watched-open" title={`${newest.label}: ${text}${newest.error ? ` · ${newest.error}` : ''} — Click to open live monitor`} onClick={openRun}>
      <Icon name={icon} />
      <span className="ssis-watched-text">{text}{newest.error ? ` · ${newest.error}` : ''}</span>
    </button>
    {more > 0 && <span className="ssis-watched-more" title={runs.slice(1).map(entry => watchedSsisText(entry)).join('\n')}>+{more}</span>}
    {isRunning(newest) && <button type="button" disabled={!!newest.stopping} onClick={() => void ssisWatched.stop(newest.key)} aria-label={`Stop ${newest.package}`}>Stop</button>}
    <button type="button" onClick={() => ssisWatched.dismiss(newest.key)} aria-label={`Dismiss ${newest.package}`}>Dismiss</button>
  </span>
}
