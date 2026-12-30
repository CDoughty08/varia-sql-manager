import { useState } from 'react'
import { agentLimits } from '../../../shared/agent/catalog'
import { isHistoryMessageCut } from '../../../shared/agent/history'
import { ssisExecutionId } from '../../../shared/agent/job-history'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import { catalogChoices } from './SsisCandidateService'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'

interface Props {
  readonly sourceId: string
  readonly message: string
  readonly complete: boolean
  readonly stillSelected: (opened?: boolean) => boolean
}

/** An Agent history row cannot establish which catalog ran the package. Keep that choice local to the step. */
export default function SsisExecutionLink({ sourceId, message, complete, stillSelected }: Props) {
  const { connections, commands, ssisCandidates, operations } = useWorkbench()
  const all = useServiceSnapshot(connections)
  const [expanded, setExpanded] = useState(false)
  const [choice, setChoice] = useState('')
  const [error, setError] = useState('')
  if (!/execution\s+id\s*:/i.test(message)) return null
  const execution = complete && !isHistoryMessageCut(message) && message.length < agentLimits.messageChars
    ? ssisExecutionId(message) : undefined
  const choices = catalogChoices(all).map(({ connection, label }) => ({
    key: JSON.stringify([connection.id, connection.generation, connection.targetId, execution, label]),
    connection, label
  }))
  const selected = choices.find(item => item.key === choice)
  const open = (beside: boolean) => {
    if (!selected || !stillSelected()) { setError('The step or server changed. Choose the server again.'); return }
    const target = selected.connection
    const valid = (opened?: boolean) => stillSelected(opened) && connections.getSnapshot().some(item => item.id === target.id
      && isLiveConnection(item) && item.generation === target.generation && item.targetId === target.targetId)
    if (!valid()) { setError('The connection changed. Choose the server again.'); return }
    try {
      if (execution === undefined) {
        const id = operations.openMonitor(target.id)
        if (operations.get(id)?.confirm) commands.reportError('Finish the pending Stop confirmation before looking up an execution.')
        else {
          operations.closePreview(id)
          if (operations.place(id)?.kind !== 'list') operations.go(id, { kind: 'list' })
        }
      } else ssisCandidates.open(sourceId, target.id, execution, beside, valid)
      setChoice('')
      setExpanded(false)
    } catch (failure) {
      commands.reportError(failure instanceof Error ? failure.message : 'Could not open the SSIS catalog.')
    }
  }
  return <div className="agent-ssis-link">
    <StateChipPopover open={expanded} tone="info" autoFocusOnKeyboard align="start" popoverAriaLabel="SSIS execution lookup" triggerButton={{ size: 'dense', variant: 'secondary' }}
      triggerContent={<><Icon name="link" />{execution ? `SSIS Execution ${execution}` : 'Look Up in Operations'}</>}
      onOpenChange={next => {
        setChoice('')
        setError('')
        setExpanded(next)
      }}>
      <div role="group" aria-label="Choose the SSIS catalog" className="agent-ssis-choice">
        <p className="field-note">{execution
          ? 'The step does not verify the server. The same execution number can refer to different packages. Choose a server to inspect a read-only candidate.'
          : 'The message does not identify a single SSIS run. Choose a server and check Operations manually.'}</p>
        <label>Connected Server
          <select value={selected?.key ?? ''} onChange={event => { setChoice(event.target.value); setError('') }}>
            <option value="">Choose a server…</option>
            {choices.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
        </label>
        <button type="button" disabled={!selected} onClick={() => open(false)}>{execution ? 'Inspect Candidate' : 'Open Operations'}</button>
        {execution && <button type="button" disabled={!selected} onClick={() => open(true)}>Inspect Beside</button>}
        {error && <p role="alert">{error}</p>}
      </div>
    </StateChipPopover>
  </div>
}
