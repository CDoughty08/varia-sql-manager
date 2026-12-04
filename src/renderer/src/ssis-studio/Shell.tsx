import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { DockviewReact, themeDark, themeLight, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from 'dockview-react'
import type { ThemeType } from '../../../shared/theme/types'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import Icon from '../Icon'
import StartPage, { type SsisStartRecentEntry } from './StartPage'

export interface SsisStudioShellProps {
  /** Whether SSIS Studio is the currently active workspace root; layout persistence is suppressed while inactive. */
  readonly active: boolean
  readonly recentEntries?: readonly SsisStartRecentEntry[]
  readonly onOpenSolution?: () => void
  readonly onNewProject?: () => void
  readonly onImportSsisdb?: () => void
  readonly onOpenStandalone?: () => void
  readonly onOpenRecent?: (id: string) => void
  readonly onManageVault?: () => void
  /** Optional observer for layout change events (fires only while active). */
  readonly onActiveLayoutChange?: () => void
}

interface SsisShellState {
  readonly platform: ReturnType<typeof useWorkbench>['platform']
  readonly recentEntries: readonly SsisStartRecentEntry[]
  readonly liveConnectionCount: number
  readonly statusNotice: string
  readonly dismissNotice: () => void
  readonly openSolution: () => void
  readonly newProject: () => void
  readonly importSsisdb: () => void
  readonly openStandalone: () => void
  readonly openRecent: (id: string) => void
  readonly manageVault: () => void
}

const SsisShellContext = createContext<SsisShellState | null>(null)

const dockThemes = {
  dark: { ...themeDark, name: 'varia-dark', className: 'dockview-theme-dark varia-dock' },
  light: { ...themeLight, name: 'varia-light', className: 'dockview-theme-light varia-dock' }
} satisfies Record<ThemeType, typeof themeDark>

function SsisExplorerPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  const isWindows = shell.platform === 'win32'
  return <aside className="ssis-explorer" aria-label="Solution Explorer">
    <div className="ssis-pane-header">
      <span className="ssis-pane-title">Solution Explorer</span>
      <button type="button" className="ui-button icon-button" title="Saved Project Passwords (OS Credential Store)" aria-label="Saved Project Passwords" onClick={shell.manageVault}>
        <Icon name="key" />
      </button>
    </div>
    <div className="ssis-explorer-body">
      <div className="ssis-empty-card">
        <strong className="ssis-empty-card-title">No solution or project open</strong>
        <p className="ssis-empty-card-desc">
          Open an existing <code>.sln</code> / <code>.dtproj</code>, create a new SSIS project, or pull a deployed project directly from <code>SSISDB</code>.
        </p>
        <button type="button" className="ui-button primary ssis-empty-action" onClick={shell.openSolution}>
          <Icon name="folder-opened" />
          <span>Open Solution / Project…</span>
        </button>
        <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" onClick={shell.newProject}>
          <Icon name="add" />
          <span>New SSIS Project…</span>
        </button>
        <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" onClick={shell.importSsisdb}>
          <Icon name="ssis-import" />
          <span>Import from SSISDB…</span>
        </button>
      </div>
      <div className="ssis-explorer-section">Recent</div>
      {shell.recentEntries.length === 0
        ? <div className="ssis-explorer-recent-empty">No recent solutions or projects.</div>
        : <div className="ssis-explorer-recent-list">
          {shell.recentEntries.map(entry => <button key={entry.id} type="button" className="ssis-explorer-recent-item" onClick={() => shell.openRecent(entry.id)}>
            <Icon name={entry.kind === 'dtsx' ? 'file-code' : entry.kind === 'dtproj' ? 'ssis-package' : 'ssis-solution'} />
            <span className="ssis-explorer-recent-name">{entry.name}</span>
          </button>)}
        </div>}
    </div>
    <div className="ssis-pane-footer">
      <span>{isWindows ? 'Varia.SsisHost · Standby' : 'Varia.Ssis.Core · Ready'}</span>
      <span className="ssis-pane-footer-meta">0 MB</span>
    </div>
  </aside>
}

function SsisStartPanel(_props: IDockviewPanelProps) {
  const shell = useContext(SsisShellContext)!
  return <StartPage
    platform={shell.platform}
    recentEntries={shell.recentEntries}
    liveConnectionCount={shell.liveConnectionCount}
    onOpenSolution={shell.openSolution}
    onNewProject={shell.newProject}
    onImportSsisdb={shell.importSsisdb}
    onOpenStandalone={shell.openStandalone}
    onOpenRecent={shell.openRecent}
    onManageVault={shell.manageVault}
    statusNotice={shell.statusNotice}
    onDismissNotice={shell.dismissNotice}
  />
}

const components = {
  ssisExplorer: SsisExplorerPanel,
  ssisStart: SsisStartPanel
}

function syncSinglePanelHeaders(api: DockviewApi): void {
  for (const group of api.groups) {
    const hide = group.panels.length <= 1
    if (group.header.hidden !== hide) {
      group.header.hidden = hide
      group.relayout()
    }
  }
}

/**
 * Second Dockview root hosting SSIS Studio. Mounted alongside SQL Workbench inside `.workspace-stack` so switching
 * workspaces preserves both Dockview layouts without collapsing either root to `0×0`.
 */
export default function SsisStudioShell({
  active,
  recentEntries = [],
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenStandalone,
  onOpenRecent,
  onManageVault,
  onActiveLayoutChange
}: SsisStudioShellProps) {
  const { theme, connections, platform } = useWorkbench()
  const themeType = useServiceSnapshot(theme).active.type
  const liveConnectionCount = useServiceSnapshot(connections).filter(isLiveConnection).length
  const [statusNotice, setStatusNotice] = useState('')
  const activeRef = useRef(active)
  activeRef.current = active
  const onLayoutRef = useRef(onActiveLayoutChange)
  onLayoutRef.current = onActiveLayoutChange
  const subscriptionRef = useRef<{ dispose(): void } | null>(null)

  const showPendingNotice = useCallback((actionLabel: string) => {
    setStatusNotice(`${actionLabel} will connect to the local SSIS workspace service once solution loading is enabled in the next milestone.`)
  }, [])

  const contextValue = useMemo<SsisShellState>(() => ({
    platform,
    recentEntries,
    liveConnectionCount,
    statusNotice,
    dismissNotice: () => setStatusNotice(''),
    openSolution: onOpenSolution ?? (() => showPendingNotice('Open Solution / Project')),
    newProject: onNewProject ?? (() => showPendingNotice('New SSIS Project')),
    importSsisdb: onImportSsisdb ?? (() => showPendingNotice('Import from SSISDB / .ispac')),
    openStandalone: onOpenStandalone ?? (() => showPendingNotice('Open Standalone .dtsx')),
    openRecent: onOpenRecent ?? (() => showPendingNotice('Open Recent Solution')),
    manageVault: onManageVault ?? (() => showPendingNotice('Saved Project Passwords Vault'))
  }), [platform, recentEntries, liveConnectionCount, statusNotice, onOpenSolution, onNewProject, onImportSsisdb, onOpenStandalone, onOpenRecent, onManageVault, showPendingNotice])

  useEffect(() => () => { subscriptionRef.current?.dispose() }, [])

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api
    subscriptionRef.current?.dispose()
    api.addPanel({ id: 'ssis-start', title: 'Start Page', component: 'ssisStart', renderer: 'always', minimumWidth: 360, minimumHeight: 200 })
    api.addPanel({
      id: 'ssis-explorer',
      title: 'Solution Explorer',
      component: 'ssisExplorer',
      renderer: 'always',
      minimumWidth: 220,
      maximumWidth: 440,
      initialWidth: 274,
      position: { referencePanel: 'ssis-start', direction: 'left' }
    })
    syncSinglePanelHeaders(api)
    const layout = api.onDidLayoutChange(() => {
      if (!activeRef.current || api.width <= 0 || api.height <= 0) return
      syncSinglePanelHeaders(api)
      onLayoutRef.current?.()
    })
    subscriptionRef.current = { dispose: () => { layout.dispose() } }
  }, [])

  return <SsisShellContext.Provider value={contextValue}>
    <div className="ssis-studio-shell">
      <DockviewReact
        className="dock-workbench ssis-dock"
        theme={dockThemes[themeType]}
        components={components}
        defaultRenderer="always"
        disableFloatingGroups
        dndStrategy="pointer"
        proportionalLayout={false}
        onReady={onReady}
      />
    </div>
  </SsisShellContext.Provider>
}
