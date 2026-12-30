// 36px Object Selector Bar at the top of the docked SSIS Properties pane.
import type { ReactNode } from 'react'
import type { IconId } from '../../../../shared/icons'
import type { SsisPropertyTarget } from '../../../../shared/ssis-studio/properties'
import Icon from '../../Icon'
import { propertyTargetKey, type SsisPropertyObjectOption } from './properties-store'

export interface SsisPropertiesObjectPickerProps {
  readonly target: SsisPropertyTarget | null
  readonly targetLabel: string
  readonly targetKindLabel: string
  readonly targetIcon: IconId
  readonly options: readonly SsisPropertyObjectOption[]
  readonly onSelectOption: (target: SsisPropertyTarget) => void
  readonly actionLabel?: string
  readonly actionIcon?: IconId
  readonly actionDisabled?: boolean
  readonly actionTitle?: string
  readonly onAction?: () => void
  readonly trailing?: ReactNode
}

function indentPrefix(depth?: number): string {
  if (!depth || depth <= 0) return ''
  return `${'  '.repeat(Math.min(depth, 4))}`
}

export default function SsisPropertiesObjectPicker({
  target,
  targetLabel,
  targetKindLabel,
  targetIcon,
  options,
  onSelectOption,
  actionLabel,
  actionIcon,
  actionDisabled,
  actionTitle,
  onAction,
  trailing
}: SsisPropertiesObjectPickerProps) {
  const currentKey = target ? propertyTargetKey(target) : ''
  const current = options.find(opt => opt.key === currentKey)

  return <div className="ssis-props-picker">
    <span className="ssis-props-picker-icon" aria-hidden="true">
      <Icon name={targetIcon} />
    </span>
    <select
      className="ui-field ssis-props-picker-select"
      aria-label="Inspected SSIS object"
      title={current ? `${current.label} (${current.kindLabel})` : target ? `${targetLabel} (${targetKindLabel})` : undefined}
      value={currentKey}
      disabled={options.length === 0 && !target}
      onChange={event => {
        const picked = options.find(opt => opt.key === event.target.value)
        if (picked) onSelectOption(picked.target)
      }}
    >
      {!target && <option value="">No object selected</option>}
      {target && !current && <option value={currentKey}>
        {targetLabel} ({targetKindLabel})
      </option>}
      {options.map(opt => <option key={opt.key} value={opt.key}>
        {`${indentPrefix(opt.depth)}${opt.label} (${opt.kindLabel})`}
      </option>)}
    </select>
    {actionLabel && onAction && <button
      type="button"
      className="ui-button ssis-props-picker-action"
      data-control-variant="secondary"
      disabled={actionDisabled}
      title={actionTitle ?? actionLabel}
      onClick={onAction}
    >
      {actionIcon && <Icon name={actionIcon} />}
      <span>{actionLabel}</span>
    </button>}
    {trailing}
  </div>
}
