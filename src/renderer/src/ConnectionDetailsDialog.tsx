import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { changedConnectionDetails, connectionDetailLabels, connectionDetailsConfirmation as copy, type ConnectionDetails } from '../../shared/connection-targets'
import { connectionPresets } from '../../shared/theme/connection-colors'
import { useConnectionAccent } from './core/WorkbenchContext'
import { focusToReturn, returnFocusTo } from './core/focus'
import { trapFocus } from './trap-focus'
import DialogFooter from './kit/DialogFooter'

interface Props {
  readonly current: ConnectionDetails
  readonly selected: ConnectionDetails
  readonly server: string
  readonly database: string
  readonly account?: string
  readonly notice?: string
  onChoose(choice: 'selected' | 'current' | 'cancel'): void
}
const label = (field: Exclude<keyof ConnectionDetails, 'color'>, value: string | boolean | undefined) => field === 'readOnly'
  ? value ? 'Read-only' : 'Read-write'
  : field === 'autoReconnect'
    ? value === 'on' ? 'On' : value === 'off' ? 'Off' : 'Use global default'
    : (typeof value === 'string' && value) || 'None'
/** The color as Connect offers it: its swatch and preset name, and the code only for a custom color. */
function ColorDetail({ color }: { readonly color: string | undefined }) {
  const accent = useConnectionAccent(color)
  const name = color ? connectionPresets.find(preset => preset.stored === color.toLowerCase())?.label ?? color : 'Default'
  return <span className="connection-details-color"><span className="connection-swatch" style={{ backgroundColor: accent ?? 'var(--varia-connection-default)' }} aria-hidden="true" />{name}</span>
}

export default function ConnectionDetailsDialog({ current, selected, server, database, account, notice, onChoose }: Props) {
  const dialog = useRef<HTMLDivElement>(null), [returnFocus] = useState(focusToReturn)
  useEffect(() => { dialog.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [])
  const shown = (field: keyof ConnectionDetails, details: ConnectionDetails) => field === 'color' ? <ColorDetail color={details.color} /> : label(field, details[field])
  const choose = (choice: 'selected' | 'current' | 'cancel') => { flushSync(() => onChoose(choice)); returnFocusTo(returnFocus) }
  return <div className="modal-backdrop"><div ref={dialog} className="connection-modal connection-details-dialog" role="dialog" aria-modal="true" aria-labelledby="connection-details-title" aria-describedby="connection-details-effects" tabIndex={-1} onKeyDown={event => {
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); choose('cancel') }
  }}>
    <div className="connection-heading"><h2 id="connection-details-title">{copy.title}</h2></div>
    <div className="connection-scroll">
      <p>{server} · {database || 'Default database'}{account ? ` · ${account}` : ''}</p>
      <table><thead><tr><th scope="col">Detail</th><th scope="col">Current</th><th scope="col">Selected</th></tr></thead><tbody>{changedConnectionDetails(current, selected).map(field => <tr key={field}><th scope="row">{connectionDetailLabels[field]}</th><td>{shown(field, current)}</td><td>{shown(field, selected)}</td></tr>)}</tbody></table>
      <p id="connection-details-effects" className="field-note">Name, color and environment appear on this Explorer connection and its attached query badges. Startup reconnect controls future automatic reconnect; an explicit Disconnect stays respected. Your SQL sessions stay open.</p>
      {notice && <p className="field-note" role="status">{notice}</p>}
    </div>
    <DialogFooter wrap trailing={<>
      <button className="primary" onClick={() => choose('selected')}>{copy.useSelected}</button>
      <button onClick={() => choose('current')}>{copy.keepCurrent}</button>
      <button onClick={() => choose('cancel')}>{copy.cancel}</button>
    </>} />
  </div></div>
}
