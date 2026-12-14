import { useState } from 'react'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import StateChipPopover from '../kit/StateChipPopover'
import Icon from '../Icon'
import type { AgentJobStarts } from './AgentJobStarts'

/** Kept outside the monitors so closing a batch or a connection never hides the way to review it. */
export default function AgentStartReviews() {
  const { starts } = useWorkbench()
  useServiceSnapshot(starts)
  return starts.unresolvedCount ? <ReviewChip starts={starts} /> : null
}

function ReviewChip({ starts }: { readonly starts: AgentJobStarts }) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="above" align="end"
    triggerTitle="Review unresolved SQL Server Agent starts" autoFocusOnKeyboard
    triggerContent={<><Icon name="warning" />Review starts ({starts.unresolvedCount})</>}
    popoverClassName="agent-start-reviews" popoverAriaLabel="Review Agent starts">
    {open && <ReviewList starts={starts} close={() => setOpen(false)} />}
  </StateChipPopover>
}

const pageSize = 20
function ReviewList({ starts, close }: { readonly starts: AgentJobStarts; readonly close: () => void }) {
  const groups = starts.reviewGroups()
  const [target, setTarget] = useState(groups[0].target)
  // The selected target can resolve in the background. Never retarget a focused acknowledgment button.
  const group = groups.find(item => item.target === target)
  return <>
    <strong>Review Agent starts</strong>
    <p>Check job activity first. Acknowledging allows another start without sending one.</p>
    <label>Connection target
      <select value={group?.target ?? ''} onChange={event => setTarget(event.target.value)}>
        {!group && <option disabled value="">Choose another connection target</option>}
        {groups.map(item => <option key={item.target} value={item.target}>{item.server} ({item.items.length})</option>)}
      </select>
    </label>
    {group && <TargetReviews key={target} group={group} close={close} />}
  </>
}

function TargetReviews({ group, close }: { readonly group: ReturnType<AgentJobStarts['reviewGroups']>[number]; readonly close: () => void }) {
  const [page, setPage] = useState(0)
  const count = group.items.length
  const lastPage = Math.ceil(count / pageSize) - 1
  const current = Math.min(page, lastPage)
  return <>
    <ul>
      {group.items.slice(current * pageSize, (current + 1) * pageSize).map(item => <li key={item.id}>
        <strong title={item.jobId}>{item.name}</strong>
        <div>{item.status}</div>
        <button type="button" onClick={() => { close(); item.view() }}>View activity</button>
        <button type="button" onClick={item.acknowledge}>Acknowledge</button>
      </li>)}
    </ul>
    {lastPage > 0 && <div>
      <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
      {current + 1} of {lastPage + 1}
      <button type="button" disabled={current === lastPage} onClick={() => setPage(current + 1)}>Next</button>
    </div>}
    <button type="button" key={group.items.at(-1)?.id} onClick={group.acknowledge}>Acknowledge all for this server ({count})</button>
  </>
}
