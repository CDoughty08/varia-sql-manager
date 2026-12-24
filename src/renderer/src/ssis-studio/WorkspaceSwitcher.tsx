import { useRef, type KeyboardEvent } from 'react'
import { workspaceIds, type WorkspaceId } from '../../../shared/workspace'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { useKeybindingLabel } from '../core/useCommand'
import { isLiveConnection } from '../services/connection-availability'
import { withKey } from '../query-context'
import Icon from '../Icon'
import TabLabel from '../kit/TabLabel'

/**
 * Title-bar segmented switcher between SQL Workbench and SSIS Studio. Switching keeps both Dockview roots mounted
 * (`visibility: hidden; pointer-events: none` + `inert`) so live SQL connections, query tabs, and results stay intact.
 */
export default function WorkspaceSwitcher() {
  const { workspace, connections } = useWorkbench()
  const { active, ssisEnabled } = useServiceSnapshot(workspace)
  const liveConnections = useServiceSnapshot(connections).filter(isLiveConnection).length
  const toggleKey = useKeybindingLabel('workspace.toggle')
  const tabRefs = useRef<Partial<Record<WorkspaceId, HTMLButtonElement | null>>>({})

  if (!ssisEnabled) return null

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const index = workspaceIds.indexOf(active)
    const next: WorkspaceId = event.key === 'Home' ? 'sql'
      : event.key === 'End' ? 'ssis'
        : workspaceIds[(index + (event.key === 'ArrowRight' ? 1 : -1) + workspaceIds.length) % workspaceIds.length]
    const focusTab = () => { tabRefs.current[next]?.focus(); return true }
    // The arrow keys stay on the tabs, as in any tab list; a click goes on into the workspace.
    workspace.switchTo(next, { focus: focusTab })
    focusTab()
  }

  return <div className="workspace-switcher" role="tablist" aria-label="Workspace Switcher" onKeyDown={onKeyDown}>
    <button
      ref={node => { tabRefs.current.sql = node }}
      type="button"
      role="tab"
      id="workspace-tab-sql"
      aria-selected={active === 'sql'}
      tabIndex={active === 'sql' ? 0 : -1}
      className={active === 'sql' ? 'workspace-switch-btn active' : 'workspace-switch-btn'}
      title={withKey('Switch to SQL Workbench (live SQL connections and tabs stay active)', toggleKey)}
      onClick={() => workspace.switchTo('sql')}
    >
      <span className={liveConnections > 0 ? 'status-dot online' : 'status-dot'} aria-hidden="true" />
      <TabLabel text="SQL Workbench" />
      {/* Its room is kept while nothing is connected, so the first connection moves nothing. */}
      <span className="workspace-switch-count" data-empty={liveConnections ? undefined : ''} aria-label={liveConnections ? `${liveConnections} live connections` : undefined}>{liveConnections || ''}</span>
    </button>
    <button
      ref={node => { tabRefs.current.ssis = node }}
      type="button"
      role="tab"
      id="workspace-tab-ssis"
      aria-selected={active === 'ssis'}
      tabIndex={active === 'ssis' ? 0 : -1}
      className={active === 'ssis' ? 'workspace-switch-btn active' : 'workspace-switch-btn'}
      title={withKey('Switch to SSIS Studio (author, script, build, and deploy SSIS solutions)', toggleKey)}
      onClick={() => workspace.switchTo('ssis')}
    >
      <Icon name="ssis-package" />
      <TabLabel text="SSIS Studio" />
    </button>
  </div>
}
