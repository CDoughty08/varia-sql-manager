import { useMemo } from 'react'
import { displayText } from '../../../shared/explorer/refs'
import { executionText, statusLabel } from '../../../shared/ssis/execution'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { DocumentFrameView } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import StatusPill from '../kit/StatusPill'
import { ssisTime } from '../ssis/properties-view'
import { messagesTable } from '../ssis/run-page'
import type { SsisCandidateState } from './SsisCandidateService'
import './ssis-candidate.css'

function CatalogMessages({ detail, documentId }: { readonly detail: NonNullable<SsisCandidateState['detail']>; readonly documentId: string }) {
  const { messages, overview, truncated } = detail
  const { ssisCandidates } = useWorkbench()
  const table = useMemo(() => messagesTable(messages), [messages])
  const selected = detail.selected === undefined ? undefined : messages[detail.selected]
  return <>
    <div className="ssis-candidate-path">
      <strong>{displayText(overview.folder)} / {displayText(overview.project)} / {displayText(overview.package)}</strong>
      <span>{statusLabel(overview.status)} · {overview.started ? 'Started' : 'Created'} {ssisTime(overview.started ?? overview.created) || 'time unavailable'}</span>
    </div>
    <div className="ssis-candidate-grid">
      <LocalGrid table={table} label="Candidate messages" preset="page" filterable empty={executionText.noMessages}
        suggestedName={`SSIS candidate ${overview.id} messages`} state={detail.grid}
        onActiveRow={row => ssisCandidates.selectMessage(documentId, detail.key, row)} />
    </div>
    <p className="field-note">{truncated && `Only the newest ${messages.length.toLocaleString('en-US')} messages are available. `}{executionText.cut}</p>
    <section className="ssis-candidate-message" aria-label="Selected candidate message" tabIndex={0}>
      {selected ? <pre>{selected.message}</pre> : <EmptyState icon="output" title="No message selected" detail="Select a message to read it here." />}
    </section>
  </>
}

/** An Agent message cannot establish that an execution with this number belongs to the step. */
export default function SsisCandidate({ documentId }: { readonly documentId: string }) {
  const { ssisCandidates } = useWorkbench()
  const state = useServiceSelector(ssisCandidates, snapshot => snapshot.documents[documentId])
  if (!state) return <EmptyState title="This candidate has closed" />
  const read = state.status === 'loading' || state.status === 'hidden'
  const refreshable = state.status === 'ready' || state.status === 'unavailable'
  const tools = <button type="button" className="ssis-tool" disabled={!refreshable} onClick={() => ssisCandidates.refresh(documentId)}>
    <Icon name="refresh" />Refresh
  </button>
  const body = <div className="ssis-candidate-body">
    <div className="ssis-candidate-source">
      <strong>{displayText(state.label)}</strong>
      <span>The job message does not verify the server. Compare the package and execution time with the selected job step.</span>
    </div>
    {state.detail ? <CatalogMessages key={state.detail.key} detail={state.detail} documentId={documentId} />
      : <div role="status"><EmptyState title={read ? 'Reading the SSIS Catalog…' : 'Candidate unavailable'} detail={state.error} /></div>}
  </div>
  return <DocumentFrameView id={`ssis-candidate-${documentId}`} title={`SSIS candidate #${state.executionId}`}
    state={<StatusPill tone="info" label="Read-only snapshot" />} tools={tools} body={body} attributes={{ 'data-ssis-candidate': documentId }} />
}
