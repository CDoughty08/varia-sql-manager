import { useState } from 'react'
import Icon from '../../Icon'
import StateChipPopover from '../../kit/StateChipPopover'
import type { EnvMatrixQueuedCellSync } from './EnvMatrixSessionStore'

export default function UnavailableSyncs({ items, onRemove, onFocusLost }: {
  readonly items: readonly EnvMatrixQueuedCellSync[]
  readonly onRemove: (key: string) => void
  readonly onFocusLost: () => void
}) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} placement="below" tone="warning" buttonDialog
    triggerAriaLabel={`Unavailable (${items.length})`} triggerTitle="Show unavailable syncs"
    triggerContent={<><Icon name="warning" /><span><span data-overflow-label="1">Unavailable </span>({items.length})</span></>}
    popoverAriaLabel="Unavailable syncs" onFocusLost={onFocusLost}>
    {dismiss => <>
      <strong>Unavailable syncs</strong>
      <p>These entries are excluded from scripts and Apply. Their drafts were cleared. Select the cells again after they return.</p>
      <ul className="ssis-env-op-list">
        {items.map(({ key, row, cell }) => <li key={key} className="ssis-env-op-item">
          <span className="ssis-cell-mono">{cell.serverLabel} · {cell.folderName}/{cell.environmentName} · {cell.projectName}{row.objectType === 30 ? ` / ${row.objectName}` : ''} · {row.parameterName}</span>
          <button type="button" className="ui-button" data-control-variant="secondary"
            aria-label={`Remove ${row.parameterName} on ${cell.serverLabel} ${cell.environmentName} from queue`}
            aria-description={`${cell.folderName}/${cell.environmentName}, ${cell.projectName}${row.objectType === 30 ? ' / ' + row.objectName : ''}`}
            onClick={() => { dismiss(); onRemove(key) }}>Remove</button>
        </li>)}
      </ul>
    </>}
  </StateChipPopover>
}
