import { useState } from 'react'
import { agentLimits } from '../../../shared/agent/catalog'
import { watchedText } from '../../../shared/agent/jobs'
import { displayText } from '../../../shared/explorer/refs'
import { ssisLimits } from '../../../shared/ssis/catalog'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { watchOverflowLimit, type WatchIdentity } from '../services/watch-overflow'
import { openWatchedSsisExecution } from '../ssis/SsisExecutionStatus'
import { watchedSsisText } from '../ssis/SsisWatchedService'
import StateChipPopover from './StateChipPopover'
import './watching-status.css'

type Workload = 'SSISDB' | 'SQL Server Agent'
interface Item {
  readonly entry: WatchIdentity
  readonly name: string
  readonly status: string
  readonly watching: boolean
  readonly displaced: boolean
  readonly open: () => void
  readonly dismiss: () => void
}

/** Only active watches contribute to the count. Agent watch samples cannot prove a historical run identity. */
export default function WatchingStatus() {
  const { ssisWatched, agentJobs, jobActivity, connections, operations, workspace, commands, documents } = useWorkbench()
  const ssis = useServiceSnapshot(ssisWatched)
  const agent = useServiceSnapshot(agentJobs)
  const servers = useServiceSnapshot(connections)
  const [open, setOpen] = useState(false)
  if (!ssis.runs.length && !agent.jobs.length && !ssis.overflow.length && !agent.overflow.length) return null
  const report = (message: string) => commands.reportError(message)
  const connected = (entry: WatchIdentity) => connections.getSnapshot().some(server => server.id === entry.connectionId
    && server.generation === entry.generation && server.targetId === entry.targetId && !server.lost && (!server.lifecycle || server.lifecycle.state === 'connected'))
  const show = (entry: WatchIdentity, action: () => void) => {
    setOpen(false)
    try {
      if (workspace.active !== 'sql') workspace.switchTo('sql')
      if (!connected(entry)) throw new Error('The connection changed. Check activity on the original server.')
      action()
    } catch (error) { report(error instanceof Error ? error.message : 'The monitor could not open.') }
  }
  const groups = new Map<string, { title: string; sections: Map<Workload, Item[]> }>()
  let watching = 0
  const outcomes = new Map<Workload, string>()
  const add = (workload: Workload, item: Item) => {
    if (item.watching) watching++
    else if (!item.displaced && !outcomes.has(workload)) outcomes.set(workload, item.status)
    if (!open) return
    const { entry } = item
    // Authenticated connections to the same physical server can see different runs.
    const key = JSON.stringify([entry.connectionId, entry.generation, entry.targetId])
    let group = groups.get(key)
    if (!group) {
      const server = servers.find(server => server.id === entry.connectionId && server.generation === entry.generation && server.targetId === entry.targetId)
      const label = server?.displayName || entry.server
      group = { title: displayText(server && server.server !== label ? `${label} · ${server.server}` : label), sections: new Map() }
      groups.set(key, group)
    }
    const section = group.sections.get(workload) ?? []
    section.push(item)
    group.sections.set(workload, section)
  }
  const runs: (typeof ssis.runs[number] | typeof ssis.overflow[number])[] = [...ssis.runs, ...ssis.overflow]
  for (const entry of runs) {
    const name = `${displayText(entry.folder)} / ${displayText(entry.project)} / ${displayText(entry.package)} #${entry.executionId}`
    add('SSISDB', {
      entry, name, watching: 'phase' in entry && entry.phase === 'running', displaced: !('phase' in entry),
      status: 'phase' in entry ? `${displayText(watchedSsisText(entry))} #${entry.executionId}${entry.error ? ` · ${entry.error}` : ''}` : 'No longer followed',
      open: () => openWatchedSsisExecution(workspace, operations, report, entry),
      dismiss: () => ssisWatched.dismiss(entry.key)
    })
  }
  const jobs: (typeof agent.jobs[number] | typeof agent.overflow[number])[] = [...agent.jobs, ...agent.overflow]
  for (const entry of jobs) {
    add('SQL Server Agent', {
      entry, name: displayText(entry.name), watching: 'phase' in entry && (entry.phase.phase === 'starting' || entry.phase.phase === 'running'),
      displaced: !('phase' in entry),
      status: 'phase' in entry ? `${displayText(watchedText(entry.name, entry.phase))}${entry.error ? ` · ${entry.error}` : ''}` : 'No longer followed',
      open: () => {
        const id = jobActivity.open(entry.connectionId)
        if (jobActivity.get(id)?.expanded?.id !== entry.id) jobActivity.toggleExpanded(id, entry)
      },
      dismiss: () => agentJobs.dismiss(entry.key)
    })
  }
  const displaced = ssis.overflow.length + agent.overflow.length
  const atLimit = ssis.overflow.length === watchOverflowLimit || agent.overflow.length === watchOverflowLimit
  const title = `Watching ${watching}${displaced ? ` · ${displaced}${atLimit ? '+' : ''} no longer followed` : ''}`
  const outcome = [...outcomes.values()].join(' · ')
  const entries = ssis.runs.length + agent.jobs.length + displaced
  const dismiss = (item: Item, button: HTMLButtonElement) => {
    // Keep the keyboard in the chooser when its focused row disappears.
    if (entries > 1) button.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true })
    item.dismiss()
    if (entries === 1) {
      setOpen(false)
      documents.focusActive()
    }
  }
  const titles = new Map<string, number>()
  return <span className="agent-job-status watching-status" role="status">
    <StateChipPopover open={open} onOpenChange={setOpen} tone={displaced ? 'warning' : 'info'}
      align="end" triggerTitle={outcome ? `${title} · ${outcome}` : title} triggerAriaLabel={outcome ? `${title} · ${outcome}` : title}
      triggerContent={<><Icon name={displaced ? 'warning' : 'pulse'} /><span>{title}</span>
        {outcome && <span className="agent-job-status-text">· {outcome}</span>}</>}
      popoverAriaLabel="Watched runs" popoverClassName="watching-popover" popoverAriaLive="off" autoFocusOnKeyboard>
      <strong>{title}</strong>
      <p className="field-note">Per connection, this window follows up to {ssisLimits.watchedExecutions} SSIS runs and {agentLimits.watchedJobs} Agent jobs. Dismiss stops watching and leaves the run alone.</p>
      {displaced > 0 && <p className="field-note">A newer start took a watch slot. Check the monitor for updates. Up to {watchOverflowLimit} displaced links are kept per workload.</p>}
      {[...groups].map(([key, group]) => {
        const order = (titles.get(group.title) ?? 0) + 1
        titles.set(group.title, order)
        const label = order === 1 ? group.title : `${group.title} (${order})`
        return <section key={key} aria-label={label}>
          <h3>{label}</h3>
          {[...group.sections].map(([workload, items]) => {
            const { entry } = items[0]
            const catalog = workload === 'SSISDB'
            const enabled = connected(entry)
            return <div key={workload} role="group" aria-label={workload}>
              <div className="watching-workload">
                <strong>{workload} · Watching {items.filter(item => item.watching).length}</strong>
                <button type="button" className="link-button" disabled={!enabled}
                  onClick={() => show(entry, () => catalog ? operations.openMonitor(entry.connectionId) : jobActivity.open(entry.connectionId))}>
                  {catalog ? 'Operations' : 'Job Activity Monitor'}
                </button>
              </div>
              {!enabled && <span className="field-note">Connection unavailable</span>}
              {items.map(item => <div key={item.entry.key} className="watching-entry" data-displaced={item.displaced}>
                <button type="button" className="link-button" disabled={!enabled} onClick={() => show(item.entry, item.open)}
                  aria-label={`${catalog ? 'Open execution' : 'View job activity for'} ${item.name} on ${label}`}>
                  {item.name}
                </button>
                <span>{item.status}</span>
                <button type="button" aria-label={`Dismiss ${item.name} on ${label}`} onClick={event => dismiss(item, event.currentTarget)}>Dismiss</button>
              </div>)}
            </div>
          })}
        </section>
      })}
    </StateChipPopover>
  </span>
}
