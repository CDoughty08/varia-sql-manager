// Calm Pro modal to export selected Control Flow executables or Data Flow components as a reusable Blueprint (PR 6B).
// Zero inline <svg>, zero Unicode arrows (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ssisBlueprintLimits, type SsisBlueprintKind } from '../../../shared/ssis-studio/blueprints'
import { focusToReturn, returnFocusTo } from '../core/focus'
import DialogFooter from '../kit/DialogFooter'
import { isBackdropPress } from '../kit/backdrop'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

export interface SaveBlueprintModalProps {
  readonly kind: SsisBlueprintKind
  readonly selectedLabels: readonly string[]
  readonly defaultName?: string
  readonly onSave: (payload: {
    readonly name: string
    readonly version: string
    readonly description: string
  }) => Promise<void>
  readonly onClose: () => void
}

const INVALID_NAME_PATTERN = /[/\\:*?"<>|]/
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)/i

export function validateBlueprintFolderName(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Enter a blueprint name.'
  if (trimmed.length > ssisBlueprintLimits.maxNameChars) {
    return `Blueprint name must be at most ${ssisBlueprintLimits.maxNameChars} characters.`
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    return 'Blueprint name cannot contain path traversal segments.'
  }
  if (INVALID_NAME_PATTERN.test(trimmed)) {
    return 'Blueprint name cannot contain / \\ : * ? " < > |.'
  }
  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) {
    return 'Blueprint name cannot end with a dot or space.'
  }
  if (trimmed.toLowerCase() === '.git') {
    return 'Blueprint name cannot be ".git".'
  }
  if (WINDOWS_RESERVED.test(trimmed)) {
    return 'Blueprint name cannot use a reserved Windows device name.'
  }
  return null
}

export default function SaveBlueprintModal({
  kind,
  selectedLabels,
  defaultName = '',
  onSave,
  onClose
}: SaveBlueprintModalProps) {
  const [name, setName] = useState(defaultName)
  const [version, setVersion] = useState('1.0.0')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [returnFocus] = useState(focusToReturn)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    nameInputRef.current?.focus()
    nameInputRef.current?.select()
    return () => { aliveRef.current = false }
  }, [])

  const close = () => {
    if (busy) return
    onClose()
    returnFocusTo(returnFocus)
  }

  const nameValidation = validateBlueprintFolderName(name)
  const inlineNameError = nameValidation && (nameTouched || name.length > 0) ? nameValidation : null

  const handleSubmit = async () => {
    if (busy) return
    setNameTouched(true)
    const validationErr = validateBlueprintFolderName(name)
    if (validationErr) {
      setError(validationErr)
      nameInputRef.current?.focus()
      return
    }
    const cleanVersion = version.trim() || '1.0.0'
    setBusy(true)
    setError('')
    try {
      await onSave({
        name: name.trim(),
        version: cleanVersion,
        description: description.trim()
      })
      if (!aliveRef.current) return
      onClose()
      returnFocusTo(returnFocus)
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Could not save blueprint.')
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  const kindLabel = kind === 'controlFlow' ? 'Control Flow' : 'Data Flow'

  return <div className="ssis-bp-backdrop" onClick={event => { if (isBackdropPress(event)) close() }}>
    <form
      className="connection-modal ssis-modal ssis-bp-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-save-bp-title"
      aria-describedby="ssis-save-bp-desc"
      noValidate
      onSubmit={event => { event.preventDefault(); void handleSubmit() }}
      onKeyDown={onKeyDown}
    >
      <div className="ssis-bp-header">
        <div className="ssis-bp-header-left">
          <span className="ssis-bp-header-icon" aria-hidden="true">
            <Icon name="layers" />
          </span>
          <div>
            <h2 id="ssis-save-bp-title" className="ssis-bp-title">Save as Blueprint</h2>
            <p id="ssis-save-bp-desc" className="ssis-bp-subtitle">
              Export {selectedLabels.length} selected {kindLabel} {selectedLabels.length === 1 ? 'item' : 'items'} to <code>blueprints/{name.trim() || '<Name>'}/</code>
            </p>
          </div>
        </div>
        <button
          type="button"
          className="ui-button icon-button"
          aria-label="Close Save as Blueprint"
          disabled={busy}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </div>

      <div className="ssis-bp-body">
        <div className="ssis-bp-security-note" role="note">
          <Icon name="lock" />
          <span>
            Plaintext credentials, <code>Sensitive=&quot;1&quot;</code> values, <code>&lt;EncryptedData&gt;</code> blocks, and compiled script binaries are unconditionally stripped on export.
          </span>
        </div>

        <div className="ssis-bp-selection-pills" aria-label="Selected items to export">
          <span className={`ssis-pill ${kind === 'controlFlow' ? 'info' : 'ok'}`}>{kindLabel}</span>
          {selectedLabels.slice(0, 6).map(label => (
            <span key={label} className="ssis-bp-chip" title={label}>{label}</span>
          ))}
          {selectedLabels.length > 6 && (
            <span className="ssis-bp-chip is-muted">+{selectedLabels.length - 6} more</span>
          )}
        </div>

        <div className="ssis-bp-row-grid">
          <div className="ssis-form-field">
            <label htmlFor="ssis-bp-name">Blueprint Name</label>
            <input
              ref={nameInputRef}
              id="ssis-bp-name"
              type="text"
              className="ui-field"
              value={name}
              disabled={busy}
              maxLength={ssisBlueprintLimits.maxNameChars}
              aria-invalid={inlineNameError ? true : undefined}
              aria-describedby={inlineNameError ? 'ssis-bp-name-error' : undefined}
              placeholder="e.g. AuditLogSequence or CleanseCustomerFlow"
              onChange={event => { setName(event.target.value); setNameTouched(true); setError('') }}
              onBlur={() => setNameTouched(true)}
            />
            {inlineNameError && <span id="ssis-bp-name-error" className="ssis-bp-error" role="alert">
              <Icon name="warning" />
              <span>{inlineNameError}</span>
            </span>}
          </div>

          <div className="ssis-form-field ssis-bp-version-field">
            <label htmlFor="ssis-bp-version">Version</label>
            <input
              id="ssis-bp-version"
              type="text"
              className="ui-field"
              value={version}
              disabled={busy}
              maxLength={ssisBlueprintLimits.maxVersionChars}
              placeholder="1.0.0"
              onChange={event => setVersion(event.target.value)}
            />
          </div>
        </div>

        <div className="ssis-form-field">
          <label htmlFor="ssis-bp-desc">Description</label>
          <textarea
            id="ssis-bp-desc"
            className="ui-field ssis-bp-textarea"
            rows={3}
            value={description}
            disabled={busy}
            maxLength={ssisBlueprintLimits.maxDescriptionChars}
            placeholder="Describe what this reusable blueprint does and which connections or columns callers should bind…"
            onChange={event => setDescription(event.target.value)}
          />
        </div>

        {error && error !== inlineNameError && <div className="ssis-bp-error" role="alert">
          <Icon name="warning" />
          <span>{error}</span>
        </div>}
      </div>

      <DialogFooter trailing={<>
        <button
          type="submit"
          className="ui-button primary"
          disabled={busy}
        >
          <Icon name={busy ? 'loading' : 'save'} spin={busy} />
          <span>{busy ? 'Saving Blueprint…' : 'Save Blueprint'}</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>
          Cancel
        </button>
      </>} />
    </form>
  </div>
}
