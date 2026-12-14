import type { WatchedSsisEntry } from './SsisWatchedService'

/** Opens a watched SSIS execution monitor in SQL Workbench, switching workspaces if SSIS Studio is active. */
export function openWatchedSsisExecution(
  workspace: { readonly active: string; switchTo(id: 'sql' | 'ssis'): boolean },
  operations: { openRunTab(connectionId: string, executionId: number): unknown } | { openExecution(connectionId: string, executionId: number): unknown },
  reportError: (message: string) => void,
  entry: Pick<WatchedSsisEntry, 'connectionId' | 'executionId'>
): void {
  try {
    if (workspace.active !== 'sql' && !workspace.switchTo('sql')) throw new Error('Could not switch to SQL Workbench.')
    if (workspace.active !== 'sql') throw new Error('SQL Workbench is unavailable.')
    if ('openRunTab' in operations) operations.openRunTab(entry.connectionId, entry.executionId)
    else operations.openExecution(entry.connectionId, entry.executionId)
  } catch (error) {
    reportError(error instanceof Error ? error.message : 'Could not open SSIS execution.')
  }
}
