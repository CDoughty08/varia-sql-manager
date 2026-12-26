import { ssisRunStatusLabels, type SsisExecutionStatus, type SsisNodeExecutionStatus } from '../../../shared/ssis-studio/execution'
import type { IconId } from '../../../shared/icons'

/** The Run Bar's chip keeps the width of the longest word, so a run moves no button beside it. */
export const allRunStatusLabels: readonly string[] = Object.values(ssisRunStatusLabels)

/** A task's badge on the canvas. Success is a check mark and OK: the whole word would leave no room for the task's name. */
export const canvasStatusLabels: Readonly<Record<SsisNodeExecutionStatus, string>> = {
  pending: '', running: ssisRunStatusLabels.running, succeeded: 'OK', failed: ssisRunStatusLabels.failed, skipped: 'Skipped', cancelled: ssisRunStatusLabels.cancelled
}

export interface RunStatusChip { readonly label: string; readonly tone: string; readonly icon: IconId; readonly spin?: boolean }

const chipLooks: Readonly<Record<SsisExecutionStatus, Omit<RunStatusChip, 'label'>>> = {
  idle: { tone: 'neutral', icon: 'circle-outline' },
  starting: { tone: 'info', icon: 'loading', spin: true },
  paused: { tone: 'warn', icon: 'debug-pause' },
  running: { tone: 'accent', icon: 'loading', spin: true },
  succeeded: { tone: 'ok', icon: 'pass' },
  failed: { tone: 'err', icon: 'error' },
  cancelled: { tone: 'neutral', icon: 'circle-slash' }
}

export const runStatusChip = (status: SsisExecutionStatus): RunStatusChip => ({ label: ssisRunStatusLabels[status], ...chipLooks[status] })
