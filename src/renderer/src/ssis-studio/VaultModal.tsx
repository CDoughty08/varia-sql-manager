import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { SsisVaultListResult } from '../../../shared/ssis-studio/contracts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface VaultModalProps {
  readonly vault: SsisVaultListResult
  readonly busy: boolean
  readonly onForget: (entryId: string) => Promise<void>
  readonly onForgetAll: () => Promise<void>
  readonly onClose: () => void
}

function formatSavedAt(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * Manages OS-encrypted SSIS project passwords. Displays metadata only — plaintext passwords and
 * ciphertexts never leave the main process.
 */
export default function VaultModal({ vault, busy, onForget, onForgetAll, onClose }: VaultModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [localError, setLocalError] = useState('')
  const [confirmForgetAll, setConfirmForgetAll] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const [closeBtnEl, setCloseBtnEl] = useState<HTMLButtonElement | null>(null)

  useEffect(() => {
    closeBtnEl?.focus()
  }, [closeBtnEl])

  const close = () => {
    onClose()
    returnFocusTo(returnFocus)
  }

  const runAction = async (fn: () => Promise<void>) => {
    setLocalError('')
    try {
      await fn()
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Vault operation failed.')
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !busy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return <DialogWindow kind="ssisVault" title="Saved SSIS Project Passwords" onClose={() => { if (!busy) close() }}>
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal ssis-vault-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-vault-title"
      aria-describedby="ssis-vault-desc"
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-vault-title"
        title="Saved SSIS Project Passwords"
        icon="key"
        closeLabel="Close Saved SSIS Project Passwords"
        disabled={busy}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-vault-desc">
          Passwords are encrypted with your operating system credential store and sealed to each project&apos;s canonical path and GUID. Passwords are never written to project files or exposed to the UI.
        </p>

        <div className={`ssis-vault-status ${vault.available ? 'is-ok' : 'is-warn'}`}>
          <Icon name={vault.available ? 'workspace-trusted' : 'warning'} />
          <span>
            {vault.available
              ? 'OS encrypted credential storage is active.'
              : vault.reason === 'no-keyring'
                ? 'OS credential storage is unavailable (no keyring active).'
                : 'OS credential storage is unavailable in this session.'}
          </span>
        </div>

        {vault.warning && <p className="ssis-inline-warning" role="status">{vault.warning}</p>}
        {localError && <p className="connect-error" role="alert">{localError}</p>}

        {vault.entries.length === 0 ? <div className="ssis-vault-empty">
          <Icon name="lock" />
          <div>
            <strong>No saved project passwords</strong>
            <span>Unlock an encrypted SSIS project with &ldquo;Remember in Varia encrypted storage&rdquo; checked to auto-unlock it next time.</span>
          </div>
        </div> : <div className="ssis-vault-list" role="list" aria-label="Saved project passwords">
          {vault.entries.map(entry => <div key={entry.id} className="ssis-vault-row" role="listitem">
            <span className="ssis-vault-row-icon" aria-hidden="true"><Icon name="key" /></span>
            <div className="ssis-vault-row-copy">
              <strong className="ssis-vault-row-name">{entry.projectName}</strong>
              <span className="ssis-vault-row-meta">
                <code>{entry.projectKey}</code>
                <span>Saved {formatSavedAt(entry.savedAt)}</span>
              </span>
            </div>
            <button
              type="button"
              className="ui-button ssis-vault-forget"
              data-control-variant="secondary"
              disabled={busy}
              onClick={() => void runAction(() => onForget(entry.id))}
            >
              <Icon name="trash" />
              <span>Forget &amp; Lock</span>
            </button>
          </div>)}
        </div>}
      </div>

      <DialogFooter
        leading={confirmForgetAll ? <div className="ssis-vault-confirm-all" role="group" aria-label="Confirm forget all saved passwords">
          <span className="ssis-vault-confirm-label">Forget all {vault.entries.length} saved passwords?</span>
          <button
            type="button"
            className="ui-button ssis-cm-danger-btn"
            disabled={busy}
            onClick={() => { setConfirmForgetAll(false); void runAction(onForgetAll) }}
          >
            Confirm Forget All
          </button>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy}
            onClick={() => setConfirmForgetAll(false)}
          >
            Cancel
          </button>
        </div> : <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={busy || vault.entries.length === 0}
          onClick={() => setConfirmForgetAll(true)}
        >
          Forget All
        </button>}
        trailing={<button ref={setCloseBtnEl} className="ui-button primary" type="button" disabled={busy} onClick={close}>Close</button>}
      />
    </div>
  </DialogWindow>
}
