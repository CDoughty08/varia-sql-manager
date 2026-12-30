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
import { ssisProjectNameProblem } from '../../../shared/ssis-studio/project-name'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import Segmented from '../kit/Segmented'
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

type ProjectField = 'solution' | 'project' | 'location' | 'password'
type FieldErrors = Partial<Record<ProjectField, string>>
/** From the top of the form down: the first with an error takes the focus. Location is chosen with its button. */
const fieldControls: readonly (readonly [ProjectField, string])[] = [['solution', 'ssis-new-solution-name'], ['project', 'ssis-new-project-name'], ['location', 'ssis-new-location-browse'], ['password', 'ssis-new-password']]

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
  /** What is wrong with one field, shown under it; `error` is for what no field can answer for. */
  const [errors, setErrors] = useState<FieldErrors>({})
  const [error, setError] = useState('')
  const formRef = useRef<HTMLFormElement | null>(null)
  const errorRef = useRef<HTMLParagraphElement | null>(null)
  const submitRef = useRef<HTMLButtonElement | null>(null)
  const focusErrorRef = useRef(false)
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

  useEffect(() => {
    if (!focusErrorRef.current) return
    focusErrorRef.current = false
    const id = fieldControls.find(([field]) => errors[field])?.[1]
    const control = id ? formRef.current?.querySelector<HTMLElement>(`#${id}`) : undefined
    control?.focus()
    control?.closest('.ssis-form-field')?.scrollIntoView({ block: 'nearest' })
  }, [errors])

  // Creating disables the pressed button, which loses the focus, to the form at most: after a failure it takes it back, with the message in view.
  useEffect(() => {
    if (!error) return
    errorRef.current?.scrollIntoView({ block: 'nearest' })
    const form = formRef.current, active = form?.ownerDocument.activeElement
    if (form && (!active || active === form.ownerDocument.body || active === form)) submitRef.current?.focus({ preventScroll: true })
  }, [error])

  /** Once a field has an error, typing keeps it up to date and clears it when the value is right. */
  const recheck = (field: ProjectField, problem: string | undefined) => {
    setError('')
    setErrors(current => {
      if (!current[field]) return current
      const { [field]: _cleared, ...rest } = current
      return problem ? { ...rest, [field]: problem } : rest
    })
  }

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
      if (aliveRef.current && picked) { setFolder(picked); recheck('location', undefined) }
    } catch (err) {
      if (aliveRef.current) setErrors(current => ({ ...current, location: err instanceof Error ? err.message : 'Could not select folder.' }))
    }
  }

  const needsPassword = isPasswordProtection(protectionLevel)

  const submit = async () => {
    if (busy) return
    const trimmedProject = projectName.trim()
    const trimmedSolution = solutionName.trim()
    const solutionProblem = mode === 'newSolution' ? ssisProjectNameProblem(trimmedSolution) : undefined
    const projectProblem = ssisProjectNameProblem(trimmedProject)
    const found: FieldErrors = {
      ...(solutionProblem ? { solution: solutionProblem } : {}),
      ...(projectProblem ? { project: projectProblem } : {}),
      ...(mode === 'newSolution' && !folder ? { location: 'Choose a destination folder using Browse.' } : {}),
      ...(needsPassword && !password ? { password: 'Enter an encryption password for the selected protection level.' } : {})
    }
    const refused = Object.keys(found).length > 0
    focusErrorRef.current = refused
    setErrors(found)
    setError('')
    if (refused) return
    setBusy(true)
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
      ref={formRef}
      className="connection-modal ssis-modal ssis-new-project-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-new-project-title"
      aria-describedby="ssis-new-project-desc"
      tabIndex={-1}
      noValidate
      onSubmit={event => { event.preventDefault(); void submit() }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-new-project-title"
        title="New SSIS Project"
        icon="ssis-project"
        closeLabel="Close New SSIS Project"
        disabled={busy}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-new-project-desc">
          Scaffold a Clean-Git Integration Services project with canonical XML formatting, externalized scripts, and <code>.varia/</code> sidecar layouts.
        </p>

        {canAddToSolution && <Segmented id="ssis-new-project-mode" label="Project Destination" value={mode} disabled={busy} onChange={next => { setMode(next as typeof mode); setErrors({}); setError('') }}
          segments={[{ value: 'newSolution', label: 'New Solution' }, { value: 'addToSolution', label: `Add to ${openSolutionName || 'Open Solution'}` }]} />}

        <div className="ssis-form-grid">
          <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-new-project-name">Project Name</label>
            <input
              ref={setNameInput}
              id="ssis-new-project-name"
              type="text"
              value={projectName}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={errors.project ? true : undefined}
              aria-describedby={errors.project ? 'ssis-new-project-error' : undefined}
              onChange={event => { setProjectName(event.target.value); recheck('project', ssisProjectNameProblem(event.target.value.trim())) }}
            />
            {errors.project && <span id="ssis-new-project-error" className="ssis-field-hint is-error" role="alert">{errors.project}</span>}
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-new-model">Deployment Model</label>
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
            <label htmlFor="ssis-new-protection">Protection Level</label>
            <select
              id="ssis-new-protection"
              value={protectionLevel}
              disabled={busy}
              onChange={event => { setProtectionLevel(event.target.value as SsisProtectionLevel); recheck('password', undefined) }}
            >
              {ssisProtectionLevels.map(level => <option key={level} value={level}>{protectionLabels[level]}</option>)}
            </select>
          </div>

          {needsPassword && <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-new-password">Encryption Password</label>
            <div className="ssis-password-row">
              <input
                id="ssis-new-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="Password for project encryption"
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? 'ssis-new-password-error' : undefined}
                onChange={event => { setPassword(event.target.value); recheck('password', undefined) }}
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
            {errors.password && <span id="ssis-new-password-error" className="ssis-field-hint is-error" role="alert">{errors.password}</span>}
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

          {/* The fields of a new solution come last, so choosing the other destination moves none of the project's. */}
          <div className="ssis-ed-options-strip ssis-form-span" role="group" aria-label="Project defaults">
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

          {mode === 'newSolution' && <>
            <div className="ssis-form-field ssis-form-span">
              <label htmlFor="ssis-new-solution-name">Solution Name</label>
              <input
                id="ssis-new-solution-name"
                type="text"
                value={solutionName}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={errors.solution ? true : undefined}
                aria-describedby={errors.solution ? 'ssis-new-solution-error' : undefined}
                onChange={event => { setSolutionName(event.target.value); recheck('solution', ssisProjectNameProblem(event.target.value.trim())) }}
              />
              {errors.solution && <span id="ssis-new-solution-error" className="ssis-field-hint is-error" role="alert">{errors.solution}</span>}
            </div>

            <div className="ssis-form-field ssis-form-span">
              <label htmlFor="ssis-new-location">Location</label>
              <div className="ssis-folder-row">
                <input
                  id="ssis-new-location"
                  type="text"
                  readOnly
                  value={folder?.displayPath ?? ''}
                  placeholder="Choose a destination folder…"
                  aria-invalid={errors.location ? true : undefined}
                />
                <button
                  id="ssis-new-location-browse"
                  type="button"
                  aria-describedby={errors.location ? 'ssis-new-location-error' : undefined}
                  className="ui-button"
                  data-control-variant="secondary"
                  disabled={busy}
                  onClick={() => void pickFolder()}
                >
                  <Icon name="folder-opened" />
                  <span>Browse…</span>
                </button>
              </div>
              {errors.location && <span id="ssis-new-location-error" className="ssis-field-hint is-error" role="alert">{errors.location}</span>}
            </div>
          </>}
        </div>

        {error && <p ref={errorRef} className="connect-error" role="alert">{error}</p>}
      </div>

      <DialogFooter trailing={<>
        <button ref={submitRef} className="ui-button primary" type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create Project'}
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>Cancel</button>
      </>} />
    </form>
  </DialogWindow>
}
