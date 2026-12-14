import { useEffect, useRef, type KeyboardEvent } from 'react'
import { pagePath, settingDef } from '../../../shared/settings/catalog'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

const ssisStudioSetting = settingDef('ssisStudio.enabled')
const ssisStudioSettingPath = ['Tools', 'Options', ...pagePath(ssisStudioSetting.page).map(page => page.title)].join(' › ')

/**
 * Calm Pro dialog shown when "Open in SSIS Studio" cannot find the target SSISDB package
 * among currently open SSIS Studio solutions/projects. Lets the user open a local solution/project,
 * standalone `.dtsx`, or import directly from SSISDB / `.ispac`, automatically applying the deep link
 * and Heat Map telemetry overlay once the package opens.
 */
export default function SsisStudioLinkDialog() {
  const { ssisDbBridge, commands } = useWorkbench()
  const { prompt, busy } = useServiceSnapshot(ssisDbBridge)
  const dialogRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)

  useEffect(() => {
    const isOpen = Boolean(prompt)
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true
      returnFocusRef.current = focusToReturn()
      const primaryBtn = dialogRef.current?.querySelector<HTMLElement>('button.primary:not(:disabled)')
      const fallbackBtn = dialogRef.current?.querySelector<HTMLElement>('button:not(.icon-button):not(:disabled)')
      ;(primaryBtn ?? fallbackBtn ?? dialogRef.current)?.focus()
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false
      const target = returnFocusRef.current
      returnFocusRef.current = null
      returnFocusTo(target)
    }
  }, [prompt])

  useEffect(() => () => {
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      const target = returnFocusRef.current
      returnFocusRef.current = null
      returnFocusTo(target)
    }
  }, [])

  if (!prompt) return null
  const { target, reason } = prompt

  const close = () => {
    ssisDbBridge.dismissPrompt()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) close() }}>
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal ssis-studio-link-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-studio-link-title"
      aria-describedby="ssis-studio-link-desc"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="modal-header">
        <div className="ssis-modal-title-group">
          <Icon name="ssis-package" />
          <h2 id="ssis-studio-link-title">Open Package in SSIS Studio</h2>
          <span className="ssis-pill info">Execution #{target.executionId}</span>
        </div>
        <button type="button" className="icon-button" aria-label="Close Open in SSIS Studio" disabled={busy} onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      <div className="connection-scroll ssis-modal-body">
        {reason === 'studio-disabled' ? <>
          <p id="ssis-studio-link-desc" className="field-note">
            SSIS Studio is currently disabled in settings. Enable <strong>{ssisStudioSettingPath} ({ssisStudioSetting.label})</strong> to open <code>{target.package}</code> and overlay Execution #{target.executionId} telemetry on the Control Flow and Data Flow canvases.
          </p>
          <div className="ssis-studio-link-actions">
            <button
              type="button"
              className="ui-button primary"
              disabled={busy}
              onClick={() => {
                returnFocusRef.current = null
                close()
                void commands.execute('preferences.options', { setting: 'ssisStudio.enabled' }, 'api')
              }}
            >
              <Icon name="settings-gear" />
              <span>Open Options…</span>
            </button>
          </div>
        </> : <>
          <p id="ssis-studio-link-desc" className="field-note">
            <strong>{target.package}</strong> (<code>{target.folder}\{target.project}</code>) is not currently open in SSIS Studio.
            Locate its local project or import its <code>.ispac</code> from SSISDB — Varia will automatically navigate to{' '}
            {target.taskName ? <strong>{target.taskName}</strong> : 'the package'} and overlay Execution <strong>#{target.executionId}</strong> onto the Performance Heat Map &amp; Gantt Timeline.
          </p>
          {prompt.candidate && <p className="field-note">
            A package named <strong>{prompt.candidate.packageName}</strong> is open in{' '}
            <code>{prompt.candidate.projectName ?? 'a standalone workspace'}</code>, which does not match project{' '}
            <code>{target.project}</code>.
          </p>}
          <div className="ssis-studio-link-actions">
            {prompt.candidate && <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busy}
              onClick={() => { returnFocusRef.current = null; void ssisDbBridge.useCandidateForPrompt() }}
            >
              <Icon name="ssis-package" />
              <span>Use {prompt.candidate.packageName} ({prompt.candidate.projectName ?? 'open'}) anyway</span>
            </button>}
            <button
              type="button"
              className="ui-button primary"
              disabled={busy}
              onClick={() => { returnFocusRef.current = null; void ssisDbBridge.locateSolutionForPrompt() }}
            >
              <Icon name="folder-opened" />
              <span>Open Solution or Project…</span>
            </button>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busy}
              onClick={() => { returnFocusRef.current = null; void ssisDbBridge.locateStandaloneForPrompt() }}
            >
              <Icon name="file-code" />
              <span>Open Standalone .dtsx…</span>
            </button>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busy}
              onClick={() => { returnFocusRef.current = null; ssisDbBridge.openImportForPrompt() }}
            >
              <Icon name="ssis-import" />
              <span>Import from SSISDB or .ispac…</span>
            </button>
          </div>
        </>}
      </div>
      <div className="ssis-deploy-footer">
        <div className="ssis-deploy-footer-left" />
        <div className="ssis-deploy-footer-right">
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>
            {reason === 'studio-disabled' ? 'Close' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  </div>
}
