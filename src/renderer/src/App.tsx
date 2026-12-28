import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { focusFirst, focusInPlace } from './core/focus'
import { createPortal } from 'react-dom'
import { focusDocumentAfter } from './kit/focus-lost'
import type { BackendHealth, ProviderConnectionOptions } from '../../shared/contracts'
import type { ProviderId } from '../../shared/providers'
import { isSqlServerTarget, type ConnectionDetailField, type ConnectionDetails } from '../../shared/connection-targets'
import { shellContribution, type ShellHost, type SsisShellHost } from './contributions/shell'
import { isLiveConnection } from './services/connection-availability'
import { backendSeverity } from './services/backend'
import { documentKind, documentProvider, isCustomKind, isQueryDocument, type QueryTab } from './documents'
import { useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench, WorkspaceScope } from './core/WorkbenchContext'
import QueryStatusBar from './QueryStatusBar'
import EditorStatus from './EditorStatus'
import { mainWindowDocument } from './services/editor-groups'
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
import SaveToTableDialog from './bigquery/SaveToTableDialog'
import TimeTravelDialog from './bigquery/TimeTravelDialog'
import GoToLineDialog from './editor/GoToLineDialog'
import RecoveryDialog from './RecoveryDialog'
import UnsavedDocumentsDialog from './UnsavedDocumentsDialog'
import ScriptingStatus from './scripting/ScriptingStatus'
import BackendBanner from './BackendBanner'
import MemoryIndicator from './results/MemoryIndicator'
import DiscardStatus from './results/DiscardStatus'
import AgentJobStatus from './agent/AgentJobStatus'
import AgentStartReviews from './agent/AgentStartReviews'
import IndexStatus from './search/IndexStatus'
import UpdateStatus from './updates/UpdateStatus'
import AboutDialog from './about/AboutDialog'
import TitleBar from './TitleBar'
import StandardToolbar, { CommandCentre } from './ShellToolbar'
import WorkspaceSwitcher from './ssis-studio/WorkspaceSwitcher'
import SsisStudioShell from './ssis-studio/Shell'
import { ssisHostStatusText } from './ssis-studio/host-status'
import { activeWorkspacesFromSnapshot, solutionById, solutionDisplayName, solutionForPackage, solutionForProject } from './ssis-studio/services/workspace-collection'
import { normalizeSsisServerName } from '../../shared/ssis-studio/connections'
import { setWorkspaceHidden } from './core/pixi-lifecycle'
import { useCommandEnabled } from './core/useCommand'
import EditorArea from './editor-groups/EditorArea'
import DockWorkspace, { type WorkspaceHandle } from './DockWorkspace'
import ConnectDialog from './ConnectDialog'
import { busyRequestNotice, nextConnectReconnecting, planConnectFollowUp, planConnectRequest, type ConnectIncomingRequest, type ConnectRequestTrigger } from './connect-form'
import ConnectionDetailsDialog from './ConnectionDetailsDialog'
import DisconnectDialog from './disconnect/DisconnectDialog'
import { QueryRunReview } from './editor/QueryRunReview'
import { detailsOf, optionsWith, type ConnectionAttempt, type TargetConnectionInfo } from './services/connections'
import { executePendingQuery, finishConnectionDetails, needsDetailsConfirmation, pendingQueryCallbacks, withChangedDetails, yieldReviewToClose, type OpenedConnection } from './services/connection-opening'
import { acceptInteractiveConnection, interactiveConnectChangedMessage } from './services/connection-receipts'
import type { ReconnectFailure } from './services/startup-reconnect'
import { focusWhenDrawn } from './core/modal'
import { guardModals } from './core/modal-guard'
import { nextFrame } from './core/frame'
import { watchModals, windows } from './core/windows'
import { connectionEdge, statusBarAppearance } from './status-bar-appearance'
import { useUnsentRunWaiting } from './query-prompts'
import EnvironmentDialog from './EnvironmentDialog'
import EnvironmentTag from './EnvironmentTag'
import { environmentTag } from '../../shared/environments'
import ThemeNotice from './ThemeNotice'
import QuickInput from './quickinput/QuickInput'
import PeekCard from './explorer/PeekCard'
import MenuLayer from './menus/MenuLayer'
import Toasts, { focusToastOwner, toastDocument, watchToastWindow } from './kit/Toasts'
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

function AppToasts() {
  const { notifications, documents, workspace, live } = useWorkbench()
  const toasts = useServiceSnapshot(notifications)
  const activeWorkspace = useServiceSelector(workspace, snapshot => snapshot.active)
  const minimapCount = useServiceSnapshot(minimapVisibilityStore)
  const subscribe = useCallback((sync: () => void) => watchToastWindow(windows, live.page, sync), [live])
  const targetDoc = useSyncExternalStore(subscribe, () => toastDocument(windows, document, live.page), () => undefined)

  const focusFallback = useCallback(() => {
    if (!targetDoc || (targetDoc === document && live.page.hidden())) return
    const editor = windows.workspaceOf(targetDoc.defaultView) === 'sql' ? documents.editorOf(documents.getSnapshot().activeId) : undefined
    focusToastOwner(targetDoc, editor)
  }, [documents, targetDoc, live])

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
  const unsaved = useServiceSnapshot(workbench.unsavedReview)
  return <>
    {filterFolder !== undefined && <FilterDialog key={filterFolder} folderId={filterFolder} />}
    {optionsDialog.open && <OptionsDialog page={optionsDialog.page} setting={optionsDialog.setting} />}
    {editorDialogs.goToLine && <GoToLineDialog key={editorDialogs.goToLineSeq ?? editorDialogs.goToLine.tabId} request={editorDialogs.goToLine} />}
    {recoveryOpen && <RecoveryDialog />}
    {unsaved && <UnsavedDocumentsDialog documents={unsaved} />}
  </>
}

/** The document the main window's own bars describe, whichever window is active. */
function useMainWindowDocument(): string {
  const { documents, editorGroups } = useWorkbench()
  const activeId = useServiceSelector(documents, snapshot => snapshot.activeId)
  return useServiceSelector(editorGroups, snapshot => mainWindowDocument(snapshot, activeId))
}

function AppTitleBar({ activeWorkspace, ssisEnabled }: { readonly activeWorkspace: string; readonly ssisEnabled: boolean }) {
  const workbench = useWorkbench()
  const { documents, commands } = workbench
  const mainTitleTabId = useMainWindowDocument()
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
    // SSIS Studio's shorter toolbar lies over the Standard one, which keeps its room: the search box and Connect stay put.
    actions={<><StandardToolbar covered={activeWorkspace === 'ssis'} />{ssisHeaderActions}</>}
  />
}

/** The query window status bar around the main editor area. It stays while the setting is on, so going between documents moves nothing. */
function EditorQueryStatusBar({ versions }: { readonly versions?: string }) {
  const workbench = useWorkbench()
  const shownId = useMainWindowDocument()
  const active = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(tab => tab.id === shownId) ?? emptyTab)
  const connection = useServiceSelector(workbench.connections, list => active.connectionId ? list.find(value => value.id === active.connectionId) : undefined)
  return <QueryStatusBar tab={active} connection={connection} versions={versions} variant="bar" compact={false} />
}

/** The open solution's name, cut short before its trust state is. */
function SolutionStatusText({ name, state }: { readonly name: string; readonly state: string }) {
  return <span className="ssis-status-label"><span className="ssis-status-solution-name">{name}</span><span className="ssis-status-text">{` · ${state}`}</span></span>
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
  const host = ssisHostStatusText(workbench.platform, ssisWorkspace.hostState)

  useEffect(() => {
    if (activeSolution.kind === 'none' || activeSolution.trusted) setRestrictedOpen(false)
  }, [activeSolution.kind, activeSolution.trusted])

  return <>
    <span className="ssis-status-segment" title={[host.label, host.title].filter(Boolean).join('\n')}><span className={`status-dot ${ssisWorkspace.hostState.status === 'ready' ? 'online' : ''}`} aria-hidden="true" /><span className="ssis-status-text">{host.label}</span></span>
    {activeSolution.kind !== 'none' && (activeSolution.trusted
      ? <span
          className="ssis-status-segment ssis-status-solution"
          title={activeSolution.alias ? `${activeSolution.alias} (${activeSolution.name}) — ${activeSolution.displayLocation}` : activeSolution.displayLocation}
        >
          {accent && <span className="ssis-sol-color-dot" style={{ backgroundColor: accent }} aria-hidden="true" />}
          <SolutionStatusText name={activeLabel} state="Trusted" />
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
          triggerTitle={`${activeLabel} is in Restricted Mode. Click to review trust options.`}
          triggerContent={<>
            {accent && <span className="ssis-sol-color-dot" style={{ backgroundColor: accent }} aria-hidden="true" />}
            <Icon name="warning" />
            <SolutionStatusText name={activeLabel} state="Restricted Mode" />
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
    <ScriptingStatus /><IndexStatus /><AgentStartReviews /><AgentJobStatus />
    <span className="ssis-status-segment ssis-status-product">SSIS Studio</span>
    <UpdateStatus />
  </>
}

function SqlFooterSegments({ active, queryStatusBar, queryStatus }: { readonly active: QueryTab; readonly queryStatusBar: boolean; readonly queryStatus: ReactNode }) {
  return <>
    {!queryStatusBar && queryStatus}<ScriptingStatus /><IndexStatus />{active.id ? <EditorStatus tab={active} /> : <span className="editor-status" />}<DiscardStatus /><MemoryIndicator /><UpdateStatus /><AgentStartReviews /><AgentJobStatus />
  </>
}

function AppStatusBar({ activeWorkspace, versions, onNoticeFocusLost }: { readonly activeWorkspace: string; readonly versions?: string; readonly onNoticeFocusLost: () => void }) {
  const workbench = useWorkbench()
  const { state: backendState } = useServiceSnapshot(workbench.backend)
  const shownId = useMainWindowDocument()
  const active = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(tab => tab.id === shownId) ?? emptyTab)
  const connections = useServiceSnapshot(workbench.connections)
  const rememberedTargets = useServiceSnapshot(workbench.targets)
  const activeRunning = useServiceSelector(workbench.queries, snapshot => !!snapshot[active.id]?.running)
  const activeWaiting = !!useUnsentRunWaiting(active.id)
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
  const severity = backendSeverity(backendState)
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
  // With the active query's own state beside it, a ready backend needs no word, and no green light while that state is disconnected.
  const compactConnection = backendState.status === 'ready' && !!active.id && isQuery && !queryStatusBar
  const queryStatus = active.id && !isCustom ? <QueryStatusBar tab={active} connection={connection} versions={versions} variant={queryStatusBar ? 'bar' : 'segment'} compact={compactConnection} /> : null
  const backendTooltip = backendState.status === 'ready' ? ['SQL backend: ' + backendState.runtime, versions].filter(Boolean).join('\n') : undefined
  const sqlDataState = severity ?? (activeRunning && !activeWaiting ? 'executing' : !activeConnected ? 'disconnected' : 'ready')

  return <footer className="status-bar" aria-label="Status bar"
    data-state={activeWorkspace === 'ssis' ? (severity ?? 'ready') : sqlDataState}
    {...connectionEdge(effectiveAccent)}>
    {activeWorkspace === 'sql' && compactConnection ? statusEnvironmentTag : null}
    <BackendBanner compact={activeWorkspace === 'sql' && compactConnection} idle={!activeConnected} tooltip={backendTooltip} onFocusLost={onNoticeFocusLost} />
    {activeWorkspace === 'sql' && !compactConnection ? statusEnvironmentTag : null}
    {activeWorkspace === 'ssis' ? <SsisFooterSegments /> : <SqlFooterSegments active={active} queryStatusBar={queryStatusBar} queryStatus={queryStatus} />}
    <ThemeNotice />
    <NotificationBell onFocusLost={onNoticeFocusLost} />
  </footer>
}

export default function App() {
  const workbench = useWorkbench()
  const { documents, queries, targets } = workbench
  const activeId = useServiceSelector(documents, snapshot => snapshot.activeId)
  const activeKind = useServiceSelector(documents, snapshot => documentKind(snapshot.documents.find(tab => tab.id === snapshot.activeId) ?? emptyTab))
  const activeConnectionId = useServiceSelector(documents, snapshot => snapshot.documents.find(tab => tab.id === snapshot.activeId && !tab.multiMode)?.connectionId)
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
  /** Focus back in a workspace: where it last was there, else its query or its solution. */
  const focusWorkspace = useCallback((workspace: 'sql' | 'ssis') => {
    const layer = workspace === 'ssis' ? ssisLayerRef.current : sqlLayerRef.current
    const remembered = lastFocusByWorkspaceRef.current[workspace]
    // A query waiting at its own prompt gives focus to the prompt; its editor is inert.
    if (remembered?.isConnected && layer?.contains(remembered)) focusInPlace(remembered)
    else if (workspace === 'sql') documents.focusActive()
    // What was remembered may be in a closed panel, and an empty solution has no row to focus.
    if (workspace === 'ssis' && layer && !layer.contains(document.activeElement)) {
      // One query for them all would answer in the page's order.
      const places = ['[data-ssis-solution-explorer] [tabindex="0"]', '[data-ssis-solution-explorer] button:not(:disabled)', 'button:not(:disabled), [tabindex="0"]']
      focusFirst(places.flatMap(place => [...layer.querySelectorAll<HTMLElement>(place)]))
    }
  }, [documents])
  /** For the backend's notice, whose buttons go away with it: the next key runs the query. */
  const focusAfterNotice = useCallback(() => {
    if (workbench.workspace.getSnapshot().active === 'ssis') { focusWorkspace('ssis'); return }
    focusDocumentAfter(() => sqlLayerRef.current, documents, () => lastFocusByWorkspaceRef.current.sql ?? undefined)
  }, [documents, focusWorkspace, workbench.workspace])
  useEffect(() => {
    if (prevWorkspaceRef.current === activeWorkspace) return
    prevWorkspaceRef.current = activeWorkspace
    const activeLayer = activeWorkspace === 'ssis' ? ssisLayerRef.current : sqlLayerRef.current
    if (!activeLayer) return
    // A prompt's notice (Show) asked for its query's prompt, not the focus remembered here.
    if (workbench.workspace.takeReturnFocus()?.()) return
    const current = document.activeElement
    if (current instanceof HTMLElement && activeLayer.contains(current)) return
    focusWorkspace(activeWorkspace)
  }, [activeWorkspace, focusWorkspace, workbench.workspace])
  const liveConnectionId = useServiceSelector(workbench.connections, list => {
    const connection = activeConnectionId ? list.find(item => item.id === activeConnectionId) : undefined
    return isLiveConnection(connection) ? connection.id : undefined
  })
  const versions = health ? `SMO ${health.smoVersion} / SqlClient ${health.sqlClientVersion}` : undefined

  const disconnectServer = useStableCallback((id: string, remove?: boolean) => disconnect(id, remove))
  /** The connection being made was asked for from the backend's notice, over a document that is still the one in use. */
  const connectKeepsFocusRef = useRef(false)
  /** The connection being made was asked for from a kept document, so connecting must not open a new empty query tab. */
  const stayInDocumentRef = useRef(false)
  /** Once connected: the new server in Object Explorer has the focus, or with `keepFocus` the active document. */
  const focusConnected = useCallback((keepFocus: boolean) => {
    focusWhenDrawn(nextFrame, () => { if (keepFocus) focusAfterNotice(); else workspaceRef.current?.reveal('explorer', { focus: true }) }, { preserveUserInput: true })
  }, [focusAfterNotice])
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
      connectKeepsFocusRef.current = !!plan.keepFocus
      stayInDocumentRef.current = !!plan.stayInDocument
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
    manageLayouts: mode => workspaceRef.current?.manage(mode),
    resetLayout: () => workspaceRef.current?.reset(),
    showConnect: () => triggerConnect({ kind: 'open' }),
    reconnect: async (id, { keepFocus = false } = {}) => {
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
        options: lost.options, autoReconnect: workbench.connections.details(id)?.autoReconnect, keepFocus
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
        // An object dialog waiting for this server covers Object Explorer, so it shows the failure itself.
        if (result.status === 'failed') { if (!workbench.dialogs.reconnectFailed(id, result.failure.error)) setExplorerError(result.failure.error); return }
        if (result.status === 'connected') {
          setExplorerError(result.warning ?? '')
          // An open object dialog goes on where it was, and keeps the focus.
          if (input === windows.inputRevision && !workbench.dialogs.current) {
            selectConnectionRoot(result.connectionId)
            focusConnected(keepFocus)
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
  }), [disconnectServer, workbench, triggerConnect, selectConnectionRoot, reviewConnectionDetails, focusConnected])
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
      // Session replay doesn't navigate. This must also hold while Dockview queues reveals before mount.
      if (!documents.restoring) {
        if (event.type === 'documents.activated' && event.reveal !== false && !workbench.editorGroups.isPoppedOut(event.tabId)) workspaceRef.current?.reveal('editor')
        if (event.type === 'documents.closed' && !workbench.editorGroups.isPoppedOut(documents.getSnapshot().activeId)) workspaceRef.current?.reveal('editor')
      }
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
      if (event.type === 'kept.connectRequested') {
        const tab = documents.get(event.tabId)
        const rawTarget = tab?.targetId ? workbench.connectionTargets.get(tab.targetId) : undefined
        const target = rawTarget && isSqlServerTarget(rawTarget) ? rawTarget : undefined
        const remembered = target ? workbench.connections.getSnapshot().find(item => item.targetId === target.id) : undefined
        const pinTarget = !!target && target.inExplorer
        const fallbackServer = event.server.trim()
        triggerConnect({
          kind: 'reconnect',
          engine: 'sqlserver',
          keepFocus: true,
          stayInDocument: true,
          ...(target ? {
            ...(pinTarget ? { reconnecting: remembered?.id ?? target.id, targetId: target.id } : {}),
            options: remembered?.options ?? optionsWith(target.options, target.details),
            autoReconnect: target.details.autoReconnect
          } : fallbackServer ? {
            options: { ...connectionDefaults(workbench.platform), server: fallbackServer }
          } : {})
        })
      }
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
  // Dialogs over the main window (a safety, Run Mode or cost prompt that belongs to no tab, Disconnect, Recovery, etc.; a
  // query's own prompts show over its editor, in its window, instead): one opened while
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
    connectKeepsFocusRef.current = !!request.keepFocus
    stayInDocumentRef.current = !!request.stayInDocument
  }, [])
  async function finishConnected(opened: OpenedConnection, choice: 'selected' | 'current' | 'cancel', changedMessage = 'This connection changed while reviewing its details. Select it again to reconnect.'): Promise<boolean> {
    detailsReviewRef.current = undefined
    setDetailsReviewNotice('')
    setDetailsReview(undefined)
    try {
      if (choice === 'cancel') return true
      const info = finishConnectionDetails(workbench.connections, opened, choice)
      if (!info) { setExplorerError(changedMessage); return false }
      const stayInDocument = stayInDocumentRef.current
      stayInDocumentRef.current = false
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
          ...pendingQueryCallbacks(workbench)
        })
        opened.association?.complete()
        return true
      }
      const bridgeSql = pendingBridgeSqlRef.current
      pendingBridgeSqlRef.current = undefined
      const next = planConnectFollowUp({ workspace: workbench.workspace.active, bridge: !!bridgeSql, reused: !!opened.reused, stayInDocument, connection: info, dialog: workbench.dialogs.current })
      // A provisional root can appear while Connect still holds focus. Transfer it only after the picker has unmounted.
      if (next.focusExplorer) focusConnected(connectKeepsFocusRef.current)
      if (bridgeSql) {
        documents.newQuery(bridgeSql.sql, undefined, info.id, bridgeSql.database || info.database)
        opened.association?.complete()
        return true
      }
      // Ordinary reuse only selects the existing root. New Query remains an explicit independent command.
      if (!next.document) { opened.association?.complete(); return true }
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
  const reconnectConnection = reconnecting ? workbench.connections.get(reconnecting) : undefined
  const reconnectTargetId = reconnecting ? (reconnectConnection ? reconnectConnection.targetId : reconnecting) : undefined
  const reconnectTarget = reconnectTargetId ? workbench.connectionTargets.get(reconnectTargetId) : undefined
  return <div className="app" ref={appRef}>
    <WorkspaceScope workspace={activeWorkspace}><AppTitleBar activeWorkspace={activeWorkspace} ssisEnabled={ssisEnabled} /></WorkspaceScope>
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
        <WorkspaceScope workspace="sql"><DockWorkspace ref={workspaceRef} hidden={activeWorkspace !== 'sql'} explorer={explorerSlot} editor={editorSlot} /></WorkspaceScope>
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
        <WorkspaceScope workspace="ssis"><SsisStudioShell active={activeWorkspace === 'ssis'} onShellHost={registerSsisShellHost} /></WorkspaceScope>
      </div>}
    </div>
    {/* Neutral until work runs: tinted while the active query executes, or while the backend is down or not responding. */}
    <WorkspaceScope workspace={activeWorkspace}><AppStatusBar activeWorkspace={activeWorkspace} versions={versions} onNoticeFocusLost={focusAfterNotice} /></WorkspaceScope>
    {/* First of the dialogs: the ones it can lead to (Connect after its Reconnect, a file picker) cover it when they draw in this window. */}
    <ObjectDialog />
    {environmentFor && <EnvironmentDialog key={environmentFor} connectionId={environmentFor} onClose={() => setEnvironmentFor(undefined)} />}
    {showConnect > 0 && <ConnectDialog initial={options} initialFailure={initialConnectFailure} raise={showConnect} incomingRequest={incomingConnect} onAcceptRequest={acceptConnectRequest} reviewOpen={!!detailsReview} review={detailsReview ? <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} /> : undefined} initialTargetId={reconnectTarget?.id} initialAutoReconnect={reconnecting ? workbench.connections.details(reconnecting)?.autoReconnect ?? reconnectTarget?.details.autoReconnect : undefined} initialEngine={connectEngine} onConnected={connected} onClose={() => { pendingBridgeSqlRef.current = undefined; connectKeepsFocusRef.current = false; stayInDocumentRef.current = false; detailsReview?.association?.abandon(true); detailsReviewRef.current = undefined; setDetailsReviewNotice(''); setDetailsReview(undefined); showConnectRef.current = 0; setShowConnect(0); setIncomingConnect(undefined); setReconnecting(undefined); setConnectEngine(undefined); setPendingExecute(undefined); setPendingExecuteKind(undefined); setPendingMonitor(false) }} />}
    {showConnect === 0 && detailsReview && <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} />}
    <DisconnectDialog service={workbench.disconnectPrompts} />
    <QueryRunReview service={workbench.queryHints.runReview} />
    <AppServiceDialogs />
    <CreateCatalogDialog />
    <SsisStudioLinkDialog />
    <DependenciesDialog />
    <ServerFilePicker />
    <LoadSampleDialog />
    <SaveToTableDialog />
    <TimeTravelDialog />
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
