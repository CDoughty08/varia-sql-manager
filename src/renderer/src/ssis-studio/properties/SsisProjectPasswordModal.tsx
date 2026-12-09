// Write-only password prompt when upgrading an SSIS project's ProtectionLevel to a password-encrypted mode.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
import Icon from '../../Icon'

export interface SsisProjectPasswordModalProps {
  readonly open: boolean
  readonly projectName: string
  readonly nextProtectionLevel: SsisProtectionLevel
  readonly packageCount: number
  readonly connectionCount: number
  readonly vaultAvailable: boolean
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (result: { readonly password: string; readonly rememberInVault: boolean }) => void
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
  onSubmit,
  onCancel
}: SsisProjectPasswordModalProps) {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [rememberInVault, setRememberInVault] = useState(false)
  const [localError, setLocalError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setPassword('')
      setConfirm('')
      setRememberInVault(false)
      setLocalError('')
      return
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  if (!open) return null

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (!password) {
      setLocalError('Enter an encryption password.')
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
    onSubmit({ password: submitted, rememberInVault: remember })
  }

  const displayError = localError || error

  return <div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={event => { if (event.target === event.currentTarget && !busy) onCancel() }}
    onKeyDown={event => { if (event.key === 'Escape' && !busy) onCancel() }}
  >
    <div
      className="modal-card ssis-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-proj-pwd-title"
    >
      <div className="modal-header">
        <div className="modal-title-row">
          <Icon name="lock" />
          <h2 id="ssis-proj-pwd-title">Set Project Encryption Password</h2>
        </div>
        <button type="button" className="ui-button icon-button" aria-label="Close dialog" disabled={busy} onClick={onCancel}>
          <Icon name="close" />
        </button>
      </div>
      <form className="ssis-modal-body" onSubmit={handleSubmit}>
        <p className="ssis-modal-intro">
          Changing <strong>{projectName}</strong> to <code>{nextProtectionLevel}</code> will re-encrypt and update the project,
          {' '}{packageCount} {packageCount === 1 ? 'package' : 'packages'}, and {connectionCount} {connectionCount === 1 ? 'connection manager' : 'connection managers'} atomically.
        </p>
        <label className="ssis-field">
          <span className="ssis-field-label">Encryption password</span>
          <input
            ref={inputRef}
            type="password"
            className="ui-input"
            autoComplete="new-password"
            value={password}
            disabled={busy}
            onChange={event => {
              setPassword(event.target.value)
              if (localError) setLocalError('')
            }}
          />
        </label>
        <label className="ssis-field">
          <span className="ssis-field-label">Confirm password</span>
          <input
            type="password"
            className="ui-input"
            autoComplete="new-password"
            value={confirm}
            disabled={busy}
            onChange={event => {
              setConfirm(event.target.value)
              if (localError) setLocalError('')
            }}
          />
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
              ? 'Remember password in Varia OS-encrypted Vault'
              : 'OS-encrypted Vault unavailable on this system (session memory only)'}
          </span>
        </label>
        {displayError && <p className="ssis-field-error" role="alert">{displayError}</p>}
        <div className="modal-actions">
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="ui-button primary" disabled={busy}>
            <Icon name="lock" />
            <span>{busy ? 'Encrypting…' : 'Encrypt & Save'}</span>
          </button>
        </div>
      </form>
    </div>
  </div>
}
