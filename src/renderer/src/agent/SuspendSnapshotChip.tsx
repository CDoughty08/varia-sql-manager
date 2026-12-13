// Zero-shift Maintenance "Suspend & Restore" UI for Job Activity Monitor (QOL-19, docs/sql-server-agent.md).
// Renders an amber `.state-chip-trigger` (`Suspended (N)`) inside the already-mounted toolbar paired with a portaled
// `.state-chip-popover` offering Restore Jobs… (with live diff + Production guard), Inspect Snapshot, and Dismiss.
// Also provides the modal Suspend Jobs… confirmation dialog.
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  diffSuspendSnapshot, formatRestoreDiffSummary, planSuspendJobs, suspendSnapshotLimits,
  type SuspendCandidateJob, type SuspendRestoreDiff, type SuspendSnapshot
} from '../../../shared/agent/suspend-snapshot'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import { formatCount, plural } from '../results/status'
import type { JobActivityService, SelectedJob } from './JobActivityService'

type PopoverMode = 'summary' | 'inspect' | 'restore' | 'dismiss'

export interface SuspendSnapshotChipProps {
  readonly documentId: string
  readonly service: JobActivityService
}

function formatSnapshotTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

export function SuspendSnapshotChip({ documentId, service }: SuspendSnapshotChipProps) {
  const workbench = useWorkbench()
  const { snapshots } = useServiceSnapshot(workbench.suspendSnapshots)
  // Subscribe to connections so `live` and `isProduction` update reactively on connect/disconnect/environment changes.
  useServiceSnapshot(workbench.connections)
  const serverTargetId = service.serverTargetId(documentId)
  const serverSnapshots = useMemo(
    () => serverTargetId ? snapshots.filter(item => item.serverTargetId === serverTargetId) : [],
    [snapshots, serverTargetId]
  )
  const suspendedCount = useMemo(() => {
    const ids = new Set<string>()
    for (const snap of serverSnapshots) for (const id of snap.originallyEnabledJobIds) ids.add(id.toLowerCase())
    return ids.size
  }, [serverSnapshots])

  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<PopoverMode>('summary')
  const [diffState, setDiffState] = useState<{
    readonly snapshotId?: string
    readonly loading: boolean
    readonly diff?: SuspendRestoreDiff
    readonly filtered?: boolean
    readonly truncated?: boolean
    readonly error?: string
  }>({ loading: false })
  const [busy, setBusy] = useState(false)
  const cancelRestoreRef = useRef<HTMLButtonElement>(null)
  const diffSeqRef = useRef(0)
  const diffAbortRef = useRef<AbortController | undefined>(undefined)

  const invalidateDiff = () => {
    diffSeqRef.current++
    diffAbortRef.current?.abort()
    diffAbortRef.current = undefined
    setDiffState({ loading: false })
  }

  useEffect(() => () => {
    diffSeqRef.current++
    diffAbortRef.current?.abort()
    diffAbortRef.current = undefined
  }, [])

  const activeSnapshot: SuspendSnapshot | undefined = serverSnapshots.find(item => item.id === selectedId) ?? serverSnapshots[0]
  const isProduction = service.isProduction(documentId)
  const live = service.isLive(documentId)
  const currentDiff = diffState.snapshotId === activeSnapshot?.id ? diffState : undefined

  useEffect(() => {
    if (serverSnapshots.length === 0 && open) {
      invalidateDiff()
      setOpen(false)
      setMode('summary')
    }
  }, [serverSnapshots.length, open])

  useEffect(() => {
    if (mode === 'restore' && currentDiff && !currentDiff.loading && isProduction) {
      cancelRestoreRef.current?.focus({ preventScroll: true })
    }
  }, [mode, currentDiff, isProduction])

  if (serverSnapshots.length === 0 || !activeSnapshot) return null

  const computeRestoreDiff = async (snapshot: SuspendSnapshot, clearFiltersFirst = false) => {
    const seq = ++diffSeqRef.current
    diffAbortRef.current?.abort()
    const abort = new AbortController()
    diffAbortRef.current = abort
    setMode('restore')
    setDiffState({ snapshotId: snapshot.id, loading: true })
    try {
      if (clearFiltersFirst) {
        const ready = await service.clearFiltersAndWaitUnfiltered(documentId, abort.signal)
        if (diffSeqRef.current !== seq || abort.signal.aborted) return
        if (!ready) {
          setDiffState({ snapshotId: snapshot.id, loading: false, error: 'Could not receive an unfiltered live job refresh. Check the connection and try again.' })
          return
        }
      }
      const liveRead = await service.readAllLiveJobs(documentId)
      if (diffSeqRef.current !== seq || abort.signal.aborted) return
      if (!liveRead) {
        setDiffState({ snapshotId: snapshot.id, loading: false, error: 'Live job list is not available yet. Wait for the next refresh and try again.' })
        return
      }
      const diff = diffSuspendSnapshot(snapshot, liveRead.jobs)
      setDiffState({ snapshotId: snapshot.id, loading: false, diff, filtered: liveRead.filtered, truncated: liveRead.truncated })
    } catch (error) {
      if (diffSeqRef.current !== seq || abort.signal.aborted) return
      setDiffState({ snapshotId: snapshot.id, loading: false, error: error instanceof Error ? error.message : 'Could not read live jobs to diff snapshot.' })
    } finally {
      if (diffAbortRef.current === abort) diffAbortRef.current = undefined
    }
  }

  const runRestore = async () => {
    if (!currentDiff?.diff || busy) return
    const targetSnapshot = activeSnapshot
    const diff = currentDiff.diff
    const truncated = !!currentDiff.truncated
    setBusy(true)
    try {
      const result = await service.restoreSnapshot(documentId, targetSnapshot, diff, { truncated })
      if (result.error) {
        workbench.notifications.notify({ severity: 'error', message: result.error })
      } else if (result.failedCount > 0 || result.skippedCount > 0 || result.remainingSnapshot) {
        const parts: string[] = [`Restored ${result.restoredCount} ${plural(result.restoredCount, 'job')}`]
        if (result.failedCount > 0) parts.push(`${result.failedCount} failed`)
        if (result.skippedCount > 0) parts.push(`${result.skippedCount} not sent`)
        if (result.remainingSnapshot) parts.push(`${result.remainingSnapshot.originallyEnabledJobIds.length} remaining in snapshot "${targetSnapshot.label}"`)
        workbench.notifications.notify({ severity: 'warning', message: `${parts.join('; ')}.` })
      } else if (diff.toRestore.length === 0) {
        workbench.notifications.notify({ severity: 'info', message: `Snapshot "${targetSnapshot.label}" cleared (${formatRestoreDiffSummary(diff)}).` })
      } else {
        workbench.notifications.notify({
          severity: 'info',
          message: `Restored ${result.restoredCount} ${plural(result.restoredCount, 'job')} from "${targetSnapshot.label}".`
        })
      }
      invalidateDiff()
      setMode('summary')
      if (!result.remainingSnapshot) setOpen(false)
    } finally {
      setBusy(false)
    }
  }

  const runDismiss = async () => {
    if (busy) return
    setBusy(true)
    try {
      const removed = await workbench.suspendSnapshots.remove(activeSnapshot.id)
      if (!removed.ok) {
        workbench.notifications.notify({ severity: 'error', message: removed.error })
      } else {
        workbench.notifications.notify({ severity: 'info', message: `Dismissed maintenance snapshot "${activeSnapshot.label}".` })
        setMode('summary')
        if (serverSnapshots.length <= 1) setOpen(false)
      }
    } finally {
      setBusy(false)
    }
  }

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) {
      invalidateDiff()
      setMode('summary')
    }
  }

  return <StateChipPopover
    open={open}
    onOpenChange={handleOpenChange}
    tone="warning"
    placement="below"
    align="end"
    triggerClassName="agent-suspend-chip"
    triggerTitle={`${formatCount(suspendedCount)} ${plural(suspendedCount, 'job')} suspended in ${serverSnapshots.length} maintenance ${plural(serverSnapshots.length, 'snapshot')}`}
    triggerAriaLabel={`Suspended (${suspendedCount}) maintenance snapshots`}
    popoverClassName="agent-suspend-popover"
    popoverAriaLabel="Maintenance suspend snapshot"
    autoFocusOnKeyboard
    triggerContent={<><Icon name="warning" /><span>Suspended ({formatCount(suspendedCount)})</span></>}
  >
    <div className="agent-suspend-pop-head">
      <Icon name="warning" className="state-chip-popover-icon" />
      <div className="agent-suspend-pop-title">
        <strong>{activeSnapshot.label}</strong>
        <span>{formatSnapshotTime(activeSnapshot.createdAt)}</span>
      </div>
    </div>

    {serverSnapshots.length > 1 && <div className="agent-suspend-pop-switcher" role="group" aria-label="Snapshots on this server">
      {serverSnapshots.map(item => (
        <button key={item.id} type="button" className="agent-suspend-pick" aria-pressed={item.id === activeSnapshot.id}
          onClick={() => { setSelectedId(item.id); setMode('summary'); invalidateDiff() }}>
          {item.label} ({item.originallyEnabledJobIds.length})
        </button>
      ))}
    </div>}

    {mode === 'summary' && <>
      <p className="agent-suspend-pop-summary">
        <strong>{formatCount(activeSnapshot.originallyEnabledJobIds.length)}</strong> {plural(activeSnapshot.originallyEnabledJobIds.length, 'job')} suspended
        {activeSnapshot.alreadyDisabledJobIds.length > 0 && <> · <strong>{formatCount(activeSnapshot.alreadyDisabledJobIds.length)}</strong> already disabled (untouched)</>}
      </p>
      <div className="agent-suspend-pop-actions">
        <button type="button" className="primary" disabled={!live || busy} title={live ? 'Diff live server state and restore suspended jobs' : 'Connect to the server first'}
          onClick={() => void computeRestoreDiff(activeSnapshot)}>
          Restore Jobs…
        </button>
        <button type="button" disabled={busy} onClick={() => setMode('inspect')}>Inspect Snapshot</button>
        <button type="button" disabled={busy} onClick={() => setMode('dismiss')}>Dismiss</button>
      </div>
    </>}

    {mode === 'inspect' && <div className="agent-suspend-inspect">
      <div className="agent-suspend-list-block">
        <div className="agent-suspend-list-title">Suspended ({activeSnapshot.originallyEnabledJobIds.length})</div>
        <ul>
          {activeSnapshot.originallyEnabledJobIds.map(id => (
            <li key={id} title={id}>{activeSnapshot.jobNames?.[id] ?? id}</li>
          ))}
        </ul>
      </div>
      {activeSnapshot.alreadyDisabledJobIds.length > 0 && <div className="agent-suspend-list-block">
        <div className="agent-suspend-list-title">Already disabled — never restored ({activeSnapshot.alreadyDisabledJobIds.length})</div>
        <ul>
          {activeSnapshot.alreadyDisabledJobIds.map(id => (
            <li key={id} title={id}>{activeSnapshot.jobNames?.[id] ?? id}</li>
          ))}
        </ul>
      </div>}
      <div className="agent-suspend-pop-actions">
        <button type="button" className="primary" disabled={!live || busy} onClick={() => void computeRestoreDiff(activeSnapshot)}>Restore Jobs…</button>
        <button type="button" onClick={() => setMode('summary')}>Back</button>
      </div>
    </div>}

    {mode === 'restore' && <div className="agent-suspend-restore">
      {currentDiff?.loading && <p className="agent-suspend-pop-summary" role="status">Checking live job state…</p>}
      {currentDiff?.error && <p className="agent-suspend-pop-error" role="alert">{currentDiff.error}</p>}
      {currentDiff?.diff && <>
        {currentDiff.filtered && <div className="agent-suspend-pop-warn">
          <span>Filters are active in Job Activity Monitor — filtered-out jobs appear as deleted until filters are cleared.</span>
          <button type="button" onClick={() => void computeRestoreDiff(activeSnapshot, true)}>Clear filters &amp; re-check</button>
        </div>}
        {currentDiff.truncated && <p className="agent-suspend-pop-warn">This server has more than 5,000 jobs; unlisted jobs will remain in the snapshot rather than being marked deleted.</p>}
        <dl className="agent-suspend-diff-counts">
          <div><dt>To restore (enable)</dt><dd>{formatCount(currentDiff.diff.toRestore.length)}</dd></div>
          <div><dt>Already enabled</dt><dd>{formatCount(currentDiff.diff.alreadyEnabled.length)}</dd></div>
          <div><dt>{currentDiff.truncated ? 'Unlisted (retained)' : 'Deleted'}</dt><dd>{formatCount(currentDiff.diff.deleted.length)}</dd></div>
          <div><dt>Staying disabled</dt><dd>{formatCount(currentDiff.diff.stayingDisabled.length)}</dd></div>
        </dl>
        {isProduction && currentDiff.diff.toRestore.length > 0 && <p className="agent-suspend-prod-warn" role="note">
          <Icon name="warning" /><strong>Production server:</strong> confirm before enabling {formatCount(currentDiff.diff.toRestore.length)} {plural(currentDiff.diff.toRestore.length, 'job')}.
        </p>}
        <div className="agent-suspend-pop-actions">
          <button ref={cancelRestoreRef} type="button" disabled={busy} onClick={() => { invalidateDiff(); setMode('summary') }}>Cancel</button>
          <button type="button" className="primary" disabled={busy || !live || !!currentDiff.filtered}
            onClick={() => void runRestore()}>
            {busy ? 'Restoring…' : currentDiff.diff.toRestore.length > 0
              ? `Restore ${formatCount(currentDiff.diff.toRestore.length)} ${plural(currentDiff.diff.toRestore.length, 'job')}`
              : currentDiff.truncated && currentDiff.diff.deleted.length > 0 ? 'Keep Unlisted in Snapshot' : 'Clear Snapshot'}
          </button>
        </div>
      </>}
      {(!currentDiff || (!currentDiff.loading && !currentDiff.diff)) && <div className="agent-suspend-pop-actions">
        <button type="button" onClick={() => { invalidateDiff(); setMode('summary') }}>Back</button>
      </div>}
    </div>}

    {mode === 'dismiss' && <div className="agent-suspend-dismiss">
      <p className="agent-suspend-pop-summary">
        Dismiss snapshot <strong>{activeSnapshot.label}</strong> without re-enabling its {formatCount(activeSnapshot.originallyEnabledJobIds.length)} {plural(activeSnapshot.originallyEnabledJobIds.length, 'job')}?
      </p>
      <div className="agent-suspend-pop-actions">
        <button type="button" disabled={busy} onClick={() => setMode('summary')}>Cancel</button>
        <button type="button" className="danger" disabled={busy} onClick={() => void runDismiss()}>
          {busy ? 'Dismissing…' : 'Dismiss Snapshot'}
        </button>
      </div>
    </div>}
  </StateChipPopover>
}

export interface SuspendJobsDialogProps {
  readonly open: boolean
  readonly serverLabel: string
  readonly isProduction: boolean
  readonly selected: readonly SelectedJob[]
  readonly onCancel: () => void
  readonly onConfirm: (label: string) => Promise<void>
}

export function SuspendJobsDialog({ open, serverLabel, isProduction, selected, onCancel, onConfirm }: SuspendJobsDialogProps) {
  const titleId = useId()
  const labelId = useId()
  const [label, setLabel] = useState('Maintenance suspend')
  const [busy, setBusy] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const plan = useMemo(() => {
    const candidates: SuspendCandidateJob[] = selected.map(job => ({ id: job.id, name: job.name, enabled: job.enabled !== false }))
    return planSuspendJobs(candidates)
  }, [selected])

  useEffect(() => {
    if (!open) return
    setLabel('Maintenance suspend')
    setBusy(false)
    // On Production servers, focus Cancel by default to prevent accidental confirmation via Enter.
    if (isProduction) cancelRef.current?.focus({ preventScroll: true })
    else inputRef.current?.focus({ preventScroll: true })
  }, [open, isProduction])

  if (!open) return null

  const canConfirm = plan.originallyEnabled.length > 0 && label.trim().length > 0 && !busy

  const submit = async () => {
    if (!canConfirm) return
    setBusy(true)
    try {
      await onConfirm(label.trim())
    } finally {
      setBusy(false)
    }
  }

  return <div className="modal-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget && !busy) onCancel() }}>
    <div className="modal agent-suspend-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.preventDefault(); onCancel() } }}>
      <div className="modal-header">
        <h2 id={titleId}>Suspend Jobs for Maintenance</h2>
      </div>
      <div className="modal-body">
        <p className="agent-suspend-modal-desc">
          Records a non-secret maintenance snapshot for <strong>{serverLabel}</strong> and disables only the currently enabled jobs so already-disabled jobs are never accidentally enabled on restore.
        </p>
        {isProduction && <p className="agent-suspend-prod-warn" role="note">
          <Icon name="warning" /><strong>Production server:</strong> disabling scheduled jobs on {serverLabel} pauses their automated runs until you restore them.
        </p>}
        <dl className="agent-suspend-diff-counts">
          <div><dt>Enabled jobs to disable</dt><dd>{formatCount(plan.originallyEnabled.length)}</dd></div>
          <div><dt>Already disabled (preserved untouched)</dt><dd>{formatCount(plan.alreadyDisabled.length)}</dd></div>
        </dl>
        {plan.originallyEnabled.length === 0 ? (
          <p className="agent-suspend-pop-error" role="status">
            {plan.alreadyDisabled.length > 0 ? 'All selected jobs are already disabled; nothing to suspend.' : 'Select at least one enabled job to suspend.'}
          </p>
        ) : (
          <label className="agent-suspend-label-field" htmlFor={labelId}>
            <span>Snapshot label</span>
            <input ref={inputRef} id={labelId} type="text" value={label} maxLength={suspendSnapshotLimits.labelChars}
              onChange={event => setLabel(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && canConfirm && !isProduction) { event.preventDefault(); void submit() } }} />
          </label>
        )}
      </div>
      <div className="modal-footer">
        <button ref={cancelRef} type="button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="primary" disabled={!canConfirm} onClick={() => void submit()}>
          {busy ? 'Suspending…' : `Suspend ${formatCount(plan.originallyEnabled.length)} ${plural(plan.originallyEnabled.length, 'job')}`}
        </button>
      </div>
    </div>
  </div>
}
