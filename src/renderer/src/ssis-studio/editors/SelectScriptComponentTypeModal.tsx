// Compact Calm Pro first-drop modal for Data Flow Script Component insertion.
// Prompts for Pipeline Role (Source / Transformation / Destination), Component Name, and Execution Tier
// before adding the component to the Data Flow canvas.
import { useEffect, useRef, useState } from 'react'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  type SsisScriptComponentRole,
  type SsisScriptTier
} from '../../../../shared/ssis-studio/scripts'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import { isBackdropPress } from '../../kit/backdrop'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import { closesDialogWindow, DialogHeading } from '../../popouts/DialogWindow'
import { trapFocus } from '../../trap-focus'
import { isValidSsisObjectName } from '../canvas/ControlFlowGraph'

export interface SelectScriptComponentTypeResult {
  readonly role: SsisScriptComponentRole
  readonly name: string
  readonly tier: SsisScriptTier
  readonly openEditor: boolean
}

export interface SelectScriptComponentTypeModalProps {
  readonly defaultName?: string
  readonly initialRole?: SsisScriptComponentRole
  readonly initialTier?: SsisScriptTier
  readonly onConfirm: (result: SelectScriptComponentTypeResult) => void
  readonly onCancel: () => void
}

const ROLE_OPTIONS: readonly {
  readonly role: SsisScriptComponentRole
  readonly title: string
  readonly badge?: string
  readonly description: string
  readonly methodHint: string
}[] = [
  {
    role: 'Source',
    title: 'Source',
    description: 'No upstream input. Produces rows in ',
    methodHint: 'CreateNewOutputRows()'
  },
  {
    role: 'Transform',
    title: 'Transformation',
    badge: 'Default',
    description: 'Processes upstream rows in ',
    methodHint: 'Input0_ProcessInputRow()'
  },
  {
    role: 'Destination',
    title: 'Destination',
    description: 'Consumes upstream rows; writes to an external API, file, or store.',
    methodHint: ''
  }
]

export default function SelectScriptComponentTypeModal({
  defaultName = 'Script Component',
  initialRole = 'Transform',
  initialTier = 'tierA',
  onConfirm,
  onCancel
}: SelectScriptComponentTypeModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [role, setRole] = useState<SsisScriptComponentRole>(initialRole)
  const [name, setName] = useState(defaultName)
  const [tier, setTier] = useState<SsisScriptTier>(initialTier)
  const [nameError, setNameError] = useState('')
  const nameInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    nameInputRef.current?.focus()
    nameInputRef.current?.select()
  }, [])

  const close = () => {
    onCancel()
    returnFocusTo(returnFocus)
  }

  const submit = (openEditor: boolean) => {
    const trimmed = name.trim() || defaultName
    if (!isValidSsisObjectName(trimmed)) {
      setNameError('Component name cannot contain \\ / : * ? " < > | [ ] or control characters.')
      nameInputRef.current?.focus()
      return
    }
    setNameError('')
    onConfirm({
      role,
      name: trimmed,
      tier,
      openEditor
    })
    returnFocusTo(returnFocus)
  }

  return <div
    className="modal-backdrop ssis-editor-backdrop"
    onMouseDown={event => {
      if (isBackdropPress(event)) close()
    }}
  >
    <div
      className="connection-modal ssis-editor-modal is-compact"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-select-script-comp-title"
      aria-describedby="ssis-select-script-comp-desc"
      onKeyDown={event => {
        trapFocus(event)
        if (event.defaultPrevented) return
        if (event.key === 'Escape' || closesDialogWindow(event, platform)) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <DialogHeading
        id="ssis-select-script-comp-title"
        className="ssis-editor-header"
        title="Select Script Component Type"
        icon="ssis-script"
        badges={<span className="ssis-pill info">Data Flow</span>}
        closeLabel="Cancel Script Component Creation"
        onClose={close}
      />

      <div className="ssis-ed-body">
        <div className="ssis-ed-stack">
          <p id="ssis-select-script-comp-desc" className="ssis-ed-hint">
            Choose how this Script Component participates in the Data Flow pipeline. This determines its initial input/output endpoints and generated C# template.
          </p>

          <div
            className="ssis-script-ed-mode-grid is-three"
            role="radiogroup"
            aria-label="Script Component Role"
          >
            {ROLE_OPTIONS.map(option => {
              const active = role === option.role
              return <button
                key={option.role}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ssis-script-ed-mode-card${active ? ' is-active' : ''}`}
                onClick={() => setRole(option.role)}
              >
                <div className="ssis-script-ed-mode-card-head">
                  <span>{option.title}</span>
                  {option.badge && <span className="ssis-pill ok">{option.badge}</span>}
                </div>
                <div className="ssis-script-ed-mode-card-desc">
                  {option.description}
                  {option.methodHint && <code className="ssis-ed-mono">{option.methodHint}</code>}
                </div>
              </button>
            })}
          </div>

          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Component Name</span>
              <input
                ref={nameInputRef}
                type="text"
                className="ui-field"
                aria-label="Script Component Name"
                maxLength={260}
                value={name}
                onChange={event => {
                  setName(event.target.value)
                  if (nameError) setNameError('')
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submit(true)
                  }
                }}
              />
            </label>

            <div className="ssis-ed-field">
              <span className="ssis-ed-label">Execution Tier</span>
              <div className="ssis-script-ed-tier-switch" role="radiogroup" aria-label="Execution Tier">
                <button
                  type="button"
                  role="radio"
                  aria-checked={tier === 'tierA'}
                  className={`ssis-script-ed-tier-btn${tier === 'tierA' ? ' is-active' : ''}`}
                  onClick={() => setTier('tierA')}
                >
                  Tier A · {defaultTierATargetFramework}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={tier === 'tierB'}
                  className={`ssis-script-ed-tier-btn${tier === 'tierB' ? ' is-active' : ''}`}
                  onClick={() => setTier('tierB')}
                >
                  Tier B · {defaultTierBDisplayName}
                </button>
              </div>
            </div>
          </div>

          {nameError && <div className="ssis-ed-banner err" role="alert">
            <Icon name="error" />
            <span>{nameError}</span>
          </div>}
        </div>
      </div>

      <div className="ssis-ed-footer">
        <div className="ssis-ed-spacer" />
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => submit(false)}>
          Insert on Canvas
        </button>
        <button type="button" className="ui-button primary" onClick={() => submit(true)}>
          <Icon name="ssis-script" />
          <span>Create &amp; Configure…</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={close}>
          Cancel
        </button>
      </div>
    </div>
  </div>
}
