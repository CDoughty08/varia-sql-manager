import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface UnlockModalProps {
  readonly project: SsisProjectSummary
  readonly otherLockedCount: number
  readonly vaultAvailable: boolean
  readonly vaultReason?: 'no-keyring' | 'unknown-backend' | 'unavailable'
  readonly onUnlock: (password: string, rememberInVault: boolean, tryOtherLocked: boolean) => Promise<void>
  readonly onUnloadInstead: () => Promise<void>
  readonly onClose: () => void
}

function vaultUnavailableHint(reason?: 'no-keyring' | 'unknown-backend' | 'unavailable'): string {
  if (reason === 'no-keyring') return 'OS encrypted credential storage is unavailable because no desktop keyring is active.'
  if (reason === 'unknown-backend') return 'OS encrypted credential storage is unavailable because the keyring backend is unrecognized.'
  return 'OS encrypted credential storage is unavailable in this session; password will remain in memory only.'
}

function unlockErrorText(err: unknown): string {
  if (err instanceof Error && (err as { code?: unknown }).code === 'SSIS_INVALID_PASSWORD') return 'That password did not unlock the project. Check it and try again.'
  return err instanceof Error ? err.message : 'The project password could not be verified.'
}

/**
 * Modal dialog to unlock a password-encrypted SSIS project (`EncryptSensitiveWithPassword` / `EncryptAllWithPassword`).
 * Plaintext password lives only in this component's local state until submitted over main-only vault/unlock IPC, then cleared.
 */
export default function UnlockModal({
  project,
  otherLockedCount,
  vaultAvailable,
  vaultReason,
  onUnlock,
  onUnloadInstead,
  onClose
}: UnlockModalProps) {
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [rememberInVault, setRememberInVault] = useState(vaultAvailable)
  const [tryOtherLocked, setTryOtherLocked] = useState(otherLockedCount > 0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const formRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null)
  const setPasswordInput = useCallback((el: HTMLInputElement | null) => {
    inputRef.current = el
    setInputEl(el)
  }, [])
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    inputEl?.focus()
  }, [inputEl])

  const close = () => {
    setPassword('')
    onClose()
    returnFocusTo(returnFocus)
  }

  const submit = async () => {
    if (busy) return
    if (!password) {
      setError('Enter the project encryption password.')
      inputRef.current?.focus()
      return
    }
    setBusy(true)
    setError('')
    try {
      await onUnlock(password, vaultAvailable && rememberInVault, otherLockedCount > 0 && tryOtherLocked)
      if (!aliveRef.current) return
      setPassword('')
      close()
    } catch (err) {
      if (!aliveRef.current) return
      setError(unlockErrorText(err))
      setBusy(false)
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }

  const unloadInstead = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onUnloadInstead()
      if (!aliveRef.current) return
      close()
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Could not unload project.')
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !busy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return <DialogWindow kind="ssisUnlock" title="Unlock Encrypted SSIS Project" onClose={() => { if (!busy) close() }}>
    <form
      ref={formRef}
      className="connection-modal ssis-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-unlock-title"
      aria-describedby="ssis-unlock-desc"
      noValidate
      onSubmit={event => { event.preventDefault(); void submit() }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-unlock-title"
        title="Unlock Encrypted SSIS Project"
        icon="lock"
        closeLabel="Close Unlock Project"
        disabled={busy}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-unlock-desc">
          <strong>{project.name}</strong> uses <code>{project.protectionLevel}</code>. Enter the project password to decrypt sensitive parameters, connection credentials, and packages for this session.
        </p>

        <div className="ssis-form-field">
          <label htmlFor="ssis-unlock-password">Project password</label>
          <div className="ssis-password-row">
            <input
              ref={setPasswordInput}
              id="ssis-unlock-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              // Read-only, not disabled: a disabled field drops the focus, and a failed try must land back in it.
              readOnly={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'ssis-unlock-error' : undefined}
              autoComplete="off"
              spellCheck={false}
              placeholder="Enter project encryption password"
              onChange={event => { setPassword(event.target.value); setError('') }}
            />
            <button
              type="button"
              className="ui-button ssis-password-toggle"
              data-control-variant="secondary"
              aria-pressed={showPassword}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              disabled={busy}
              onClick={() => setShowPassword(value => !value)}
            >
              <Icon name="eye" />
              <span>{showPassword ? 'Hide' : 'Show'}</span>
            </button>
          </div>
        </div>

        <label className="ssis-checkbox-row">
          <input
            type="checkbox"
            checked={vaultAvailable && rememberInVault}
            disabled={busy || !vaultAvailable}
            onChange={event => setRememberInVault(event.target.checked)}
          />
          <span>
            Remember in Varia encrypted storage (OS credential store)
          </span>
        </label>
        {!vaultAvailable && <p className="field-note ssis-vault-hint">{vaultUnavailableHint(vaultReason)}</p>}

        {otherLockedCount > 0 && <label className="ssis-checkbox-row">
          <input
            type="checkbox"
            checked={tryOtherLocked}
            disabled={busy}
            onChange={event => setTryOtherLocked(event.target.checked)}
          />
          <span>
            Also try this password on {otherLockedCount} other locked {otherLockedCount === 1 ? 'project' : 'projects'}
          </span>
        </label>}

        {error && <p id="ssis-unlock-error" className="connect-error" role="alert">{error}</p>}
      </div>

      <DialogFooter
        leading={<button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void unloadInstead()}>Unload Project Instead</button>}
        trailing={<>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>Cancel</button>
          <button className="ui-button primary" type="submit" disabled={busy || !password}>
            {busy ? 'Unlocking…' : 'Unlock Project'}
          </button>
        </>}
      />
    </form>
  </DialogWindow>
}
