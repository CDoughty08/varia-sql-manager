import SsisExecutionLink from './SsisExecutionLink'
import { useMemo } from 'react'
import { isHistoryMessageCut } from '../../../shared/agent/history'
import { usualTimeHint, durationText, failedStep, invokedBy } from '../../../shared/agent/job-history'
import { displayText } from '../../../shared/explorer/refs'
import type { LocalTableData } from '../../../shared/results/local-table'
import type { StatusTone } from '../../../shared/theme/tones'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import { useFocusWhenRead } from '../kit/held-focus'
import StatusPill from '../kit/StatusPill'
import type { GridViewState } from '../results/ResultsService'
import { DisconnectedChip, disconnectedViewText } from './DocumentState'
import type { AgentRunDetail as RunDetail, AgentRunState } from './AgentRunService'
import type { JobHistoryMessage } from './JobHistoryService'

interface DetailProps {
  readonly detail: RunDetail
  readonly selected?: number
  readonly message?: JobHistoryMessage
  readonly grid: GridViewState
  readonly onSelect?: (instance: number) => void
  readonly sourceId?: string
  readonly stillSelected?: (opened?: boolean) => boolean
  readonly onCopy?: () => void
}

const columns: LocalTableData['columns'] = [
  { name: 'Step', kind: 'number' }, { name: 'Name' }, { name: 'Outcome' }, { name: 'Started (server)' },
  { name: 'Duration' }, { name: 'Usual' }, { name: 'Retries', kind: 'number' }, { name: 'Tone', role: 'tone' }
]

/** Both the activity preview and a fixed tab show the Agent rows actually recorded for this run. */
export function AgentRunDetail({ detail, selected, message, grid, onSelect, onCopy, sourceId, stillSelected }: DetailProps) {
  const { steps, usual } = detail
  const table = useMemo<LocalTableData>(() => ({
    columns,
    rows: steps.map(step => {
      const normal = usual?.bySteps[step.stepId]
      return [String(step.stepId), step.stepId ? displayText(step.name) : 'Job outcome', step.outcome, step.started,
        step.duration, normal === undefined ? '—' : durationText(normal), String(step.retries), step.tone === 'success' ? '' : step.tone]
    })
  }), [steps, usual])
  const keys = useMemo(() => steps.map(step => String(step.instance)), [steps])
  const chosen = steps.find(step => step.instance === selected) ?? failedStep(steps) ?? steps.find(step => !step.stepId) ?? steps.at(-1)
  const current = message?.instance === chosen?.instance ? message : undefined
  const label = chosen?.stepId ? `Step ${chosen.stepId} message` : 'Job outcome message'
  return <div className="agent-run-detail">
    <div className="agent-run-grid">
      <LocalGrid table={table} rowKeys={keys} state={grid} label="Run steps" preset="page" sortable={false}
        onActiveRow={row => { if (row !== undefined && steps[row] && steps[row].instance !== selected) onSelect?.(steps[row].instance) }} />
    </div>
    {chosen && <section className="agent-job-history-message agent-run-message" aria-label={label}>
      <div className="agent-job-history-message-head">
        <strong>{label}</strong>
        {!!chosen.stepId && <span className="field-note">{displayText(chosen.name)}</span>}
        {onCopy && <button type="button" onClick={onCopy}><Icon name="copy" />Copy</button>}
      </div>
      {current?.state === 'reading' && <span className="field-note" role="status">Reading the full message…</span>}
      {(current?.state === 'failed' || (!current && isHistoryMessageCut(chosen.message))) && <span className="field-note" role="status">Only the start of the message is available.</span>}
      {!!chosen.stepId && sourceId && stillSelected && <SsisExecutionLink key={chosen.instance} sourceId={sourceId}
        message={current?.text ?? chosen.message} complete={current?.state !== 'reading' && current?.state !== 'failed'}
        stillSelected={stillSelected} />}
      <pre className="agent-job-history-message-text">{current?.text ?? chosen.message}</pre>
    </section>}
  </div>
}

function status(state: AgentRunState): { tone: StatusTone; label: string } {
  switch (state.status) {
    case 'paused': return { tone: 'neutral', label: 'Paused' }
    case 'disconnected': return { tone: 'warning', label: state.detail ? 'Disconnected · stale' : 'Disconnected' }
    case 'duplicate': return { tone: 'neutral', label: 'Open in another tab' }
    case 'unavailable': return { tone: 'warning', label: 'Unavailable' }
    case 'running': return { tone: 'running', label: 'In progress' }
    case 'finished': {
      const run = state.detail!.run
      return { tone: run.tone === 'error' ? 'critical' : run.tone === 'success' || run.tone === 'warning' ? run.tone : 'neutral', label: run.outcome }
    }
    default: return { tone: 'running', label: 'Reading run' }
  }
}

export default function AgentRun({ documentId: id }: { readonly documentId: string }) {
  const { agentRuns, documents } = useWorkbench()
  const state = useServiceSelector(agentRuns, snapshot => snapshot.documents[id])
  // A run let go while its tab was hidden is read again when shown: only its first read moves the focus.
  useFocusWhenRead(documents, id, !!state?.detail || !!state?.grid.sized)
  if (!state) return null
  const { detail, status: phase } = state
  const who = detail && invokedBy(detail.run.message)
  const facts = detail ? [
    { label: 'Started (server)', value: detail.run.started || '—' },
    { label: 'Duration', value: detail.run.duration || '—' },
    { label: 'Usual', value: detail.usual?.job === undefined ? '—' : durationText(detail.usual.job), title: usualTimeHint },
    ...(who ? [{ label: 'Invoked by', value: displayText(who) }] : [])
  ] : []
  const disabled = phase === 'disconnected' || phase === 'duplicate'
  const paused = phase === 'paused'
  const body = detail
    ? <AgentRunDetail sourceId={disabled || phase === 'loading' ? undefined : id} stillSelected={opened => {
        const current = agentRuns.get(id)
        if (!current || current.connectionId !== state.connectionId || current.selected !== state.selected
          || current.run.instance !== state.run.instance || current.run.job !== state.run.job) return false
        // Activating the candidate releases the source's heavy rows before the split is placed.
        if (opened && !current.detail && (current.status === 'hidden' || current.status === 'paused' || current.status === 'loading')) return true
        return !!current.detail && current.status !== 'disconnected' && current.status !== 'loading'
          && current.message === state.message && current.detail.steps.find(step => step.instance === current.selected)?.message
            === detail.steps.find(step => step.instance === state.selected)?.message
      }} detail={detail} selected={state.selected} message={state.message} grid={state.grid}
        onSelect={instance => agentRuns.selectStep(id, instance)} onCopy={() => void agentRuns.copyMessage(id)} />
    : phase === 'duplicate'
      ? <EmptyState title="This run is already open" actions={[{ label: 'Focus run', primary: true, run: () => { agentRuns.focusRun(id); documents.focusActive() } }]} />
      : phase === 'unavailable' ? <EmptyState title="Run unavailable" detail={state.reason} />
      : phase === 'disconnected' ? <EmptyState title="Reconnect to read this run" />
      : paused ? <EmptyState title="Resume to read this run" /> : <EmptyState title="Reading run…" />
  return <DocumentFrame id={id} title={displayText(state.jobName)} subtitle={`Run #${state.run.instance}`}
    attributes={{ 'data-agent-run': id }} crumbs={[{ label: displayText(state.label), title: displayText(state.server) }, { label: 'msdb' }]}
    state={<>
      {phase === 'disconnected' ? <DisconnectedChip label={status(state).label} text={detail ? disconnectedViewText : 'The server was disconnected. Reconnect to read this run.'} /> : <StatusPill {...status(state)} title={state.reason} />}
      <span className="visually-hidden" role="status">{phase === 'disconnected' ? 'The server was disconnected.' : ''}</span>
    </>} facts={facts} body={body}
    tools={<div className="agent-run-tools">
      {(phase === 'running' || paused) && <button type="button" onClick={() => agentRuns.togglePause(id)}>{paused ? 'Resume' : 'Pause'}</button>}
      <button type="button" disabled={disabled || paused || phase === 'loading'} onClick={() => agentRuns.refresh(id)}><Icon name="refresh" />Refresh</button>
      <button type="button" disabled={phase === 'disconnected'} onClick={() => agentRuns.viewActivity(id)}>View activity</button>
    </div>} />
}
