import type { SsisExecutionStatus } from '../../../shared/ssis-studio/execution'

/** The run state's words in the Run Bar. Its chip keeps the width of the longest, so a run moves no button beside it. */
export const runStatusLabels: Readonly<Record<SsisExecutionStatus, string>> = {
  idle: 'Idle', starting: 'Starting', paused: 'Paused', running: 'Running', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Canceled'
}
export const allRunStatusLabels: readonly string[] = Object.values(runStatusLabels)
