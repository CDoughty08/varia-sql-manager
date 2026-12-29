import { connectionPickerCheck, connectionPickerColor } from '../../../shared/theme/connection-colors'
import type { ResolvedTheme } from '../../../shared/theme/types'
import Icon from '../Icon'

interface Props {
  readonly id: string
  readonly label: string
  readonly title?: string
  readonly stored: string | undefined
  readonly active: ResolvedTheme
  readonly disabled: boolean
  readonly onChange: (value: string) => void
}

/** The native picker also previews the current preset, but only a custom color gets a check. */
export default function CustomConnectionColor({ id, label, title = label, stored, active, disabled, onChange }: Props) {
  const check = connectionPickerCheck(stored)
  return <span className="custom-connection-color" style={{ color: check }}>
    <input id={id} className="ui-field connect-color-picker" type="color" aria-label={check ? `${label}, selected` : label}
      title={title} disabled={disabled} value={connectionPickerColor(stored, active)} onChange={event => onChange(event.target.value)} />
    {check && <Icon name="check" />}
  </span>
}
