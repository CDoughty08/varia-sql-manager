import { memo, useRef } from 'react'
import { agentBulkTitles } from '../../../shared/agent/jobs'
import { useToastClearance } from '../kit/toast-clearance'
import { bulkSummary, bulkWords, type BulkLine, type BulkRun, type BulkRunVerb } from './JobActivityService'
import type { FleetBulkLine, FleetBulkRun } from './FleetJobActivityService'

/** A Start result describes dispatch. Completion belongs to the job's actual history. */
function resultText(verb: BulkRunVerb, line: BulkLine | FleetBulkLine) {
  if (verb === 'startJob') {
    if (line.state === 'done') return { state: 'Start requested' }
    if (line.state === 'alreadyRunning') return { state: 'Already running' }
    if (line.state === 'unconfirmed') return { state: 'Unconfirmed', message: 'Check activity before starting this job again.' }
  }
  return { state: bulkWords[line.state], message: line.message }
}

/** Only changed rows receive a new object as a large batch progresses. */
const ResultLine = memo(function ResultLine({ line, verb }: { readonly line: BulkLine | FleetBulkLine; readonly verb: BulkRunVerb }) {
  const { state, message } = resultText(verb, line)
  const server = 'serverLabel' in line ? line.serverLabel : undefined
  const target = line.activity?.target ?? (server ? `${line.name} on ${server}` : line.name)
  return <li data-state={line.state}>
    {server && <span className="agent-bulk-server">{server}</span>}
    <span className="agent-bulk-name">{line.name}</span>
    <span className="agent-bulk-state">{state}</span>
    {message && <span className="agent-bulk-message" title={message}>{message}</span>}
    {line.activity && <button type="button" className="ui-button" data-control-variant="secondary"
      onClick={line.activity.run} aria-label={`${line.activity.label} for ${target}`}>{line.activity.label}</button>}
  </li>
})

export function AgentBulkResults({ bulk, visible, onStop, onClose }: {
  readonly bulk?: BulkRun | FleetBulkRun
  readonly visible?: boolean
  readonly onStop: () => void
  readonly onClose: () => void
}) {
  const strip = useRef<HTMLElement>(null)
  useToastClearance(strip, !!bulk && !!visible, 'docked')
  if (!bulk) return null
  const title = agentBulkTitles[bulk.verb].dialog
  return <section ref={strip} className="agent-bulk" aria-label={title}>
    <div className="agent-bulk-head">
      <strong>{title}</strong>
      <span>{bulkSummary(bulk)}</span>
      {bulk.running && <button type="button" disabled={bulk.stopping} onClick={onStop}>{bulk.stopping ? 'Stopping…' : bulk.verb === 'startJob' ? 'Cancel Remaining' : 'Stop'}</button>}
      <button type="button" onClick={onClose} disabled={bulk.running && bulk.stopping}>Close</button>
    </div>
    <ol className="agent-bulk-lines" role="log" aria-label={`${title} results`}>
      {bulk.lines.map(line => <ResultLine key={'rowKey' in line ? line.rowKey : line.id} line={line} verb={bulk.verb} />)}
    </ol>
  </section>
}
