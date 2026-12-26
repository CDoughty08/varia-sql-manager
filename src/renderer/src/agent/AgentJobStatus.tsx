import WatchingStatus from '../kit/WatchingStatus'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { serverItems } from '../contributions/query'

/** Opens Job Activity Monitor in SQL Workbench, switching workspaces if SSIS Studio is active. */
export function openAgentJobActivity(
  workspace: { readonly active: string; switchTo(id: 'sql' | 'ssis'): boolean },
  jobActivity: { open(connectionId: string): unknown },
  documents: { focusActive(): void },
  reportError: (message: string) => void,
  connectionId: string
): void {
  try {
    if (workspace.active !== 'sql' && !workspace.switchTo('sql')) throw new Error('Could not switch to SQL Workbench.')
    if (workspace.active !== 'sql') throw new Error('SQL Workbench is unavailable.')
    jobActivity.open(connectionId)
    documents.focusActive()
  } catch (error) {
    reportError(error instanceof Error ? error.message : 'Job Activity Monitor could not open.')
  }
}

/** Shared Watching chooser plus a separate service warning, even when no jobs are watched. */
export default function AgentJobStatus() {
  const { agentJobs, jobActivity, commands, connections, quickInput, workspace, documents: tabs } = useWorkbench()
  const { jobs, agent } = useServiceSnapshot(agentJobs)
  const { documents } = useServiceSnapshot(jobActivity)
  // Read again when a connection goes: its monitor's last reading then says nothing.
  useServiceSnapshot(connections)
  const down = new Map<string, string>()
  for (const [connectionId, availability] of Object.entries(agent)) if (availability === 'stopped' || availability === 'xpsOff') down.set(connectionId, availability)
  for (const state of Object.values(documents)) {
    // A monitor whose connection is gone holds its last reading, which is no news.
    const availability = state.connectionId ? jobActivity.shownAvailability(state.id) : 'pending'
    if (state.connectionId && (availability === 'stopped' || availability === 'xpsOff')) down.set(state.connectionId, availability)
  }
  const servers = [...down.keys()].map(id => Object.values(documents).find(state => state.connectionId === id)?.label ?? jobs.find(entry => entry.connectionId === id)?.server ?? '')
  const xpsOnly = [...down.values()].every(value => value === 'xpsOff')
  // One server down: its monitor; several: a picker of those servers.
  const open = (connectionId: string) => openAgentJobActivity(workspace, jobActivity, tabs, message => commands.reportError(message), connectionId)
  const openDown = () => {
    const choices = connections.liveSqlServer().filter(connection => down.has(connection.id))
    if (down.size === 1 || choices.length <= 1) { open(choices[0]?.id ?? [...down.keys()][0]); return }
    quickInput.show({ ariaLabel: 'Job Activity Monitor', placeholder: 'Select a server whose Agent is stopped', noun: 'servers', items: serverItems(choices), onDidAccept: item => open(item.id) })
  }
  return <>
    <WatchingStatus />
    {down.size > 0 && <span className="agent-stopped-status" role="status">
      <button type="button" title={down.size === 1 ? 'Open Job Activity Monitor on that server' : 'Open Job Activity Monitor'} onClick={openDown}>
        <Icon name="warning" /><span>{xpsOnly ? 'Agent XPs off' : 'SQL Server Agent stopped'}{servers.length === 1 && servers[0] ? ` on ${servers[0]}` : servers.length > 1 ? ` on ${servers.length} servers` : ''}</span>
      </button>
    </span>}
  </>
}
