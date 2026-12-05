import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  ssisDeploymentModels,
  ssisProtectionLevels,
  ssisTargetVersions,
  type SsisCreateProjectInput,
  type SsisDeploymentModel,
  type SsisPickedFolder,
  type SsisProtectionLevel,
  type SsisTargetServerVersion
} from '../../../shared/ssis-studio/contracts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface NewProjectModalProps {
  readonly initialMode: 'newSolution' | 'addToSolution'
  readonly canAddToSolution: boolean
  readonly openSolutionName?: string
  readonly vaultAvailable: boolean
  readonly onPickFolder: () => Promise<SsisPickedFolder | null>
  readonly onCreate: (input: SsisCreateProjectInput) => Promise<void>
  readonly onClose: () => void
}

const targetLabels: Readonly<Record<SsisTargetServerVersion, string>> = {
  SQLServer2019: 'SQL Server 2019 (v15.0)',
  SQLServer2022: 'SQL Server 2022 (v16.0)',
  SQLServer2025: 'SQL Server 2025 (v17.0)'
}

const protectionLabels: Readonly<Record<SsisProtectionLevel, string>> = {
  DontSaveSensitive: 'DontSaveSensitive (Clean-Git default)',
  EncryptSensitiveWithUserKey: 'EncryptSensitiveWithUserKey',
  EncryptSensitiveWithPassword: 'EncryptSensitiveWithPassword',
  EncryptAllWithPassword: 'EncryptAllWithPassword',
  EncryptAllWithUserKey: 'EncryptAllWithUserKey',
  ServerStorage: 'ServerStorage'
}

function isPasswordProtection(level: SsisProtectionLevel): boolean {
  return level === 'EncryptSensitiveWithPassword' || level === 'EncryptAllWithPassword'
}

/**
 * Modal dialog to scaffold a new SSIS `.dtproj` project (either in a new `.sln` or added to the currently open solution)
 * with Clean-Git defaults, SQL Server 2019–2025 targeting, and OS-picked destination folder handles.
 */
export default function NewProjectModal({
  initialMode,
  canAddToSolution,
  openSolutionName,
  vaultAvailable,
  onPickFolder,
  onCreate,
  onClose
}: NewProjectModalProps) {
  const [mode, setMode] = useState<'newSolution' | 'addToSolution'>(canAddToSolution ? initialMode : 'newSolution')
  const [solutionName, setSolutionName] = useState('EnterpriseEtl')
  const [projectName, setProjectName] = useState('WarehouseEtl')
  const [folder, setFolder] = useState<SsisPickedFolder | null>(null)
  const [deploymentModel, setDeploymentModel] = useState<SsisDeploymentModel>('Project')
  const [targetServerVersion, setTargetServerVersion] = useState<SsisTargetServerVersion>('SQLServer2022')
  const [protectionLevel, setProtectionLevel] = useState<SsisProtectionLevel>('DontSaveSensitive')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [rememberPassword, setRememberPassword] = useState(vaultAvailable)
  const [cleanGitMode, setCleanGitMode] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const [nameEl, setNameEl] = useState<HTMLInputElement | null>(null)
  const setNameInput = useCallback((el: HTMLInputElement | null) => {
    nameRef.current = el
    setNameEl(el)
  }, [])
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (!nameEl) return
    nameEl.focus()
    nameEl.select()
  }, [nameEl])

  const close = () => {
    setPassword('')
    onClose()
    returnFocusTo(returnFocus)
  }

  const pickFolder = async () => {
    if (busy) return
    setError('')
    try {
      const picked = await onPickFolder()
      if (aliveRef.current && picked) setFolder(picked)
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : 'Could not select folder.')
    }
  }

  const needsPassword = isPasswordProtection(protectionLevel)

  const submit = async () => {
    if (busy) return
    const trimmedProject = projectName.trim()
    const trimmedSolution = solutionName.trim()
    if (!trimmedProject) { setError('Enter a project name.'); nameRef.current?.focus(); return }
    if (mode === 'newSolution' && !trimmedSolution) { setError('Enter a solution name.'); return }
    if (mode === 'newSolution' && !folder) { setError('Choose a destination folder using Browse.'); return }
    if (needsPassword && !password) { setError('Enter an encryption password for the selected protection level.'); return }
    setBusy(true)
    setError('')
    try {
      await onCreate({
        mode,
        ...(mode === 'newSolution' ? { solutionName: trimmedSolution, locationId: folder!.locationId } : {}),
        projectName: trimmedProject,
        deploymentModel,
        targetServerVersion,
        protectionLevel,
        ...(needsPassword ? { password, rememberPassword: vaultAvailable && rememberPassword } : {}),
        cleanGitMode
      })
      if (!aliveRef.current) return
      setPassword('')
      close()
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Could not create the SSIS project.')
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

  return <DialogWindow kind="ssisNewProject" title="New SSIS Project" onClose={() => { if (!busy) close() }}>
    <form
      className="connection-modal ssis-modal ssis-new-project-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-new-project-title"
      aria-describedby="ssis-new-project-desc"
      noValidate
      onSubmit={event => { event.preventDefault(); void submit() }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-new-project-title"
        title="New SSIS Project"
        icon="ssis-package"
        closeLabel="Close New SSIS Project"
        disabled={busy}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-new-project-desc">
          Scaffold a Clean-Git Integration Services project with canonical XML formatting, externalized scripts, and <code>.varia/</code> sidecar layouts.
        </p>

        {canAddToSolution && <div className="ssis-mode-tabs" role="radiogroup" aria-label="Project destination">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'newSolution'}
            className={`ssis-mode-tab${mode === 'newSolution' ? ' is-active' : ''}`}
            disabled={busy}
            onClick={() => { setMode('newSolution'); setError('') }}
          >
            <Icon name="ssis-solution" />
            <span>New Solution</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'addToSolution'}
            className={`ssis-mode-tab${mode === 'addToSolution' ? ' is-active' : ''}`}
            disabled={busy}
            onClick={() => { setMode('addToSolution'); setError('') }}
          >
            <Icon name="add" />
            <span>Add to {openSolutionName || 'Open Solution'}</span>
          </button>
        </div>}

        <div className="ssis-form-grid">
          {mode === 'newSolution' && <div className="ssis-form-field">
            <label htmlFor="ssis-new-solution-name">Solution name</label>
            <input
              id="ssis-new-solution-name"
              type="text"
              value={solutionName}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={event => { setSolutionName(event.target.value); setError('') }}
            />
          </div>}

          <div className="ssis-form-field">
            <label htmlFor="ssis-new-project-name">Project name</label>
            <input
              ref={setNameInput}
              id="ssis-new-project-name"
              type="text"
              value={projectName}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={event => { setProjectName(event.target.value); setError('') }}
            />
          </div>

          {mode === 'newSolution' && <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-new-location">Location</label>
            <div className="ssis-folder-row">
              <input
                id="ssis-new-location"
                type="text"
                readOnly
                value={folder?.displayPath ?? ''}
                placeholder="Choose a destination folder…"
              />
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={busy}
                onClick={() => void pickFolder()}
              >
                <Icon name="folder-opened" />
                <span>Browse…</span>
              </button>
            </div>
          </div>}

          <div className="ssis-form-field">
            <label htmlFor="ssis-new-model">Deployment model</label>
            <select
              id="ssis-new-model"
              value={deploymentModel}
              disabled={busy}
              onChange={event => setDeploymentModel(event.target.value as SsisDeploymentModel)}
            >
              {ssisDeploymentModels.map(model => <option key={model} value={model}>
                {model === 'Project' ? 'Project Deployment Model (.ispac)' : 'Package Deployment Model (Legacy)'}
              </option>)}
            </select>
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-new-target">Target SQL Server</label>
            <select
              id="ssis-new-target"
              value={targetServerVersion}
              disabled={busy}
              onChange={event => setTargetServerVersion(event.target.value as SsisTargetServerVersion)}
            >
              {ssisTargetVersions.map(version => <option key={version} value={version}>{targetLabels[version]}</option>)}
            </select>
          </div>

          <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-new-protection">Protection level</label>
            <select
              id="ssis-new-protection"
              value={protectionLevel}
              disabled={busy}
              onChange={event => { setProtectionLevel(event.target.value as SsisProtectionLevel); setError('') }}
            >
              {ssisProtectionLevels.map(level => <option key={level} value={level}>{protectionLabels[level]}</option>)}
            </select>
          </div>

          {needsPassword && <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-new-password">Encryption password</label>
            <div className="ssis-password-row">
              <input
                id="ssis-new-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="Password for project encryption"
                onChange={event => { setPassword(event.target.value); setError('') }}
              />
              <button
                type="button"
                className="ui-button ssis-password-toggle"
                data-control-variant="secondary"
                aria-pressed={showPassword}
                disabled={busy}
                onClick={() => setShowPassword(value => !value)}
              >
                <Icon name="eye" />
                <span>{showPassword ? 'Hide' : 'Show'}</span>
              </button>
            </div>
            <label className="ssis-checkbox-row ssis-checkbox-sub">
              <input
                type="checkbox"
                checked={vaultAvailable && rememberPassword}
                disabled={busy || !vaultAvailable}
                onChange={event => setRememberPassword(event.target.checked)}
              />
              <span>Remember password in Varia encrypted storage (OS credential store)</span>
            </label>
          </div>}
        </div>

        <div className="ssis-ed-options-strip" role="group" aria-label="Project defaults">
          <label className="ssis-checkbox-row">
            <input
              type="checkbox"
              checked={cleanGitMode}
              disabled={busy}
              onChange={event => setCleanGitMode(event.target.checked)}
            />
            <span>
              Enable Clean-Git defaults (<code>.varia/</code> sidecar layouts, <code>.gitignore</code>, deterministic XML)
            </span>
          </label>
        </div>

        {error && <p className="connect-error" role="alert">{error}</p>}
      </div>

      <DialogFooter trailing={<>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>Cancel</button>
        <button className="ui-button primary" type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create Project'}
        </button>
      </>} />
    </form>
  </DialogWindow>
}
