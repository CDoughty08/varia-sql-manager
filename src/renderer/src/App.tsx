import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BackendHealth, BackendState, ProviderConnectionOptions } from '../../shared/contracts'
import type { ProviderId } from '../../shared/providers'
import type { ConnectionDetailField, ConnectionDetails } from '../../shared/connection-targets'
import { isCommandId } from '../../shared/commands/catalog'
import { shellContribution, type ShellHost } from './contributions/shell'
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
import ServerFilePicker from './server-files/ServerFilePicker'
import BigQueryCostPrompt from './BigQueryCostPrompt'
import MultiExecuteDialog from './dialogs/MultiExecuteDialog'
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
import { executePendingQuery, finishConnectionDetails, needsDetailsConfirmation, whenConnectionDocumentsIdle, withChangedDetails, yieldReviewToClose, type OpenedConnection } from './services/connection-opening'
import { acceptConnectionReceipt } from './services/connection-receipts'
import type { ReconnectFailure } from './services/startup-reconnect'
import { focusWhenDrawn } from './core/modal'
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
import { connectionDefaults } from '../../shared/connections'

export { statusBarAppearance }

const emptyTab: QueryTab = { id: '', name: '', dirty: false, savedVersionId: null, database: 'master' }
function errorText(error: unknown): string { return error instanceof Error ? error.message : 'The operation failed.' }
/** The status bar's backend segment: Ready (the runtime is in its tooltip), or what the backend is doing. */
function backendStatusText(state: BackendState): string {
  switch (state.status) {
    case 'starting': return 'Starting SQL backend…'
    case 'ready': return 'Ready'
    case 'unresponsive': return 'SQL backend not responding…'
    case 'restarting': return 'Restarting SQL backend…'
    default: return 'SQL backend unavailable'
  }
}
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

export default function App() {
  const workbench = useWorkbench()
  const { documents, queries, commands, files, targets } = workbench
  const { documents: tabs, activeId } = useServiceSnapshot(documents)
  const queryState = useServiceSnapshot(queries)
  const connections = useServiceSnapshot(workbench.connections)
  const rememberedTargets = useServiceSnapshot(targets)
  const { state: backendState } = useServiceSnapshot(workbench.backend)
  const [health, setHealth] = useState<BackendHealth>()
  const filterFolder = useServiceSnapshot(workbench.explorer.filterDialog)
  const optionsDialog = useServiceSnapshot(workbench.settings.dialog)
  const editorDialogs = useServiceSnapshot(workbench.editorDialogs)
  const { open: recoveryOpen } = useServiceSnapshot(workbench.recovery)
  const { values: settings } = useServiceSnapshot(workbench.settings)
  const { active: activeWorkspace, ssisEnabled } = useServiceSnapshot(workbench.workspace)
  const shell = useServiceSnapshot(workbench.shellOptions)
  const toasts = useServiceSnapshot(workbench.notifications)
  const [explorerError, setExplorerError] = useState('')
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
    return yieldReviewToClose(detailsReview, () => setDetailsReview(current => {
      if (current === detailsReview) { detailsReviewRef.current = undefined; setDetailsReviewNotice('') }
      return current === detailsReview ? undefined : current
    }))
  }, [detailsReview])
  // The connected server whose Environment dialog is open.
  const [environmentFor, setEnvironmentFor] = useState<string>()
  // The query that Execute opened the Connect dialog for: it runs once connected.
  const [pendingExecute, setPendingExecute] = useState<string>()
  // Activity Monitor ran with no server connected: it opens on the connection the Connect dialog makes.
  const [pendingMonitor, setPendingMonitor] = useState(false)
  const [connectEngine, setConnectEngine] = useState<ProviderId | undefined>()
  const { error: fileError, kind: fileKind } = useServiceSnapshot(files)
  const { error: commandError, kind: commandKind } = useServiceSnapshot(commands)
  const workspaceRef = useRef<WorkspaceHandle | null>(null)
  const active: QueryTab = tabs.find(tab => tab.id === activeId) ?? emptyTab
  // An XML, JSON or plan value opened from the results: no server, database, or results of its own. A table designer,
  // Database Properties, SSIS properties, an Activity Monitor and Integration Services Operations have a server, but it is their own: none has a query bar,
  // and the classic toolbar's lists do not change it.
  const activeKind = documentKind(active), isQuery = activeKind === 'sql'
  const isCustom = isCustomKind(activeKind)
  const queryInSplit = useServiceSelector(workbench.editorGroups, ({ groups }) => groups.length > 1
    && groups.some(group => group.active && isQueryDocument(documents.get(group.active))))
  const mainTitleTabId = useServiceSelector(workbench.editorGroups, snapshot => {
    if (!snapshot.groups.some(group => !!group.windowId)) return activeId
    const mainGroups = snapshot.groups.filter(group => !group.windowId)
    const current = mainGroups.find(group => group.id === snapshot.activeGroup) ?? mainGroups.find(group => group.activeInWindow) ?? mainGroups[0]
    return current?.active ?? current?.documents[0] ?? ''
  })
  const mainTitleTab = mainTitleTabId ? tabs.find(tab => tab.id === mainTitleTabId) : undefined
  const windowTitle = activeWorkspace === 'ssis'
    ? 'SSIS Studio — Varia SQL Manager'
    : mainTitleTab?.id ? `${mainTitleTab.dirty ? '* ' : ''}${mainTitleTab.name} — Varia SQL Manager` : 'Varia SQL Manager'
  const canConnect = useCommandEnabled('connection.connect')
  useLayoutEffect(() => {
    setWorkspaceHidden('sql', activeWorkspace !== 'sql')
    setWorkspaceHidden('ssis', activeWorkspace !== 'ssis')
  }, [activeWorkspace])
  const connection = connections.find(value => value.id === active.connectionId)
  // Disconnecting is no longer live: the output panes and status bar must not offer it as connected meanwhile.
  const liveConnection = isLiveConnection(connection) ? connection : undefined
  const activeMultiConnected = active.multiMode
    ? active.multiMode === 'cross'
      ? (active.multiTargets ?? []).some(target => target.enabled && target.provider === 'sqlserver' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
        && (active.multiTargets ?? []).some(target => target.enabled && target.provider === 'bigquery' && !!target.connectionId && workbench.connections.isLive(target.connectionId))
      : (active.multiTargets ?? []).some(target => target.enabled && !!target.connectionId && workbench.connections.isLive(target.connectionId))
    : false
  const activeConnected = active.multiMode ? activeMultiConnected : !!liveConnection
  const readyGeneration = backendState.status === 'ready' ? backendState.generation : 0
  const backendDown = backendState.status !== 'ready' && backendState.status !== 'starting'
  const activeRunning = queryState[active.id]?.running
  // A document that is not a query has no output: it takes the docked output's space while it is active (DockWorkspace).
  // Only a change between a query and such a document decides again, so output the user showed over one (Plan history's
  // Open saved plan… opens another) stays until a query is active. A query shown in another editor group keeps it, so
  // moving between the two does not resize the editor each time.
  const yieldsOutput = !!active.id && !isQuery && !queryInSplit
  useEffect(() => { workspaceRef.current?.yieldOutput(yieldsOutput) }, [yieldsOutput])
  const statusAppearance = statusBarAppearance(active, connection, connections, rememberedTargets)
  const accent = useConnectionAccent(statusAppearance.accentColor)
  const statusEnvironmentTag = environmentTag(statusAppearance.environment)
    ? <span className="status-environment"><span className="visually-hidden">Active connection environment: </span><EnvironmentTag environment={statusAppearance.environment} place="status" about={statusAppearance.environmentAbout} /></span>
    : null
  const versions = health ? `SMO ${health.smoVersion} / SqlClient ${health.sqlClientVersion}` : undefined

  // The active query's facts are in the window's status bar. Options can bring back SSMS's query window status bar, below
  // the query unless it puts it above. Either way the tooltip names the SMO and SqlClient versions.
  const statusTop = settings['textEditor.statusBar.location'] === 'top'
  const compactConnection = backendState.status === 'ready' && activeConnected && isQuery && !shell.queryStatusBar
  const backendTooltip = backendState.status === 'ready' ? ['SQL backend: ' + backendState.runtime, versions].filter(Boolean).join('\n') : undefined
  const queryStatus = active.id && !isCustom ? <QueryStatusBar tab={active} connection={connection} versions={versions} variant={shell.queryStatusBar ? 'bar' : 'segment'} compact={compactConnection} /> : null
  const statusBar = shell.queryStatusBar ? queryStatus : null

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
      setPendingMonitor(plan.pendingMonitor)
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
    flushLayout: async () => { workbench.editorGroups.prepareClose(); await workspaceRef.current?.flush(true) },
    layoutCloseCancelled: () => { workspaceRef.current?.closeCancelled(); workbench.editorGroups.closeCancelled() },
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
    // Registering the shell commands and subscribing to main in one effect keeps main's exit flow (which waits for the
    // subscription) from ever sending window.close before its handler exists.
    const contribution = shellContribution(workbench, shellHost)
    // Main hands over files from the command line and drops once the page subscribes to commands, so this comes first.
    const opened = window.varia.onFilesOpened(files => { void workbench.files.adopt(files) })
    const unsubscribe = window.varia.onCommand(id => { if (isCommandId(id)) void workbench.commands.execute(id, undefined, 'menu') })
    const publishing = workbench.menuState.start()
    return () => { publishing.dispose(); unsubscribe(); opened(); contribution.dispose() }
  }, [workbench, shellHost])
  useEffect(() => {
    const subscription = workbench.events.subscribe(event => {
      // As in SSMS, executing shows the results (even when Ctrl+R hid them); background tabs must not steal the editor.
      if ((event.type === 'query.started' || event.type === 'query.finished') && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput(activeOutputView())
      if (event.type === 'query.outputSelected' && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput(event.view)
      if (event.type === 'query.estimateStarted' && event.tabId === documents.getSnapshot().activeId) workspaceRef.current?.revealOutput('plan')
      if (event.type === 'documents.activated' && !workbench.editorGroups.isPoppedOut(event.tabId)) workspaceRef.current?.reveal('editor')
      if (event.type === 'documents.closed' && !workbench.editorGroups.isPoppedOut(documents.getSnapshot().activeId)) workspaceRef.current?.reveal('editor')
      // Execute on a query with no connection: connect first, as SSMS does, then run it.
      if (event.type === 'query.connectRequested') {
        const tab = documents.get(event.tabId), remembered = tab?.targetId ? workbench.connections.get(tab.targetId) : undefined
        triggerConnect({
          kind: 'execute', pendingExecute: event.tabId, reconnecting: remembered?.targetId,
          targetId: remembered && workbench.connectionTargets.get(remembered.targetId ?? '') ? remembered.targetId : undefined,
          options: remembered?.options, engine: documentProvider(tab) || undefined, autoReconnect: remembered ? workbench.connections.details(remembered.id)?.autoReconnect : undefined
        })
      }
      if (event.type === 'activity.connectRequested') triggerConnect({ kind: 'monitor', engine: 'sqlserver' })
      if (event.type === 'ssis.openInSqlWorkbench') {
        const { plan } = event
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
        if (liveMatch) {
          selectConnectionRoot(liveMatch.id)
          workspaceRef.current?.reveal('explorer')
          documents.newQuery('', undefined, liveMatch.id, plan.database || liveMatch.database)
        } else {
          triggerConnect({ kind: 'open', engine: 'sqlserver', options: plan.options })
        }
      }
      if (event.type === 'help.aboutRequested') setShowAbout(count => count + 1)
    })
    return () => subscription.dispose()
  }, [workbench, documents, triggerConnect])
  useEffect(() => {
    document.title = windowTitle
  }, [windowTitle])
  // Dialogs over the main window (MultiExecuteDialog, BigQueryCostPrompt, Disconnect, Recovery, etc.): one opened while
  // working in any popout (panel or OS query window) brings the main window to the front so the popout never looks frozen.
  useEffect(() => {
    const raise = watchModals(document, () => { if (windows.active() !== window) window.focus() })
    return () => raise.dispose()
  }, [])
  async function connected(info: TargetConnectionInfo, chosen: ProviderConnectionOptions, preference: ConnectionDetails['autoReconnect'], attempt: ConnectionAttempt, requestId: string, signal: AbortSignal, changedDetails: readonly ConnectionDetailField[] = []) {
    let adopted = false
    const opened = await acceptConnectionReceipt({ api: window.varia, connections: workbench.connections, info, options: chosen, details: detailsOf(chosen, preference), attempt, requestId,
      current: () => !signal.aborted && (adopted || !documents.getSnapshot().busy), explicitlyCancelled: () => signal.aborted, signal,
      onAdopted: () => { adopted = true } })
    if (!opened) { setExplorerError('This connection changed while connecting. Select it again to reconnect.'); return }
    while (documents.getSnapshot().busy) if (!await whenConnectionDocumentsIdle(documents, signal)) { opened.association?.abandon(true); return }
    if (signal.aborted) { opened.association?.abandon(true); return }
    // A choice Advanced Properties named: Execute and the chip follow it now (for the session if it could not be saved).
    workbench.bigQueryCost.connectedWith(chosen, !info.historyWarning)
    setExplorerError(info.historyWarning ?? '')
    // Labels the user changed in Connect are their choice already, and only those reach a reused connection: its other
    // labels (a connection-only environment, say) stay. Without such a change, labels that differ still ask.
    if (changedDetails.length) { await finishConnected(withChangedDetails(opened, changedDetails), 'selected'); return }
    if (needsDetailsConfirmation(opened)) { reviewConnectionDetails(opened); return }
    await finishConnected(opened, 'current')
  }
  const acceptConnectRequest = useCallback((request: ConnectIncomingRequest) => {
    setReconnecting(current => nextConnectReconnecting(current, request))
    if (request.options) setOptions(request.options)
    setPendingExecute(request.pendingExecute)
    setPendingMonitor(!!request.pendingMonitor)
  }, [])
  async function finishConnected(opened: OpenedConnection, choice: 'selected' | 'current' | 'cancel') {
    detailsReviewRef.current = undefined
    setDetailsReviewNotice('')
    setDetailsReview(undefined)
    try {
      if (choice === 'cancel') return
      const info = finishConnectionDetails(workbench.connections, opened, choice)
      if (!info) { setExplorerError('This connection changed while reviewing its details. Select it again to reconnect.'); return }
      showConnectRef.current = 0
      setShowConnect(0)
      setIncomingConnect(undefined)
      setReconnecting(undefined)
      setPendingExecute(undefined)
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
        return
      }
      if (pendingExecute) {
        await executePendingQuery({ tabId: pendingExecute, opened, connections: workbench.connections, documents, targets, queries })
        opened.association?.complete()
        return
      }
      // A provisional root can appear while Connect still holds focus. Transfer it only after the picker has unmounted.
      focusWhenDrawn(nextFrame, () => workspaceRef.current?.reveal('explorer', { focus: true }), { preserveUserInput: true })
      // Ordinary reuse only selects the existing root. New Query remains an explicit independent command.
      if (opened.reused) { opened.association?.complete(); return }
      const tab = documents.active
      // Connecting a second server must not silently retarget an existing query or hijack a multi-target tab, and a value's document never connects.
      if (tab && !tab.multiMode && !tab.connectionId && !tab.targetId && isQueryDocument(tab) && !queries.isRunning(tab.id)) await targets.changeConnection(tab.id, info.id)
      else documents.newQuery('', undefined, info.id, info.database)
      opened.association?.complete()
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

  const ssisState = useServiceSnapshot(workbench.ssisStudio)
  const ssisWorkspace = ssisState.workspace
  const ssisHostLabel = workbench.platform === 'win32'
    ? `Varia.SsisHost · ${ssisWorkspace.hostState.status === 'ready' ? 'Ready' : ssisWorkspace.hostState.status === 'starting' ? 'Starting' : 'Standby'}`
    : 'Varia.Ssis.Core · Cross-Platform'

  const ssisHeaderActions = <div className="header-toolbar" role="toolbar" aria-label="SSIS Studio actions">
    <button type="button" className="ui-button icon-button" aria-label="Connect to Server" title="Connect to Server…" disabled={!canConnect}
      onClick={() => void commands.execute('connection.connect', undefined, 'toolbar')}><Icon name="plug" /></button>
    <button type="button" className="ui-button icon-button" aria-label="Options" title="Options…"
      onClick={() => void commands.execute('preferences.options', undefined, 'toolbar')}><Icon name="settings-gear" /></button>
  </div>

  return <div className="app">
    <TitleBar
      title={windowTitle}
      switcher={ssisEnabled ? <WorkspaceSwitcher /> : undefined}
      center={<CommandCentre />}
      actions={activeWorkspace === 'ssis' ? ssisHeaderActions : (shell.classicToolbar ? null : <StandardToolbar variant="header" />)}
    />
    {activeWorkspace === 'sql' && shell.classicToolbar && <StandardToolbar variant="classic" />}
    <BackendBanner />
    {fileError && (fileKind === 'warning'
      ? <div className="global-error warning" role="status"><span>{fileError}</span><button aria-label="Dismiss file notice" onClick={() => files.clearError()}><Icon name="close" /></button></div>
      : <div className="global-error" role="alert"><span>{fileError}</span><button aria-label="Dismiss file error" onClick={() => files.clearError()}><Icon name="close" /></button></div>)}
    {commandError && (commandKind === 'warning'
      ? <div className="global-error warning" role="status"><span>{commandError}</span><button aria-label="Dismiss warning" onClick={() => commands.clearError()}><Icon name="close" /></button></div>
      : <div className="global-error" role="alert"><span>{commandError}</span><button aria-label="Dismiss command error" onClick={() => commands.clearError()}><Icon name="close" /></button></div>)}
    <ThemeNotice />
    <div className="workspace-stack">
      <div
        className="workspace-layer"
        data-workspace="sql"
        data-active={activeWorkspace === 'sql' ? 'true' : 'false'}
        data-workspace-hidden={activeWorkspace !== 'sql' ? 'true' : undefined}
        aria-hidden={activeWorkspace !== 'sql' || undefined}
        inert={activeWorkspace !== 'sql'}
      >
        <DockWorkspace ref={workspaceRef} hidden={activeWorkspace !== 'sql'} explorer={<aside className="explorer"><ExplorerPane error={explorerError} activeConnectionId={liveConnection?.id} activeQueryId={isQuery ? active.id || undefined : undefined} /></aside>} editor={<main className="workspace">
            {statusTop && statusBar}
            {/* Editor groups: each with its tab strip, per-query bar inside SQL documents, and editor; designers, properties and monitors render in their own panels. */}
            <EditorArea />
            {!statusTop && statusBar}
          </main>} results={<OutputPane pane="results" tabId={active.id} query={isQuery} connected={activeConnected} hint={connection?.lost ? lostHint : undefined} />}
          messages={<OutputPane pane="messages" tabId={active.id} query={isQuery} connected={activeConnected} hint={connection?.lost ? lostHint : undefined} />}
          plan={<OutputPane pane="plan" tabId={active.id} query={isQuery} connected={activeConnected} hint={connection?.lost ? lostHint : undefined} />}
          statistics={<OutputPane pane="statistics" tabId={active.id} query={isQuery} connected={activeConnected} />} />
      </div>
      {ssisEnabled && <div
        className="workspace-layer"
        data-workspace="ssis"
        data-active={activeWorkspace === 'ssis' ? 'true' : 'false'}
        data-workspace-hidden={activeWorkspace !== 'ssis' ? 'true' : undefined}
        aria-hidden={activeWorkspace !== 'ssis' || undefined}
        inert={activeWorkspace !== 'ssis'}
      >
        <SsisStudioShell active={activeWorkspace === 'ssis'} />
      </div>}
    </div>
    <OutputViewSync tabId={active.id} />
    <OutputAnnouncer tabId={active.id} />
    {/* Neutral until work runs: tinted while the active query executes, or while the backend is down. */}
    <footer className="status-bar" aria-label="Status bar" data-state={backendDown ? 'error' : activeWorkspace === 'sql' && activeRunning ? 'executing' : activeWorkspace === 'sql' && !activeConnected ? 'disconnected' : 'ready'} style={{ borderTop: activeWorkspace === 'sql' && accent ? `2px solid ${accent}` : undefined }}>
      {activeWorkspace === 'ssis' ? <>
        <span className="backend-status" title={backendTooltip}><span className={`status-dot ${backendState.status === 'ready' ? 'online' : ''}`} />{backendStatusText(backendState)}</span>
        <span className="ssis-status-segment"><span className={`status-dot ${ssisWorkspace.hostState.status === 'ready' ? 'online' : ''}`} aria-hidden="true" />{ssisHostLabel}</span>
        {ssisWorkspace.kind !== 'none' && <span className="ssis-status-segment">{ssisWorkspace.name} · {ssisWorkspace.trusted ? 'Trusted' : 'Restricted Mode'}</span>}
        <span className="ssis-status-spacer" />
        <span className="ssis-status-segment">SSIS Studio</span>
        <UpdateStatus />
      </> : <>
        {compactConnection ? <>
          {statusEnvironmentTag}
          <span className="backend-status compact" title={backendTooltip}><span className="status-dot online" /><span className="visually-hidden">Ready</span></span>
        </> : <>
          <span className="backend-status" title={backendTooltip}><span className={`status-dot ${backendState.status === 'ready' ? 'online' : ''}`} />{backendStatusText(backendState)}</span>
          {statusEnvironmentTag}
        </>}
        {!shell.queryStatusBar && queryStatus}<ScriptingStatus /><IndexStatus /><EditorStatus /><DiscardStatus /><MemoryIndicator /><UpdateStatus /><AgentJobStatus /><SsisExecutionStatus />
      </>}
    </footer>
    {environmentFor && <EnvironmentDialog key={environmentFor} connectionId={environmentFor} onClose={() => setEnvironmentFor(undefined)} />}
    {showConnect > 0 && <ConnectDialog initial={options} initialFailure={initialConnectFailure} raise={showConnect} incomingRequest={incomingConnect} onAcceptRequest={acceptConnectRequest} reviewOpen={!!detailsReview} review={detailsReview ? <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} /> : undefined} initialTargetId={reconnecting && workbench.connectionTargets.get(workbench.connections.get(reconnecting)?.targetId ?? '') ? workbench.connections.get(reconnecting)?.targetId : undefined} initialAutoReconnect={reconnecting ? workbench.connections.details(reconnecting)?.autoReconnect : undefined} initialEngine={connectEngine} onConnected={connected} onClose={() => { detailsReview?.association?.abandon(true); detailsReviewRef.current = undefined; setDetailsReviewNotice(''); setDetailsReview(undefined); showConnectRef.current = 0; setShowConnect(0); setIncomingConnect(undefined); setReconnecting(undefined); setConnectEngine(undefined); setPendingExecute(undefined); setPendingMonitor(false) }} />}
    {showConnect === 0 && detailsReview && <ConnectionDetailsDialog current={detailsReview.current} selected={detailsReview.selected} server={workbench.connections.get(detailsReview.id)?.server ?? ''} database={workbench.connections.get(detailsReview.id)?.database ?? ''} account={workbench.connections.get(detailsReview.id)?.login} notice={detailsReviewNotice || undefined} onChoose={choice => { void finishConnected(detailsReview, choice).catch(error => setExplorerError(errorText(error))) }} />}
    <DisconnectDialog service={workbench.disconnectPrompts} />
    {filterFolder !== undefined && <FilterDialog key={filterFolder} folderId={filterFolder} />}
    {optionsDialog.open && <OptionsDialog page={optionsDialog.page} setting={optionsDialog.setting} />}
    <ObjectDialog />
    <CreateCatalogDialog />
    <DependenciesDialog />
    <ServerFilePicker />
    {editorDialogs.goToLine && <GoToLineDialog key={editorDialogs.goToLineSeq ?? editorDialogs.goToLine.tabId} request={editorDialogs.goToLine} />}
    <LoadSampleDialog />
    <BigQueryCostPrompt />
    <MultiExecuteDialog service={workbench.multiExecutePrompts} />
    {recoveryOpen && <RecoveryDialog />}
    {showAbout > 0 && <AboutDialog raise={showAbout} onClose={() => setShowAbout(0)} />}
    <Toasts snapshot={toasts} notifications={workbench.notifications} focusFallback={() => documents.focusActive()} />
    <QuickInput />
    <PeekCard placement="editor" />
    <MenuLayer />
  </div>
}
