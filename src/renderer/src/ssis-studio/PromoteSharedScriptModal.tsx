// Calm Pro modal to promote a package-local externalized C# script into `shared-scripts/<Name>/`
// and link the current task/component automatically.
import { useEffect, useRef, useState } from 'react'
import type { SsisScriptKind } from '../../../shared/ssis-studio/scripts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { isBackdropPress } from '../kit/backdrop'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface PromoteSharedScriptPayload {
  readonly sharedName: string
  readonly removeLocalFolder: boolean
}

export interface PromoteSharedScriptModalProps {
  readonly scriptName: string
  readonly kind: SsisScriptKind
  readonly packageName?: string
  readonly sourcePath?: string
  readonly solutionName?: string
  readonly defaultSharedName?: string
  readonly existingSharedNames?: readonly string[]
  readonly onPromote: (
    payload: PromoteSharedScriptPayload
  ) => Promise<{ readonly ok: boolean; readonly error?: string; readonly code?: string } | void>
  readonly onClose: () => void
}

const SHARED_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i

export function sanitizeDefaultSharedScriptName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
  return cleaned || 'SharedScript'
}

export function validateSharedScriptName(
  raw: string,
  existingSharedNames?: readonly string[]
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Enter a shared script name.'
  if (trimmed.length > 64) return 'Shared script name must be at most 64 characters.'
  if (!SHARED_NAME_RE.test(trimmed)) {
    return 'Use only letters, digits, hyphens (-), and underscores (_).'
  }
  if (WINDOWS_RESERVED_RE.test(trimmed)) {
    return 'Shared script name cannot use a reserved Windows device name.'
  }
  if (existingSharedNames?.some(n => n.toLowerCase() === trimmed.toLowerCase())) {
    return `A shared script named "${trimmed}" already exists in shared-scripts/. Choose a different name.`
  }
  return null
}

function formatPromoteError(err: unknown, sharedName: string, code?: string): string {
  if (code === 'ALREADY_EXISTS') {
    return `A shared script named "${sharedName}" already exists in shared-scripts/. Choose a different name.`
  }
  const message = typeof err === 'string'
    ? err
    : err instanceof Error
      ? err.message
      : 'Could not promote script to shared-scripts/.'
  if (/ALREADY_EXISTS|already exists/i.test(message)) {
    return `A shared script named "${sharedName}" already exists in shared-scripts/. Choose a different name.`
  }
  return message
}

export default function PromoteSharedScriptModal({
  scriptName,
  kind,
  packageName,
  sourcePath,
  solutionName,
  defaultSharedName,
  existingSharedNames,
  onPromote,
  onClose
}: PromoteSharedScriptModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [sharedName, setSharedName] = useState(() => sanitizeDefaultSharedScriptName(defaultSharedName ?? scriptName))
  const [removeLocalFolder, setRemoveLocalFolder] = useState(true)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState('')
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

  const trimmedName = sharedName.trim()
  const validationError = validateSharedScriptName(sharedName, existingSharedNames)
  const visibleError = submitError || (touched && validationError ? validationError : '')
  const previewPath = `shared-scripts/${trimmedName || '<Name>'}`
  const wrapperArtifactLabel = kind === 'scriptComponent'
    ? 'BufferWrapper.g.cs · ComponentWrapper.g.cs · DtsVariables.g.cs'
    : 'DtsVariables.g.cs'
  const sidecarLabel = packageName
    ? `.varia/${packageName.endsWith('.dtsx') ? packageName : `${packageName}.dtsx`}.varia.json`
    : 'Package sidecar (.varia.json)'

  const handleSubmit = async () => {
    if (busy) return
    setTouched(true)
    if (validationError) {
      setSubmitError(validationError)
      nameInputRef.current?.focus()
      return
    }
    setBusy(true)
    setSubmitError('')
    try {
      const result = await onPromote({
        sharedName: trimmedName,
        removeLocalFolder
      })
      if (!aliveRef.current) return
      if (result && result.ok === false) {
        setSubmitError(formatPromoteError(result.error, trimmedName, result.code))
        setBusy(false)
        nameInputRef.current?.focus()
        nameInputRef.current?.select()
        return
      }
      onClose()
      returnFocusTo(returnFocus)
    } catch (err) {
      if (!aliveRef.current) return
      setSubmitError(formatPromoteError(err, trimmedName))
      setBusy(false)
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }
  }

  return <div
    className="modal-backdrop ssis-editor-backdrop"
    onMouseDown={event => {
      if (isBackdropPress(event)) close()
    }}
  >
    <form
      className="connection-modal ssis-editor-modal is-compact"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-promote-script-title"
      aria-describedby="ssis-promote-script-desc"
      noValidate
      onSubmit={event => {
        event.preventDefault()
        void handleSubmit()
      }}
      onKeyDown={event => {
        trapFocus(event)
        if (event.defaultPrevented) return
        if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !busy) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <DialogHeading
        id="ssis-promote-script-title"
        className="ssis-editor-header"
        title="Promote to Shared Script"
        icon="link-external"
        badges={<span className="ssis-pill info">Solution Library</span>}
        closeLabel="Close Promote to Shared Script"
        onClose={close}
      />

      <div className="ssis-ed-body">
        <div className="ssis-ed-stack">
          <p id="ssis-promote-script-desc" className="ssis-ed-hint">
            Copies portable C# source files into <code className="ssis-ed-mono">shared-scripts/&lt;Name&gt;/</code> with NuGet &amp; Shared Library references preserved, omits package-specific <code className="ssis-ed-mono">*.g.cs</code> wrappers, and links this {kind === 'scriptComponent' ? 'Script Component' : 'Script Task'} automatically.
          </p>

          <div className="ssis-ed-grid-2">
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Shared Script Name</span>
              <input
                ref={nameInputRef}
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="Shared Script Name"
                // Read-only, not disabled: a disabled field drops the focus, and a failed try must land back in it.
                readOnly={busy}
                maxLength={64}
                placeholder="NormalizePayload"
                value={sharedName}
                onChange={event => {
                  setSharedName(event.target.value)
                  setTouched(true)
                  if (submitError) setSubmitError('')
                }}
              />
            </label>
            <label className="ssis-ed-field">
              <span className="ssis-ed-label">Destination Path</span>
              <input
                type="text"
                className="ui-field ssis-ed-mono"
                aria-label="Shared Script Destination Path"
                readOnly
                value={previewPath}
              />
            </label>
          </div>

          <div className="ssis-ed-table-wrap">
            <table className="ssis-ed-table ssis-script-ed-table-fixed" aria-label="Promotion artifacts">
              <colgroup>
                <col style={{ width: '60%' }} />
                <col style={{ width: '40%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>Artifact</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title="ScriptMain.cs & custom .cs files">ScriptMain.cs &amp; custom .cs files</td>
                  <td><span className="ssis-pill ok">Copied (portable)</span></td>
                </tr>
                <tr>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title="varia.script.json (packages, libs, tier, contract)">varia.script.json (packages, libs, tier)</td>
                  <td><span className="ssis-pill ok">Preserved · isShared</span></td>
                </tr>
                <tr>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title={wrapperArtifactLabel}>{wrapperArtifactLabel}</td>
                  <td><span className="ssis-pill neutral">Synthesized per package</span></td>
                </tr>
                <tr>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title={sidecarLabel}>{sidecarLabel}</td>
                  <td><span className="ssis-pill info">Linked (IsLinked: true)</span></td>
                </tr>
              </tbody>
            </table>
          </div>

          <label className="ssis-ed-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={removeLocalFolder}
              onChange={event => setRemoveLocalFolder(event.target.checked)}
            />
            <span>
              Remove old package-local folder after linking
              {sourcePath ? <> (<code className="ssis-ed-mono">{sourcePath}</code>)</> : null}
            </span>
          </label>

          <div className="ssis-ed-banner warn" role="note">
            <Icon name="warning" />
            <span>
              Appears immediately in the Solution Library Toolbox for every package &amp; Blueprint
              {solutionName ? <> in <code className="ssis-ed-mono">{solutionName}</code></> : ''}. You can Detach to Local Copy on any task anytime.
            </span>
          </div>

          {visibleError && <div className="ssis-ed-banner err" role="alert">
            <Icon name="error" />
            <span>{visibleError}</span>
          </div>}
        </div>
      </div>

      <div className="ssis-ed-footer">
        <div className="ssis-ed-spacer" />
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>
          Cancel
        </button>
        <button type="submit" className="ui-button primary" disabled={busy || !!validationError}>
          <Icon name={busy ? 'loading' : 'link-external'} />
          <span>{busy ? 'Promoting…' : 'Promote & Link Script'}</span>
        </button>
      </div>
    </form>
  </div>
}
