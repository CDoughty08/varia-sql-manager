import type { IconId } from '../../../../shared/icons.ts'
import type { StatusTone } from '../../../../shared/theme/tones.ts'
import StatusPill from '../../kit/StatusPill'
import { stepIcons } from '../../kit/StepList'

export interface RunStatusChip { readonly tone: StatusTone; readonly icon?: IconId; readonly label: string }

/** How each state of a run looks in the Status column of an object dialog's grid. */
export const runStatusChips = {
  Loading: { tone: 'running', label: 'Loading' },
  'In progress': { tone: 'running', label: 'In progress' },
  Success: { tone: 'success', label: 'Success' },
  Error: { tone: 'critical', label: 'Error' },
  Unknown: { tone: 'warning', label: 'Unknown' },
  Disconnected: { tone: 'neutral', label: 'Disconnected' },
  Stopped: { tone: 'warning', icon: stepIcons.cancelled, label: 'Stopped' },
  'Rolled Back': { tone: 'neutral', icon: 'discard', label: 'Rolled Back' }
} as const satisfies Readonly<Record<string, RunStatusChip>>
export type RunStatusWord = keyof typeof runStatusChips

/** A grid row's Status: nothing until its run starts. */
export default function RunStatus({ status }: { readonly status: RunStatusWord | '' | undefined }) {
  return status ? <StatusPill {...runStatusChips[status]} size="small" /> : null
}
