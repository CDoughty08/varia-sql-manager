import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { focusToReturn, returnFocusTo } from '../core/focus'
import DialogFooter from '../kit/DialogFooter'
import { isBackdropPress } from '../kit/backdrop'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

export interface PackageNameModalProps {
  readonly open: boolean
  readonly mode: 'create' | 'rename'
  readonly projectName: string
  readonly initialName: string
  readonly busy: boolean
  readonly error: string
  readonly onSubmit: (name: string) => void
  /** The typed name changed, so `error` no longer describes it. */
  readonly onNameChange?: () => void
  readonly onClose: () => void
}

const invalidChars = /[\\/:*?"<>|\u0000-\u001f]/
const reservedWindows = /^(con|prn|aux|nul|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])(\.|$)/i

function validatePackageInput(raw: string): string | null {
  const trimmed = raw.trim()
  const base = trimmed.toLowerCase().endsWith('.dtsx') ? trimmed.slice(0, -5).trim() : trimmed
  if (!base) return 'Enter a package name.'
  if (base.length > 120) return 'Package name must be 120 characters or fewer.'
  if (invalidChars.test(base) || base === '.' || base === '..') return 'Package name contains invalid filename characters.'
  if (base.endsWith('.') || base.endsWith(' ')) return 'Package name cannot end with a dot or space.'
  if (reservedWindows.test(base) || base.toLowerCase() === '.git') return 'Package name uses a reserved filename.'
  return null
}

/** Calm Pro modal dialog for creating a new SSIS package or renaming an existing package. */
export default function PackageNameModal({
  open,
  mode,
  projectName,
  initialName,
  busy,
  error,
  onSubmit,
  onNameChange,
  onClose
}: PackageNameModalProps) {
  const [value, setValue] = useState(initialName)
  const [validationError, setValidationError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  // Focus goes back where it was when the dialog closes, as in the other SSIS dialogs.
  const [returnFocus] = useState(focusToReturn)
  useEffect(() => () => returnFocusTo(returnFocus), [returnFocus])
  // Submitting disables the focused field, so focus leaves it (the dialog itself takes it, through tabIndex -1); give it
  // back to the field when busy clears, after a failed submit.
  const formRef = useRef<HTMLFormElement | null>(null)
  useEffect(() => {
    if (busy) return
    const form = formRef.current, active = form?.ownerDocument.activeElement
    if (form && (active === form || active === form.ownerDocument.body)) inputRef.current?.focus()
  }, [busy])

  useEffect(() => {
    if (!open) return
    const stripped = initialName.toLowerCase().endsWith('.dtsx') ? initialName.slice(0, -5) : initialName
    setValue(stripped)
    setValidationError('')
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open, initialName])

  if (!open) return null

  const normalizedPreview = (() => {
    const trimmed = value.trim()
    const base = trimmed.toLowerCase().endsWith('.dtsx') ? trimmed.slice(0, -5).trim() : trimmed
    return base ? `${base}.dtsx` : ''
  })()

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const err = validatePackageInput(value)
    if (err) {
      setValidationError(err)
      return
    }
    setValidationError('')
    onSubmit(value.trim())
  }

  const displayError = validationError || error

  return <div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={event => { if (isBackdropPress(event) && !busy) onClose() }}
    onKeyDown={event => { trapFocus(event); if (event.key === 'Escape' && !busy) onClose() }}
  >
    <form
      ref={formRef}
      className="connection-modal ssis-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-pkg-modal-title"
      aria-describedby={`${fieldId}-note`}
      tabIndex={-1}
      data-ssis-package-name-modal=""
      onSubmit={handleSubmit}
    >
      <div className="connection-heading">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name="ssis-package" /></span>
          <h2 id="ssis-pkg-modal-title">
            {mode === 'create' ? 'New SSIS Package' : 'Rename SSIS Package'}
          </h2>
        </div>
        <button type="button" className="ui-button icon-button" aria-label="Close Dialog" disabled={busy} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="connection-scroll ssis-modal-body">
        <p id={`${fieldId}-note`} className="field-note">
          {mode === 'create'
            ? <>Create a new <code>.dtsx</code> package in <strong>{projectName}</strong>.</>
            : <>Rename package in <strong>{projectName}</strong> and update <code>.dtproj</code>.</>}
        </p>
        <div className="ssis-form-field">
          <label htmlFor={`${fieldId}-name`}>Package Name</label>
          <input
            id={`${fieldId}-name`}
            ref={inputRef}
            type="text"
            value={value}
            maxLength={128}
            placeholder="LoadCustomers"
            disabled={busy}
            aria-invalid={displayError ? true : undefined}
            aria-describedby={`${fieldId}-status`}
            onChange={event => {
              setValue(event.target.value)
              if (validationError) setValidationError('')
              onNameChange?.()
            }}
          />
          <span id={`${fieldId}-status`} className="ssis-field-hint is-status">
            {displayError ? <span className="ssis-field-hint is-error" role="alert">{displayError}</span> : <>File: <code>{normalizedPreview || '.dtsx'}</code></>}
          </span>
        </div>
      </div>
      <DialogFooter trailing={<>
        <button type="submit" className="ui-button primary" disabled={busy}>
          {mode === 'create' ? 'Create Package' : 'Rename Package'}
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </>} />
    </form>
  </div>
}
