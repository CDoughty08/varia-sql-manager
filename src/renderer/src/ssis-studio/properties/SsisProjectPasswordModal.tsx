// Write-only password prompt when upgrading an unencrypted SSIS project's ProtectionLevel to a password-encrypted mode.
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ssisStudioLimits, type SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import DialogFooter from '../../kit/DialogFooter'
import { isBackdropPress } from '../../kit/backdrop'
import Icon from '../../Icon'
import { trapFocus } from '../../trap-focus'

export interface SsisProjectPasswordModalProps {
  readonly open: boolean
  readonly projectName: string
  readonly nextProtectionLevel: SsisProtectionLevel
  readonly packageCount: number
  readonly connectionCount: number
  readonly vaultAvailable: boolean
  readonly busy: boolean
  readonly error: string
  readonly portalContainer?: HTMLElement | null
  readonly onSubmit: (result: { readonly password: string; readonly rememberInVault: boolean; readonly includeSessionPasswords: boolean }) => void
  readonly onCancel: () => void
}

export default function SsisProjectPasswordModal({
  open,
  projectName,
  nextProtectionLevel,
  packageCount,
  connectionCount,
  vaultAvailable,
  busy,
  error,
  portalContainer,
  onSubmit,
  onCancel
}: SsisProjectPasswordModalProps) {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [rememberInVault, setRememberInVault] = useState(false)
  const [includeSessionPasswords, setIncludeSessionPasswords] = useState(false)
  const [localError, setLocalError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  const returnFocusRef = useRef<HTMLElement | null>(null)
  // Submitting disables the focused field, so focus leaves it (the dialog itself takes it, through tabIndex -1); give it
  // back to the field when busy clears, after a failed submit.
  const formRef = useRef<HTMLFormElement | null>(null)
  useEffect(() => {
    if (busy) return
    const form = formRef.current, active = form?.ownerDocument.activeElement
    if (form && (active === form || active === form.ownerDocument.body)) inputRef.current?.focus()
  }, [busy])

  useEffect(() => {
    if (!open) {
      setPassword('')
      setConfirm('')
      setRememberInVault(false)
      setIncludeSessionPasswords(false)
      setLocalError('')
      const target = returnFocusRef.current
      returnFocusRef.current = null
      if (target) returnFocusTo(target)
      return
    }
    returnFocusRef.current = focusToReturn()
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  if (!open) return null

  const handleClose = () => {
    if (busy) return
    setPassword('')
    setConfirm('')
    setLocalError('')
    onCancel()
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (!password) {
      setLocalError('Enter an encryption password.')
      inputRef.current?.focus()
      return
    }
    if (password.length > ssisStudioLimits.maxPasswordChars) {
      setLocalError(`Password cannot exceed ${ssisStudioLimits.maxPasswordChars} characters.`)
      inputRef.current?.focus()
      return
    }
    if (password.includes('\0')) {
      setLocalError('Password contains an invalid NUL character.')
      inputRef.current?.focus()
      return
    }
    if (password !== confirm) {
      setLocalError('Passwords do not match.')
      return
    }
    setLocalError('')
    const submitted = password
    const remember = vaultAvailable && rememberInVault
    setPassword('')
    setConfirm('')
    onSubmit({ password: submitted, rememberInVault: remember, includeSessionPasswords })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      handleClose()
      return
    }
    trapFocus(event)
  }

  const displayError = localError || error
  const portalHost = portalContainer ?? returnFocusRef.current?.ownerDocument?.body ?? document.body

  return createPortal(<div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={event => { if (isBackdropPress(event) && !busy) handleClose() }}
    onKeyDown={handleKeyDown}
  >
    <form
      ref={formRef}
      className="connection-modal ssis-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-proj-pwd-title"
      aria-describedby={`${fieldId}-note`}
      tabIndex={-1}
      onSubmit={handleSubmit}
    >
      <div className="connection-heading">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name="lock" /></span>
          <h2 id="ssis-proj-pwd-title">Set Project Encryption Password</h2>
        </div>
        <button type="button" className="ui-button icon-button" aria-label="Close Dialog" disabled={busy} onClick={handleClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="connection-scroll ssis-modal-body">
        <p id={`${fieldId}-note`} className="field-note">
          Changing <strong>{projectName}</strong> to <code>{nextProtectionLevel}</code> will re-encrypt and update the project,
          {' '}{packageCount} {packageCount === 1 ? 'package' : 'packages'}, and {connectionCount} {connectionCount === 1 ? 'connection manager' : 'connection managers'} atomically.
        </p>
        <div className="ssis-form-field">
          <label htmlFor={`${fieldId}-password`}>Encryption Password</label>
          <input
            id={`${fieldId}-password`}
            ref={inputRef}
            type="password"
            autoComplete="new-password"
            maxLength={ssisStudioLimits.maxPasswordChars}
            value={password}
            disabled={busy}
            onChange={event => {
              setPassword(event.target.value)
              if (localError) setLocalError('')
            }}
          />
        </div>
        <div className="ssis-form-field">
          <label htmlFor={`${fieldId}-confirm`}>Confirm Password</label>
          <input
            id={`${fieldId}-confirm`}
            type="password"
            autoComplete="new-password"
            maxLength={ssisStudioLimits.maxPasswordChars}
            value={confirm}
            disabled={busy}
            onChange={event => {
              setConfirm(event.target.value)
              if (localError) setLocalError('')
            }}
          />
        </div>
        <label className="ssis-checkbox-row">
          <input
            type="checkbox"
            checked={includeSessionPasswords}
            disabled={busy}
            onChange={event => setIncludeSessionPasswords(event.target.checked)}
          />
          <span>Encrypt and save connection passwords entered this session</span>
        </label>
        <label className="ssis-checkbox-row">
          <input
            type="checkbox"
            checked={vaultAvailable && rememberInVault}
            disabled={busy || !vaultAvailable}
            onChange={event => setRememberInVault(event.target.checked)}
          />
          <span>
            {vaultAvailable
              ? 'Remember password in Varia OS-encrypted vault'
              : 'OS-encrypted vault unavailable on this system (session memory only)'}
          </span>
        </label>
        {displayError && <p className="connect-error" role="alert">{displayError}</p>}
      </div>
      <DialogFooter trailing={<>
        <button type="submit" className="ui-button primary" disabled={busy}>
          <Icon name="lock" />
          <span>{busy ? 'Encrypting…' : 'Encrypt & Save'}</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={handleClose}>
          Cancel
        </button>
      </>} />
    </form>
  </div>, portalHost)
}
