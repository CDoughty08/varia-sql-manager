// Capture Buffer Pool Snapshot's confirm (docs/activity-monitor.md, TempDB & Memory): what the scan costs, before it runs. It
// lies over the monitor like Kill Process's, so the pane keeps what it shows; Cancel has focus.
import { useId } from 'react'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import { bufferPoolConfirmDetail } from './panes/TempDbMemoryPane'

export function BufferPoolConfirm({ monitorId }: { readonly monitorId: string }) {
  const { activity } = useWorkbench()
  const megabytes = useServiceSelector(activity.facts, snapshot => snapshot.byMonitor[monitorId]?.status?.bufferPoolMb)
  const detail = useId()
  return <SubDialog title="Capture Buffer Pool Snapshot" okLabel="Capture Buffer Pool Snapshot" alert describedBy={detail}
    onOk={() => { void activity.captureBufferPoolSnapshot(monitorId) }} onCancel={() => activity.cancelBufferPoolConfirm(monitorId)}>
    <p id={detail}>{bufferPoolConfirmDetail(typeof megabytes === 'number' ? megabytes : undefined)}</p>
  </SubDialog>
}
