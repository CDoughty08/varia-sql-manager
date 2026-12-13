import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { BackendHealth, ProviderConnectionOptions } from '../../shared/contracts'
import type { ProviderId } from '../../shared/providers'
import type { ConnectionDetailField, ConnectionDetails } from '../../shared/connection-targets'
import { shellContribution, type ShellHost, type SsisShellHost } from './contributions/shell'
import { revealFinishedOutput } from './contributions/output'
import { isLiveConnection } from './services/connection-availability'
import { documentKind, documentProvider, isCustomKind, isQueryDocument, type QueryTab } from './documents'
import { useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import QueryStatusBar from './QueryStatusBar'
import EditorStatus from './EditorStatus'
import Icon from './Icon'
import ExplorerPane from './explorer/ExplorerPane'
import FilterDialog from './explorer/FilterDialog'
import DependenciesDialog from './explorer/DependenciesDialog'
import OptionsDialog from './settings/OptionsDialog'
import ObjectDialog from './dialogs/ObjectDialog'
import CreateCatalogDialog from './ssis/CreateCatalogDialog'
import SsisStudioLinkDialog from './ssis-studio/SsisStudioLinkDialog'
import ServerFilePicker from './server-files/ServerFilePicker'
import BigQueryCostPrompt from './BigQueryCostPrompt'
import MultiExecuteDialog from './dialogs/MultiExecuteDialog'
import SafetyGuardDialog from './safety/SafetyGuardDialog'
import LoadSampleDialog from './results/LoadSampleDialog'
import GoToLineDialog from './editor/GoToLineDialog'
import RecoveryDialog from './RecoveryDialog'
import ScriptingStatus from './scripting/ScriptingStatus'
import BackendBanner from './BackendBanner'
import OutputPane, { OutputAnnouncer, OutputViewSync, outputViewOf } from './results/OutputPane'
import MemoryIndicator from './results/MemoryIndicator'
import DiscardStatus from './results/DiscardStatus'
import AgentJobStatus from './agent/AgentJobStatus'
import SsisExecutionStatus from './ssis/SsisExecutionStatus'
import IndexStatus from './search/IndexStatus'
import UpdateStatus from './updates/UpdateStatus'
import AboutDialog from './about/AboutDialog'
import TitleBar from './TitleBar'
import StandardToolbar, { CommandCentre } from './ShellToolbar'
import WorkspaceSwitcher from './ssis-studio/WorkspaceSwitcher'
import SsisStudioShell from './ssis-studio/Shell'
import { activeWorkspacesFromSnapshot, solutionById, solutionDisplayName, solutionForPackage, solutionForProject } from './ssis-studio/services/workspace-collection'
import { normalizeSsisServerName } from '../../shared/ssis-studio/connections'
import { setWorkspaceHidden } from './core/pixi-lifecycle'
import { useCommandEnabled } from './core/useCommand'
import { lostHint } from './query-context'
import EditorArea from './editor-groups/EditorArea'
import DockWorkspace, { type WorkspaceHandle } from './DockWorkspace'
import ConnectDialog from './ConnectDialog'
import { busyRequestNotice, nextConnectReconnecting, planConnectRequest, type ConnectIncomingRequest, type ConnectRequestTrigger } from './connect-form'
import ConnectionDetailsDialog from './ConnectionDetailsDialog'
import DisconnectDialog from './disconnect/DisconnectDialog'
import { detailsOf, type ConnectionAttempt, type TargetConnectionInfo } from './services/connections'
import { executePendingQuery, finishConnectionDetails, needsDetailsConfirmation, withChangedDetails, yieldReviewToClose, type OpenedConnection } from './services/connection-opening'
import { acceptInteractiveConnection, interactiveConnectChangedMessage } from './services/connection-receipts'
import type { ReconnectFailure } from './services/startup-reconnect'
import { focusWhenDrawn } from './core/modal'
import { guardModals } from './core/modal-guard'
import { nextFrame } from './core/frame'
import { watchModals, windows } from './core/windows'
import { statusBarAppearance } from './status-bar-appearance'
import EnvironmentDialog from './EnvironmentDialog'
import EnvironmentTag from './EnvironmentTag'
import { environmentTag } from '../../shared/environments'
import ThemeNotice from './ThemeNotice'
import QuickInput from './quickinput/QuickInput'
import PeekCard from './explorer/PeekCard'
import MenuLayer from './menus/MenuLayer'
import Toasts from './kit/Toasts'
import NotificationBell from './kit/NotificationBell'
import StateChipPopover from './kit/StateChipPopover'
import { minimapVisibilityStore } from './ssis-studio/canvas/minimap-visibility'
import { connectionDefaults } from '../../shared/connections'

export { statusBarAppearance }

const emptyTab: QueryTab = { id: '', name: '', dirty: false, savedVersionId: null, database: 'master' }
function errorText(error: unknown): string { return error instanceof Error ? error.message : 'The operation failed.' }
/** A callback with a stable identity that always runs the latest render's logic, so memoized panes skip unrelated renders. */
function useStableCallback<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const latest = useRef(callback)
  latest.current = callback
  return useCallback((...args: A) => latest.current(...args), [])
}

/** Whether a live reconnect target may reattach to `tab` (never hijacks multi-target tabs or tabs with no targetId). */
export function canReattachTabOnReconnect(
  tab: Pick<QueryTab, 'multiMode' | 'targetId' | 'kind'> | undefined,
  lost: { readonly targetId?: string }
): boolean {
  return !!tab && !tab.multiMode && !!tab.targetId && tab.targetId === lost.targetId && isQueryDocument(tab)
}

function resolveToastDocument(): Document | undefined {
  const activeDoc = windows.activeDocument()
  if (!activeDoc || activeDoc.defaultView?.closed) return typeof document !== 'undefined' ? document : undefined
  if (typeof document !== 'undefined' && activeDoc === document) return document
  if (activeDoc.querySelector('.popout-window') && !activeDoc.querySelector('.dialog-window-root')) return activeDoc
  return typeof document !== 'undefined' ? document : activeDoc
}

function AppToasts() {
  const { notifications, documents, workspace } = useWorkbench()
  const toasts = useServiceSnapshot(notifications)
  const activeWorkspace = useServiceSelector(workspace, snapshot => snapshot.active)
  const minimapCount = useServiceSnapshot(minimapVisibilityStore)
  const [targetDoc, setTargetDoc] = useState<Document | undefined>(() => resolveToastDocument())

  useEffect(() => {
    const sync = () => setTargetDoc(resolveToastDocument())
    sync()
    const sub = windows.onDidChangeActive(sync)
    return () => sub.dispose()
  }, [])

  const focusFallback = useCallback(() => {
    if (!targetDoc || (typeof document !== 'undefined' && targetDoc === document) || targetDoc.querySelector('.query-popout-window')) {
      documents.focusActive()
      return
    }
    const target = targetDoc.querySelector<HTMLElement>('.popout-body [tabindex="0"], .popout-body button:not(:disabled), .popout-body input:not(:disabled), .popout-dock')
    target?.focus({ preventScroll: true })
  }, [documents, targetDoc])

  const isMain = !targetDoc || targetDoc.defaultView?.closed || (typeof document !== 'undefined' && targetDoc === document)
  const minimapVisible = isMain && activeWorkspace === 'ssis' && minimapCount > 0
  const element = <Toasts snapshot={toasts} notifications={notifications} focusFallback={focusFallback} minimapVisible={minimapVisible} />
  if (isMain || !targetDoc?.body) return element
  return createPortal(element, targetDoc.body)
}

function GlobalNotificationBridge() {
  const { files, commands, notifications } = useWorkbench()
  const { error: fileError, kind: fileKind } = useServiceSnapshot(files)
  const { error: commandError, kind: commandKind } = useServiceSnapshot(commands)

  useEffect(() => {
    if (fileError) {
      notifications.notify({
        key: 'global:file',
        severity: fileKind === 'warning' ? 'warning' : 'error',
        priority: 'high',
        autoHide: false,
        message: fileError,
        onDismiss: () => files.clearError()
      })
    } else {
      notifications.dismissByKey('global:file', { silent: true })
    }
  }, [files, fileError, fileKind, notifications])

  useEffect(() => {
    if (commandError) {
      notifications.notify({
        key: 'global:command',
        severity: commandKind === 'warning' ? 'warning' : 'error',
        priority: 'high',
        autoHide: false,
        message: commandError,
        onDismiss: () => commands.clearError()
      })
    } else {
      notifications.dismissByKey('global:command', { silent: true })
    }
  }, [commands, commandError, commandKind, notifications])

  return null
}

function AppServiceDialogs() {
  const workbench = useWorkbench()
  const filterFolder = useServiceSnapshot(workbench.explorer.filterDialog)
  const optionsDialog = useServiceSnapshot(workbench.settings.dialog)
  const editorDialogs = useServiceSnapshot(workbench.editorDialogs)
  const recoveryOpen = useServiceSelector(workbench.recovery, snapshot => snapshot.open)
  return <>
    {filterFolder !== undefined && <FilterDialog key={filterFolder} folderId={filterFolder} />}
    {optionsDialog.open && <OptionsDialog page={optionsDialog.page} setting={optionsDialog.setting} />}
    {editorDialogs.goToLine && <GoToLineDialog key={editorDialogs.goToLineSeq ?? editorDialogs.goToLine.tabId} request={editorDialogs.goToLine} />}
    {recoveryOpen && <RecoveryDialog />}
  </>
}

function AppTitleBar({ activeWorkspace, ssisEnabled }: { readonly activeWorkspace: string; readonly ssisEnabled: boolean }) {
  const workbench = useWorkbench()
  const { documents, commands } = workbench
  const activeId = useServiceSelector(documents, snapshot => snapshot.activeId)
  const mainTitleTabId = useServiceSelector(workbench.editorGroups, snapshot => {
    if (!snapshot.groups.some(group => !!group.windowId)) return activeId
    const mainGroups = snapshot.groups.filter(group => !group.windowId)
    const current = mainGroups.find(group => group.id === snapshot.activeGroup) ?? mainGroups.find(group => group.activeInWindow) ?? mainGroups[0]
    return current?.active ?? current?.documents[0] ?? ''
  })
  const mainTabTitle = useServiceSelector(documents, snapshot => {
    const tab = mainTitleTabId ? snapshot.documents.find(item => item.id === mainTitleTabId) : undefined
    return tab?.id ? `${tab.dirty ? '* ' : ''}${tab.name}` : ''
  })
  const windowTitle = activeWorkspace === 'ssis'
    ? 'SSIS Studio — Varia SQL Manager'
    : mainTabTitle ? `${mainTabTitle} — Varia SQL Manager` : 'Varia SQL Manager'
  const canConnect = useCommandEnabled('connection.connect')
  useEffect(() => {
    document.title = windowTitle
  }, [windowTitle])
  const ssisHeaderActions = activeWorkspace === 'ssis' ? <div className="header-toolbar" role="toolbar" aria-label="SSIS Studio actions">
    <button type="button" className="ui-button icon-button" aria-label="Connect to Server" title="Connect to Server…" disabled={!canConnect}
      onClick={() => void commands.execute('connection.connect', undefined, 'toolbar')}><Icon name="plug" /></button>
    <button type="button" className="ui-button icon-button" aria-label="Options" title="Options…"
      onClick={() => void commands.execute('preferences.options', undefined, 'toolbar')}><Icon name="settings-gear" /></button>
  </div> : null
  return <TitleBar
    title={windowTitle}
    switcher={ssisEnabled ? <WorkspaceSwitcher /> : undefined}
    center={<CommandCentre />}
    actions={activeWorkspace === 'ssis' ? ssisHeaderActions : <StandardToolbar />}
  />
}

function EditorQueryStatusBar({ versions }: { readonly versions?: string }) {
  const workbench = useWorkbench()
  const active = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(tab => tab.id === snapshot.activeId) ?? emptyTab)
  const connection = useServiceSelector(workbench.connections, list => active.connectionId ? list.find(value => value.id === active.connectionId) : undefined)
  if (!active.id || isCustomKind(documentKind(active))) return null
  return <QueryStatusBar tab={active} connection={connection} versions={versions} variant="bar" compact={false} />
}

function SsisFooterSegments() {
  const workbench = useWorkbench()
  const ssisWorkspace = useServiceSelector(workbench.ssisStudio, snapshot => snapshot.workspace)
  const ssisWorkspaces = useServiceSelector(workbench.ssisStudio, snapshot => activeWorkspacesFromSnapshot(snapshot))
  const activeDoc = useServiceSelector(workbench.ssisDocuments, snapshot => snapshot.documents.find(d => d.id === snapshot.activeId))
  const busy = useServiceSelector(workbench.ssisStudio, snapshot => snapshot.busy)
  const [restrictedOpen, setRestrictedOpen] = useState(false)
  const activeSolution = useMemo(() => {
    if (activeDoc) {
      const resolved = (activeDoc.solutionId ? solutionById(ssisWorkspaces, activeDoc.solutionId) : undefined)
        ?? (activeDoc.projectId ? solutionForProject(ssisWorkspaces, activeDoc.projectId) : undefined)
        ?? (activeDoc.packageId ? solutionForPackage(ssisWorkspaces, activeDoc.packageId) : undefined)
      if (resolved) return resolved
    }
    return ssisWorkspace
  }, [activeDoc, ssisWorkspace, ssisWorkspaces])
  const accent = useConnectionAccent(activeSolution.kind !== 'none' ? activeSolution.color : undefined)
  const activeLabel = activeSolution.kind !== 'none' ? solutionDisplayName(activeSolution) : ''
  const ssisHostLabel = workbench.platform === 'win32'
    ? `Varia.SsisHost · ${ssisWorkspace.hostState.status === 'ready' ? 'Ready' : ssisWorkspace.hostState.status === 'starting' ? 'Starting' : 'Standby'}`
    : 'Varia.Ssis.Core · Cross-Platform'

  useEffect(() => {
    if (activeSolution.kind === 'none' || activeSolution.trusted) setRestrictedOpen(false)
  }, [activeSolution.kind, activeSolution.trusted])

  return <>
    <span className="ssis-status-segment"><span className={`status-dot ${ssisWorkspace.hostState.status === 'ready' ? 'online' : ''}`} aria-hidden="true" />{ssisHostLabel}</span>
    {activeSolution.kind !== 'none' && (activeSolution.trusted
      ? <span
          className="ssis-status-segment ssis-status-solution"
          title={activeSolution.alias ? `${activeSolution.alias} (${activeSolution.name}) — ${activeSolution.displayLocation}` : activeSolution.displayLocation}
        >
          {accent && <span className="ssis-sol-color-dot" style={{ backgroundColor: accent }} aria-hidden="true" />}
          <span>{activeLabel} · Trusted</span>
        </span>
      : <StateChipPopover
          open={restrictedOpen}
          onOpenChange={setRestrictedOpen}
          tone="warning"
          placement="above"
          align="start"
          dismissOnOutsideClick
          dismissOnModal
          triggerClassName="ssis-status-segment ssis-status-solution ssis-restricted-chip"
          triggerTitle="Workspace is in Restricted Mode. Click to review trust options."
          triggerContent={<>
            {accent && <span className="ssis-sol-color-dot" style={{ backgroundColor: accent }} aria-hidden="true" />}
            <Icon name="warning" />
            <span>{activeLabel} · Restricted Mode</span>
          </>}
          popoverClassName="ssis-restricted-popover"
          popoverRole="dialog"
          popoverAriaLabel="Restricted Mode"
        >
          <div className="ssis-restricted-popover-body">
            <Icon name="warning" className="state-chip-popover-icon" />
            <div className="ssis-restricted-popover-copy">
              <strong>{activeLabel} is in Restricted Mode</strong>
              <span>Build, C# script compilation, live COM validation, and local execution are disabled until you trust this folder.</span>
            </div>
          </div>
          <div className="ssis-restricted-popover-actions">
            <button type="button" className="ui-button primary" disabled={busy} onClick={() => { setRestrictedOpen(false); void workbench.ssisStudio.trustWorkspace(activeSolution.solutionId ? { solutionId: activeSolution.solutionId } : undefined) }}>Trust Folder</button>
          </div>
        </StateChipPopover>)}
    {ssisWorkspaces.length > 1 && <span className="ssis-status-segment ssis-status-solution-count" data-ssis-solution-count={ssisWorkspaces.length}>
      {ssisWorkspaces.length} solutions
    </span>}
    <span className="ssis-status-spacer" />
    <ScriptingStatus /><IndexStatus /><AgentJobStatus /><SsisExecutionStatus />
    <span className="ssis-status-segment">SSIS Studio</span>
    <UpdateStatus />
  </>
}

function SqlFooterSegments({ queryStatusBar, queryStatus }: { readonly queryStatusBar: boolean; readonly queryStatus: ReactNode }) {
  return <>
    {!queryStatusBar && queryStatus}<ScriptingStatus /><IndexStatus /><EditorStatus /><DiscardStatus /><MemoryIndicator /><UpdateStatus /><AgentJobStatus /><SsisExecutionStatus />
  </>
}

function AppStatusBar({ activeWorkspace, versions }: { readonly activeWorkspace: string; readonly versions?: string }) {
  const workbench = useWorkbench()
  const { state: backendState, notice: backendNotice } = useServiceSnapshot(workbench.backend)
  const active = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(tab => tab.id === snapshot.activeId) ?? emptyTab)
  const connections = useServiceSnapshot(workbench.connections)
  const rememberedTargets = useServiceSnapshot(workbench.targets)
  const activeRunning = useServiceSelector(workbench.queries, snapshot => !!snapshot[active.id]?.running)
  const queryStatusBar = useServiceSelector(workbench.shellOptions, snapshot => snapshot.queryStatusBar)
  const activeKind = documentKind(active), isQuery = activeKind === 'sql', isCustom = isCustomKind(activeKind)
  const connection = connections.find(value => value.id === active.connectionId)
  const liveConnection = isLiveConnection(connection) ? connection : undefined
  const activeMultiConnected = active.multiMode
    ? active.multiMode === 'cross'
      ? (active.multiTargets ?? []).some(target => target.enabled && target.provider === 'sqlserver' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
        && (active.multiTargets ?? []).some(target => target.enabled && target.provider === 'bigquery' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
      : (active.multiTargets ?? []).some(target => target.enabled && !!target.connectionId && workbench.connections.isLive(target.connectionId))
    : false
  const activeConnected = active.multiMode ? activeMultiConnected : !!liveConnection
  const backendDown = backendState.status !== 'ready' && backendState.status !== 'starting'
  const statusAppearance = statusBarAppearance(active, connection, connections, rememberedTargets)
  const accent = useConnectionAccent(statusAppearance.accentColor)
  const ssisWorkspace = useServiceSelector(workbench.ssisStudio, snapshot => snapshot.workspace)
  const ssisWorkspaces = useServiceSelector(workbench.ssisStudio, snapshot => activeWorkspacesFromSnapshot(snapshot))
  const activeSsisDoc = useServiceSelector(workbench.ssisDocuments, snapshot => snapshot.documents.find(d => d.id === snapshot.activeId))
  const activeSsisSolution = useMemo(() => {
    if (activeSsisDoc) {
      const resolved = (activeSsisDoc.solutionId ? solutionById(ssisWorkspaces, activeSsisDoc.solutionId) : undefined)
        ?? (activeSsisDoc.projectId ? solutionForProject(ssisWorkspaces, activeSsisDoc.projectId) : undefined)
        ?? (activeSsisDoc.packageId ? solutionForPackage(ssisWorkspaces, activeSsisDoc.packageId) : undefined)
      if (resolved) return resolved
    }
    return ssisWorkspace
  }, [activeSsisDoc, ssisWorkspace, ssisWorkspaces])
  const ssisAccent = useConnectionAccent(activeSsisSolution.kind !== 'none' ? activeSsisSolution.color : undefined)
  const effectiveAccent = activeWorkspace === 'ssis' ? ssisAccent : accent
  const statusEnvironmentTag = environmentTag(statusAppearance.environment)
    ? <span className="status-environment"><span className="visually-hidden">Active connection environment: </span><EnvironmentTag environment={statusAppearance.environment} place="status" about={statusAppearance.environmentAbout} /></span>
    : null
  const compactConnection = backendState.status === 'ready' && !backendNotice && activeConnected && isQuery && !queryStatusBar
  const queryStatus = active.id && !isCustom ? <QueryStatusBar tab={active} connection={connection} versions={versions} variant={queryStatusBar ? 'bar' : 'segment'} compact={compactConnection} /> : null
  const backendTooltip = backendState.status === 'ready' ? ['SQL backend: ' + backendState.runtime, versions].filter(Boolean).join('\n') : undefined
  const sqlDataState = backendDown ? 'error' : activeRunning ? 'executing' : !activeConnected ? 'disconnected' : 'ready'

  return <footer className="status-bar" aria-label="Status bar"
    data-state={activeWorkspace === 'ssis' ? (backendDown ? 'error' : 'ready') : sqlDataState}
    data-ssis-accent={activeWorkspace === 'ssis' && ssisAccent ? '' : undefined}
    style={effectiveAccent ? { borderTop: `2px solid ${effectiveAccent}` } : undefined}>
    {activeWorkspace === 'sql' && compactConnection ? statusEnvironmentTag : null}
    <BackendBanner compact={activeWorkspace === 'sql' && compactConnection} tooltip={backendTooltip} />
    {activeWorkspace === 'sql' && !compactConnection ? statusEnvironmentTag : null}
    {activeWorkspace === 'ssis' ? <SsisFooterSegments /> : <SqlFooterSegments queryStatusBar={queryStatusBar} queryStatus={queryStatus} />}
    <ThemeNotice />
    <NotificationBell />
  </footer>
}

export default function App() {
  const workbench = useWorkbench()
  const { documents, queries, targets } = workbench
  const activeId = useServiceSelector(documents, snapshot => snapshot.activeId)
  const activeKind = useServiceSelector(documents, snapshot => documentKind(snapshot.documents.find(tab => tab.id === snapshot.activeId) ?? emptyTab))
  const activeConnSpec = useServiceSelector(documents, snapshot => {
    const tab = snapshot.documents.find(item => item.id === snapshot.activeId)
    if (!tab) return ''
    if (!tab.multiMode) return `s:${tab.connectionId ?? ''}`
    return `m:${tab.multiMode}:${(tab.multiTargets ?? []).map(item => `${item.enabled ? 1 : 0}:${item.provider}:${item.connectionId ?? ''}`).join(',')}`
  })
  const readyGeneration = useServiceSelector(workbench.backend, snapshot => snapshot.state.status === 'ready' ? snapshot.state.generation : 0)
  const [health, setHealth] = useState<BackendHealth>()
  const statusTop = useServiceSelector(workbench.settings, snapshot => snapshot.values['textEditor.statusBar.location'] === 'top')
  const queryStatusBar = useServiceSelector(workbench.shellOptions, snapshot => snapshot.queryStatusBar)
  const activeWorkspace = useServiceSelector(workbench.workspace, snapshot => snapshot.active)
  const ssisEnabled = useServiceSelector(workbench.workspace, snapshot => snapshot.ssisEnabled)
  const [explorerError, setExplorerError] = useState('')
  const appRef = useRef<HTMLDivElement>(null)
  const sqlLayerRef = useRef<HTMLDivElement>(null)
  const ssisLayerRef = useRef<HTMLDivElement>(null)
  const lastFocusByWorkspaceRef = useRef<{ sql: HTMLElement | null; ssis: HTMLElement | null }>({ sql: null, ssis: null })
  const prevWorkspaceRef = useRef(activeWorkspace)
  const pendingBridgeSqlRef = useRef<{ readonly sql: string; readonly database?: string } | undefined>(undefined)
  // 0 while Connect is closed; each open/reconnect request increments it, raising the existing window when open.
  const [showConnect, setShowConnect] = useState(0)
  const [initialConnectFailure, setInitialConnectFailure] = useState<ReconnectFailure>()
  const showConnectRef = useRef(0)
  showConnectRef.current = showConnect
  // Incoming Reconnect / Execute / Activity Monitor requests while Connect is already open; App commits their pending
  // state only when ConnectDialog accepts them, so an in-flight connect or unsaved edits are never disrupted.
  const [incomingConnect, setIncomingConnect] = useState<ConnectIncomingRequest>()
  const connectRequestSeq = useRef(0)
  // 0 while About is closed; each Help › About counts up, raising its window when it is already open.
  const [showAbout, setShowAbout] = useState(0)
  const [options, setOptions] = useState<ProviderConnectionOptions>(() => connectionDefaults(workbench.platform))
  // The lost connection that the open Connect dialog replaces.
  const [reconnecting, setReconnecting] = useState<string>()
  const [detailsReview, setDetailsReview] = useState<OpenedConnection>()
  const [detailsReviewNotice, setDetailsReviewNotice] = useState('')
  const detailsReviewRef = useRef<OpenedConnection | undefined>(undefined)
  detailsReviewRef.current = detailsReview
  // A close or reload drops the review as Cancel would, rather than be refused while its handoff is open.
  useEffect(() => {
    if (!detailsReview) return
    return yieldReviewToClose(detailsReview, () => {
      if (detailsReviewRef.current !== detailsReview) return
      detailsReviewRef.current = undefined
      setDetailsReviewNotice('')
      setDetailsReview(current => current === detailsReview ? undefined : current)
    })
  }, [detailsReview])
  // The connected server whose Environment dialog is open.
  const [environmentFor, setEnvironmentFor] = useState<string>()
  // The query that Execute (or Execute Current Statement) opened the Connect dialog for: it runs once connected.
  const [pendingExecute, setPendingExecute] = useState<string>()
  const [pendingExecuteKind, setPendingExecuteKind] = useState<'batch' | 'statement'>()
  // Activity Monitor ran with no server connected: it opens on the connection the Connect dialog makes.
  const [pendingMonitor, setPendingMonitor] = useState(false)
  const [connectEngine, setConnectEngine] = useState<ProviderId | undefined>()
  const workspaceRef = useRef<WorkspaceHandle | null>(null)
  const ssisShellHostRef = useRef<SsisShellHost | null>(null)
  const registerSsisShellHost = useCallback((host: SsisShellHost | null) => {
    ssisShellHostRef.current = host
  }, [])
  // An XML, JSON or plan value opened from the results: no server, database, or results of its own. A table designer,
  // Database Properties, SSIS properties, an Activity Monitor and Integration Services Operations have a server, but it is their own: none has a query bar.
  const isQuery = activeKind === 'sql'
  const queryInSplit = useServiceSelector(workbench.editorGroups, ({ groups }) => groups.length > 1
    && groups.some(group => group.active && isQueryDocument(documents.get(group.active))))
  useLayoutEffect(() => {
    setWorkspaceHidden('sql', activeWorkspace !== 'sql')
    setWorkspaceHidden('ssis', activeWorkspace !== 'ssis')
  }, [activeWorkspace])
  // Gate disabling `ssisStudio.enabled` through the dirty-document guard and clean deactivation reset (P0-03).
  useEffect(() => {
    return workbench.workspace.setSsisDeactivateGuard(async () => {
      const allowed = await workbench.ssisStudio.confirmAllDirty()
      if (!allowed) {
        await workbench.settings.update({ 'ssisStudio.enabled': true })
        return false
      }
      await workbench.ssisStudio.deactivate()
      return true
    })
  }, [workbench])
  // Remember the last focused element inside each workspace layer so switching workspaces restores keyboard focus cleanly (P2-31).
  useEffect(() => {
    const trackFocus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (sqlLayerRef.current?.contains(target)) lastFocusByWorkspaceRef.current.sql = target
      else if (ssisLayerRef.current?.contains(target)) lastFocusByWorkspaceRef.current.ssis = target
    }
    document.addEventListener('focusin', trackFocus, true)
    return () => document.removeEventListener('focusin', trackFocus, true)
  }, [])
  useEffect(() => {
    if (prevWorkspaceRef.current === activeWorkspace) return
    prevWorkspaceRef.current = activeWorkspace
    const activeLayer = activeWorkspace === 'ssis' ? ssisLayerRef.current : sqlLayerRef.current
    if (!activeLayer) return
    const current = document.activeElement
    if (current instanceof HTMLElement && activeLayer.contains(current)) return
    const remembered = lastFocusByWorkspaceRef.current[activeWorkspace]
    if (remembered && remembered.isConnected && activeLayer.contains(remembered)) {
      remembered.focus()
      return
    }
    if (activeWorkspace === 'sql') {
      documents.focusActive()
    } else {
      const fallback = activeLayer.querySelector<HTMLElement>('[data-ssis-solution-explorer] [tabindex="0"], [data-ssis-solution-explorer], button:not(:disabled), [tabindex="0"]')
      fallback?.focus()
    }
  }, [activeWorkspace, documents])
  // Narrow connection facts for the active document so unrelated connection changes never re-render App or DockWorkspace.
  const activeConnFacts = useServiceSelector(workbench.connections, list => {
    if (!activeConnSpec) return '|0|0'
    if (activeConnSpec.startsWith('s:')) {
      const id = activeConnSpec.slice(2)
      const conn = id ? list.find(value => value.id === id) : undefined
      const liveId = isLiveConnection(conn) ? conn.id : ''
      return `${liveId}|${liveId ? 1 : 0}|${conn?.lost ? 1 : 0}`
    }
    const tab = documents.get(activeId)
    if (!tab?.multiMode) return '|0|0'
    const connected = tab.multiMode === 'cross'
      ? (tab.multiTargets ?? []).some(target => target.enabled && target.provider === 'sqlserver' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
        && (tab.multiTargets ?? []).some(target => target.enabled && target.provider === 'bigquery' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
      : (tab.multiTargets ?? []).some(target => target.enabled && !!target.connectionId && workbench.connections.isLive(target.connectionId))
    return `|${connected ? 1 : 0}|0`
  })
  const [liveConnectionId, connectedFlag, lostFlag] = activeConnFacts.split('|')
  const activeConnected = connectedFlag === '1'
  const activeLost = lostFlag === '1'
  // A document that is not a query has no output: it takes the docked output's space while it is active (DockWorkspace).
  // Only a change between a query and such a document decides again, so output the user showed over one (Plan history's
  // Open saved plan… opens another) stays until a query is active. A query shown in another editor group keeps it, so
  // moving between the two does not resize the editor each time.
  const yieldsOutput = !!activeId && !isQuery && !queryInSplit
  useEffect(() => { workspaceRef.current?.yieldOutput(yieldsOutput) }, [yieldsOutput])
  const versions = health ? `SMO ${health.smoVersion} / SqlClient ${health.sqlClientVersion}` : undefined

  /** The output view the active query shows, whose panel revealing the output shows. */
  const activeOutputView = useStableCallback(() => {
    const tabId = documents.getSnapshot().activeId
    return outputViewOf(workbench.results.getSnapshot()[tabId], workbench.queries.getSnapshot()[tabId]?.estimated, !!workbench.queryPlans.getSnapshot()[tabId])
  })
  const disconnectServer = useStableCallback((id: string, remove?: boolean) => disconnect(id, remove))
  const triggerConnect = useCallback((trigger: ConnectRequestTrigger, failure?: ReconnectFailure) => {
    const plan = planConnectRequest(showConnectRef.current > 0, !!detailsReviewRef.current, ++connectRequestSeq.current, trigger, connectionDefaults(workbench.platform))
    if (plan.action === 'open') {
      showConnectRef.current = 1
      setInitialConnectFailure(failure)
      setReconnecting(plan.reconnecting)
      setOptions(plan.options)
      setConnectEngine(plan.engine)
      setPendingExecute(plan.pendingExecute)
      setPendingExecuteKind(plan.pendingExecuteKind)
      setPendingMonitor(plan.pendingMonitor)
      pendingBridgeSqlRef.current = plan.pendingBridgeSql
      setIncomingConnect(undefined)
      setShowConnect(1)
      return
    }
    setShowConnect(count => count + 1)
    if (plan.action === 'raise' && plan.ignoredKind) setDetailsReviewNotice(busyRequestNotice(plan.ignoredKind))
    if (plan.action === 'incoming') {
      setIncomingConnect(plan.request)
    }
  }, [])
  const selectConnectionRoot = useCallback((connectionId: string) => {
    const root = workbench.explorer.rootIds.find(id => workbench.explorer.node(id)?.connectionId === connectionId)
    if (root !== undefined) workbench.explorer.select(root, { reveal: true })
  }, [workbench])
  const reviewConnectionDetails = useCallback((opened: OpenedConnection) => {
    detailsReviewRef.current = opened
    setDetailsReviewNotice('')
    setDetailsReview(opened)
  }, [])
  // Stable for the app's lifetime; it reaches the dock workspace through its ref.
  const shellHost = useMemo<ShellHost>(() => ({
    disconnect: disconnectServer,
    removeConnection: id => { void disconnectServer(id, true) },
    reveal: (pane, options) => workspaceRef.current?.reveal(pane, options),
    revealOutput: options => workspaceRef.current?.revealOutput(activeOutputView(), options),
    toggleOutput: () => workspaceRef.current?.toggleOutput(activeOutputView()) ?? 'shown',
    manageLayouts: mode => workspaceRef.current?.manage(mode),
    resetLayout: () => workspaceRef.current?.reset(),
    showConnect: () => triggerConnect({ kind: 'open' }),
    reconnect: async id => {
      const lost = workbench.connections.get(id)
      if (!lost) return
      const tab = documents.active
      if (workbench.connections.isLive(lost.id)) {
        if (canReattachTabOnReconnect(tab, lost)) void targets.changeConnection(tab!.id, lost.id)
        return
      }
      const target = lost.targetId && workbench.connectionTargets.get(lost.targetId)
      const trigger: ConnectRequestTrigger = {
        kind: 'reconnect', reconnecting: id, targetId: target ? target.id : undefined,
        options: lost.options, autoReconnect: workbench.connections.details(id)?.autoReconnect
      }
      const state = workbench.backend.getSnapshot().state
      if (target && target.inExplorer && !showConnectRef.current && state.status === 'ready') {
        const seq = ++connectRequestSeq.current, input = windows.inputRevision
        const result = await workbench.startupReconnect.reconnect(target.id, state.generation)
        if (seq !== connectRequestSeq.current) {
          if (result.status === 'review') result.opened.association?.abandon()
          return
        }
        if (result.status === 'cancelled') return
        if (result.status === 'failed') { setExplorerError(result.failure.error); return }
        if (result.status === 'connected') {
          setExplorerError(result.warning ?? '')
          if (input === windows.inputRevision) {
            selectConnectionRoot(result.connectionId)
            focusWhenDrawn(nextFrame, () => workspaceRef.current?.reveal('explorer', { focus: true }), { preserveUserInput: true })
          }
          return
        }
        if (result.status === 'review') {
          if (!result.opened.association?.current()) { result.opened.association?.abandon(); return }
          triggerConnect(trigger)
          setExplorerError(result.warning ?? '')
          reviewConnectionDetails(result.opened)
        } else triggerConnect(trigger, result.failure)
        return
      }
      triggerConnect(trigger)
    },
    editEnvironment: id => setEnvironmentFor(id),
    closePane: pane => workspaceRef.current?.close(pane),
    paneLocation: pane => workspaceRef.current?.location(pane) ?? 'closed',
    dockPaneAt: (pane, side) => workspaceRef.current?.dockAt(pane, side),
    tabPaneWith: (pane, other) => workspaceRef.current?.tabWith(pane, other),
    movePaneToWindow: pane => workspaceRef.current?.moveToWindow(pane),
    movePaneToMainWindow: pane => workspaceRef.current?.moveToMainWindow(pane)
  }), [disconnectServer, workbench, activeOutputView, triggerConnect, selectConnectionRoot, reviewConnectionDetails])
  // Readiness comes from main's backend state; health only fills the status bar tooltip, once per generation.
  useEffect(() => {
    if (!readyGeneration) return
    let disposed = false
    void window.varia.health().then(result => { if (!disposed && result.ok) setHealth(result.value) }, () => {})
    return () => { disposed = true }
  }, [readyGeneration])
  useEffect(() => {
    // Register the React-only shell commands and attach the dock workspace's layout-close hooks while App is mounted.
    // window.close, onCommand and onFilesOpened live on the workbench itself so a render fault never tears down exit.
    const contribution = shellContribution(workbench, shellHost, () => ssisShellHostRef.current)
    const layout = workbench.attachLayoutHost({
      flushLayout: async () => { await workspaceRef.current?.flush(true) },
      layoutCloseCancelled: () => { workspaceRef.current?.closeCancelled() }
    })
    return () => { layout.dispose(); contribution.dispose() }
  }, [workbench, shellHost])
  useEffect(() => {
    const subscription = workbench.events.subscribe(event => {
      // As in SSMS, executing shows the results (even when Ctrl+R hid them); background tabs must not steal the editor.
      if (event.type === 'query.started' && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput(activeOutputView())
      if (event.type === 'query.finished') revealFinishedOutput(workbench, event.tabId, event.queryId, () => workspaceRef.current?.revealOutput(activeOutputView()))
      if (event.type === 'query.outputSelected' && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput(event.view)
      if (event.type === 'query.estimateStarted' && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput('plan')
      if (event.type === 'documents.activated' && !workbench.editorGroups.isPoppedOut(event.tabId)) workspaceRef.current?.reveal('editor')
      if (event.type === 'documents.closed' && !workbench.editorGroups.isPoppedOut(documents.getSnapshot().activeId)) workspaceRef.current?.reveal('editor')
      // Execute on a query with no connection: connect first, as SSMS does, then run it.
      if (event.type === 'query.connectRequested') {
        const tab = documents.get(event.tabId), remembered = tab?.targetId ? workbench.connections.get(tab.targetId) : undefined
        triggerConnect({
          kind: 'execute', pendingExecute: event.tabId, ...(event.mode ? { pendingExecuteKind: event.mode } : {}), reconnecting: remembered?.targetId,
          targetId: remembered && workbench.connectionTargets.get(remembered.targetId ?? '') ? remembered.targetId : undefined,
          options: remembered?.options, engine: documentProvider(tab) || undefined, autoReconnect: remembered ? workbench.connections.details(remembered.id)?.autoReconnect : undefined
        })
      }
      if (event.type === 'activity.connectRequested') triggerConnect({ kind: 'monitor', engine: 'sqlserver' })
      if (event.type === 'ssis.openInSqlWorkbench') {
        const { plan } = event
        const initialSql = plan.initialSql ?? ''
        const wantServer = normalizeSsisServerName(plan.server)
        const wantAuth = plan.authentication
        const wantUser = plan.user?.trim().toLowerCase() ?? ''
        const liveMatch = workbench.connections.liveSqlServer().find(conn => {
          if (conn.options.provider === 'bigquery') return false
          if (normalizeSsisServerName(conn.options.server) !== wantServer) return false
          if (conn.options.authentication !== wantAuth) return false
          if (wantAuth === 'sql') {
            return (conn.options.username?.trim().toLowerCase() ?? '') === wantUser
          }
          return true
        })
        if (typeof window !== 'undefined') window.focus()
        if (liveMatch) {
          pendingBridgeSqlRef.current = undefined
          selectConnectionRoot(liveMatch.id)
          workspaceRef.current?.reveal('explorer')
          documents.newQuery(initialSql, undefined, liveMatch.id, plan.database || liveMatch.database)
        } else {
          triggerConnect({
            kind: 'bridge',
            engine: 'sqlserver',
            options: plan.options,
            ...(initialSql ? { pendingBridgeSql: { sql: initialSql, database: plan.database } } : {})
          })
        }
      }
      if (event.type === 'help.aboutRequested') setShowAbout(count => count + 1)
    })
    return () => subscription.dispose()
  }, [workbench, documents, triggerConnect])
  // While any main-document modal is open, background workbench surfaces stay inert and backdrop presses keep focus inside it.
  // Keep one persistent guard across workspace switches so inert state is never reset; update observed roots below.
  const modalGuardRef = useRef<ReturnType<typeof guardModals> | null>(null)
  useEffect(() => {
    const directRoots = [document.body, appRef.current, sqlLayerRef.current].filter((node): node is HTMLElement => !!node)
    const subtreeRoots = activeWorkspace === 'ssis' && ssisLayerRef.current ? [ssisLayerRef.current] : []
    const guard = guardModals(document, { directRoots, subtreeRoots })
    modalGuardRef.current = guard
    return () => { modalGuardRef.current = null; guard.dispose() }
  }, [])
  // Dialogs over the main window (MultiExecuteDialog, BigQueryCostPrompt, Disconnect, Recovery, etc.): one opened while
  // working in any popout (panel or OS query window) brings the main window to the front so the popout never looks frozen.
  // Watch direct modal containers (subtree: false) in SQL Workbench so grid scroll & editor DOM churn never sweeps the DOM.
  useEffect(() => {
    const directRoots = [document.body, appRef.current, sqlLayerRef.current].filter((node): node is HTMLElement => !!node)
    const subtreeRoots = activeWorkspace === 'ssis' && ssisLayerRef.current ? [ssisLayerRef.current] : []
    modalGuardRef.current?.setRoots({ directRoots, subtreeRoots })
    const raise = watchModals(document, () => { if (windows.active() !== window) window.focus() }, { directRoots, subtreeRoots })
    return () => { raise.dispose() }
  }, [activeWorkspace, ssisEnabled])
  async function connected(info: TargetConnectionInfo, chosen: ProviderConnectionOptions, preference: ConnectionDetails['autoReconnect'], attempt: ConnectionAttempt, requestId: string, signal: AbortSignal, changedDetails: readonly ConnectionDetailField[] = []) {
    const opened = await acceptInteractiveConnection({ api: window.varia, connections: workbench.connections, documents, info, options: chosen, details: detailsOf(chosen, preference), attempt, requestId, signal })
    if (!opened) {
      if (signal.aborted) return
      setExplorerError(interactiveConnectChangedMessage)
      throw new Error(interactiveConnectChangedMessage)
    }
    // A choice Advanced Properties named: Execute and the chip follow it now (for the session if it could not be saved).
    workbench.bigQueryCost.connectedWith(chosen, !info.historyWarning)
    setExplorerError(info.historyWarning ?? '')
    // Labels the user changed in Connect are their choice already, and only those reach a reused connection: its other
    // labels (a connection-only environment, say) stay. Without such a change, labels that differ still ask.
    if (changedDetails.length) {
      if (!await finishConnected(withChangedDetails(opened, changedDetails), 'selected', interactiveConnectChangedMessage) && !signal.aborted) throw new Error(interactiveConnectChangedMessage)
      return
    }
    if (needsDetailsConfirmation(opened)) { reviewConnectionDetails(opened); return }
    if (!await finishConnected(opened, 'current', interactiveConnectChangedMessage) && !signal.aborted) throw new Error(interactiveConnectChangedMessage)
  }
  const acceptConnectRequest = useCallback((request: ConnectIncomingRequest) => {
    setReconnecting(current => nextConnectReconnecting(current, request))
    if (request.options) setOptions(request.options)
    setPendingExecute(request.pendingExecute)
    setPendingExecuteKind(request.pendingExecuteKind)
    setPendingMonitor(!!request.pendingMonitor)
    pendingBridgeSqlRef.current = request.pendingBridgeSql
  }, [])
  async function finishConnected(opened: OpenedConnection, choice: 'selected' | 'current' | 'cancel', changedMessage = 'This connection changed while reviewing its details. Select it again to reconnect.'): Promise<boolean> {
    detailsReviewRef.current = undefined
    setDetailsReviewNotice('')
    setDetailsReview(undefined)
    try {
      if (choice === 'cancel') return true
      const info = finishConnectionDetails(workbench.connections, opened, choice)
      if (!info) { setExplorerError(changedMessage); return false }
      showConnectRef.current = 0
      setShowConnect(0)
      setIncomingConnect(undefined)
      setReconnecting(undefined)
      setPendingExecute(undefined)
      setPendingExecuteKind(undefined)
      setPendingMonitor(false)
      // Main has proved exact equivalence. Migrate only those remembered associations, preserving each query's database.
      if (info.targetId) {
        if (opened.sourceTargetId && opened.sourceTargetId !== info.targetId) {
          targets.coalesceTarget(opened.sourceTargetId, info.targetId, info.id, true)
          workbench.connectionTargets.removeFromExplorer(opened.sourceTargetId)
        }
        targets.rememberConnection(info.id, info.targetId)
        targets.attachTarget(info.targetId, info.id, true)
      }
      selectConnectionRoot(info.id)
      if (pendingMonitor) {
        // Activity Monitor is SQL Server's: a BigQuery connection made from its prompt just connects.
        if (info.providerId !== 'bigquery') try { workbench.activity.open(info.id) } catch (error) { setExplorerError(errorText(error)) }
        opened.association?.complete()
        return true
      }
      if (pendingExecute) {
        await executePendingQuery({
          tabId: pendingExecute,
          kind: pendingExecuteKind,
          opened,
          connections: workbench.connections,
          documents,
          targets,
          queries,
          executeStatement: id => workbench.commands.execute('query.executeStatementAtCaret', { tabId: id }, 'keybinding')
        })
        opened.association?.complete()
        return true
      }
      // When connecting from SSIS Studio (e.g. for Deploy / Import / Perf Import), keep focus in SSIS Studio and do not
      // spawn a hidden SQL query tab or attempt to focus the inert Object Explorer (P2-31).
      const bridgeSql = pendingBridgeSqlRef.current
      pendingBridgeSqlRef.current = undefined
      if (workbench.workspace.active === 'ssis' && !bridgeSql) {
        opened.association?.complete()
        return true
      }
      // A provisional root can appear while Connect still holds focus. Transfer it only after the picker has unmounted.
      focusWhenDrawn(nextFrame, () => workspaceRef.current?.reveal('explorer', { focus: true }), { preserveUserInput: true })
      if (bridgeSql) {
        documents.newQuery(bridgeSql.sql, undefined, info.id, bridgeSql.database || info.database)
        opened.association?.complete()
        return true
      }
      // Ordinary reuse only selects the existing root. New Query remains an explicit independent command.
      if (opened.reused) { opened.association?.complete(); return true }
      const tab = documents.active
      // Connecting a second server must not silently retarget an existing query or hijack a multi-target tab, and a value's document never connects.
      if (tab && !tab.multiMode && !tab.connectionId && !tab.targetId && isQueryDocument(tab) && !queries.isRunning(tab.id)) await targets.changeConnection(tab.id, info.id)
      else documents.newQuery('', undefined, info.id, info.database)
      opened.association?.complete()
      return true
    } finally { opened.association?.abandon(choice === 'cancel') }
  }

  async function disconnect(id: string, remove = false) {
    const connection = workbench.connections.get(id)
    if (!connection) return
    if (connection.targetId && workbench.connectionTargets.get(connection.targetId)) {
      const outcome = await workbench.disconnectCoordinator.disconnect(connection.targetId, remove ? 'remove-from-explorer' : 'disconnect')
      setExplorerError('error' in outcome ? outcome.error : 'warning' in outcome ? outcome.warning ?? '' : '')
      return
    }
    setExplorerError('This connection has no verified target. Reconnect it before changing its state.')
  }

  const activeQueryId = isQuery ? activeId || undefined : undefined
  const activeHint = activeLost ? lostHint : undefined
  const explorerSlot = useMemo(
    () => <aside className="explorer"><ExplorerPane error={explorerError} activeConnectionId={liveConnectionId || undefined} activeQueryId={activeQueryId} /></aside>,
    [explorerError, liveConnectionId, activeQueryId]
  )
  const editorSlot = useMemo(
    () => <main className="workspace">
      {queryStatusBar && statusTop && <EditorQueryStatusBar versions={versions} />}
      {/* Editor groups: each with its tab strip, per-query bar inside SQL documents, and editor; designers, properties and monitors render in their own panels. */}
      <EditorArea />
      {queryStatusBar && !statusTop && <EditorQueryStatusBar versions={versions} />}
    </main>,
    [queryStatusBar, statusTop, versions]
  )
  const resultsSlot = useMemo(
    () => <OutputPane pane="results" tabId={activeId} query={isQuery} connected={activeConnected} hint={activeHint} />,
    [activeId, isQuery, activeConnected, activeHint]
  )
  const messagesSlot = useMemo(
    () => <OutputPane pane="messages" tabId={activeId} query={isQuery} connected={activeConnected} hint={activeHint} />,
    [activeId, isQuery, activeConnected, activeHint]
  )
  const planSlot = useMemo(
    () => <OutputPane pane="plan" tabId={activeId} query={isQuery} connected={activeConnected} hint={activeHint} />,
    [activeId, isQuery, activeConnected, activeHint]
  )
  const statisticsSlot = useMemo(
    () => <OutputPane pane="statistics" tabId={activeId} query={isQuery} connected={activeConnected} />,
    [activeId, isQuery, activeConnected]
  )

  return <div className="app" ref={appRef}>
    <AppTitleBar activeWorkspace={activeWorkspace} ssisEnabled={ssisEnabled} />
    <div className="workspace-stack">
      <div
        ref={sqlLayerRef}
        className="workspace-layer"
        data-workspace="sql"
        data-active={activeWorkspace === 'sql' ? 'true' : 'false'}
        data-workspace-hidden={activeWorkspace !== 'sql' ? 'true' : undefined}
        aria-hidden={activeWorkspace !== 'sql' || undefined}
        inert={activeWorkspace !== 'sql'}
      >
        <DockWorkspace ref={workspaceRef} hidden={activeWorkspace !== 'sql'} explorer={explorerSlot} editor={editorSlot} results={resultsSlot} messages={messagesSlot} plan={planSlot} statistics={statisticsSlot} />
      </div>
      {ssisEnabled && <div
        ref={ssisLayerRef}
        className="workspace-layer"
        data-workspace="ssis"
        data-active={activeWorkspace === 'ssis' ? 'true' : 'false'}
        data-workspace-hidden={activeWorkspace !== 'ssis' ? 'true' : undefined}
        aria-hidden={activeWorkspace !== 'ssis' || undefined}
        inert={activeWorkspace !== 'ssis'}
      >
        <SsisStudioShell active={activeWorkspace === 'ssis'} onShellHost={registerSsisShellHost} />
      </div>}
    </div>
    <OutputViewSync tabId={activeId} />
    <OutputAnnouncer tabId={activeId} />
    {/* Neutral until work runs: tinted while the active query executes, or while the backend is down. */}
    <AppStatusBar activeWorkspace={activeWorkspace} versions={versions} />
    {environmentFor && <EnvironmentDialog key={environmentFor} connectionId={environmentFor} onClose={() => setEnvironmentFor(undefined)} />}
    {showConnect > 0 && <ConnectDialog initial={options} initialFailure={initialConnectFailure} raise={showConnect} incomingRequest={incomingConnect} onAcceptRequest={acceptConnectRequest} reviewOpen={!!detailsReview} review={detailsReview ? <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} /> : undefined} initialTargetId={reconnecting && workbench.connectionTargets.get(workbench.connections.get(reconnecting)?.targetId ?? '') ? workbench.connections.get(reconnecting)?.targetId : undefined} initialAutoReconnect={reconnecting ? workbench.connections.details(reconnecting)?.autoReconnect : undefined} initialEngine={connectEngine} onConnected={connected} onClose={() => { pendingBridgeSqlRef.current = undefined; detailsReview?.association?.abandon(true); detailsReviewRef.current = undefined; setDetailsReviewNotice(''); setDetailsReview(undefined); showConnectRef.current = 0; setShowConnect(0); setIncomingConnect(undefined); setReconnecting(undefined); setConnectEngine(undefined); setPendingExecute(undefined); setPendingExecuteKind(undefined); setPendingMonitor(false) }} />}
    {showConnect === 0 && detailsReview && <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} />}
    <DisconnectDialog service={workbench.disconnectPrompts} />
    <AppServiceDialogs />
    <ObjectDialog />
    <CreateCatalogDialog />
    <SsisStudioLinkDialog />
    <DependenciesDialog />
    <ServerFilePicker />
    <LoadSampleDialog />
    <BigQueryCostPrompt />
    <MultiExecuteDialog service={workbench.multiExecutePrompts} />
    <SafetyGuardDialog />
    {showAbout > 0 && <AboutDialog raise={showAbout} onClose={() => setShowAbout(0)} />}
    <GlobalNotificationBridge />
    <AppToasts />
    <QuickInput />
    <PeekCard placement="editor" />
    <MenuLayer />
  </div>
}
