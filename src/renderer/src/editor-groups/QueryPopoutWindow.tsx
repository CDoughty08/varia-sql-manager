import { useEffect, useMemo } from 'react'
import { targetServerName } from '../../../shared/connection-targets'
import { isLiveConnection } from '../services/connection-availability'
import { isQueryDocument, type QueryTab } from '../documents'
import { useConnectionAccent, useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { statusBarAppearance } from '../status-bar-appearance'
import { useUnsentRunWaiting } from '../query-prompts'
import EnvironmentTag from '../EnvironmentTag'
import QueryStatusBar from '../QueryStatusBar'
import EditorStatus from '../EditorStatus'
import Icon from '../Icon'
import NotificationBell from '../kit/NotificationBell'
import { documentDrag } from '../popouts/drag'
import { EditorAreaPane, type EditorAreaController, type QueryPopoutRecord } from './EditorArea'

const emptyTab: QueryTab = { id: '', name: '', dirty: false, savedVersionId: null, database: 'master' }

/**
 * An independent OS window hosting a full-featured Dockview editor area (`EditorAreaPane`) portaled into a same-origin
 * `about:blank` child window. Mirrors the main editor area's splits, TabShelves, QueryBar, CrossEngineEditor, and a
 * per-window status footer tracking this window's own active editor.
 */
export default function QueryPopoutWindow({ record, controller }: {
  readonly record: QueryPopoutRecord
  readonly controller: EditorAreaController
}) {
  const workbench = useWorkbench()
  const { documents, queries, connections: connectionService, targets, editorGroups, backend, gestures } = workbench
  const activeTabId = useServiceSelector(editorGroups, snapshot => {
    const owned = snapshot.groups.filter(group => group.windowId === record.id)
    const activeGroup = owned.find(group => group.id === snapshot.activeGroup) ?? owned.find(group => group.activeInWindow) ?? owned[0]
    return activeGroup?.active ?? activeGroup?.documents[0] ?? ''
  })
  const activeTab = useServiceSelector(documents, snapshot => activeTabId ? snapshot.documents.find(tab => tab.id === activeTabId) : undefined)
  const activeRunning = useServiceSelector(queries, snapshot => !!activeTabId && !!snapshot[activeTabId]?.running)
  const activeWaiting = !!useUnsentRunWaiting(activeTabId)
  const backendDown = useServiceSelector(backend, snapshot => snapshot.state.status !== 'ready' && snapshot.state.status !== 'starting')
  const returnPhrase = useServiceSelector(gestures, () => gestures.phrase('popout.returnToMain'))
  const isQuery = !!activeTab && isQueryDocument(activeTab)
  // Single-connection tabs subscribe directly to the active connection object (Object.is skips unrelated connections while
  // propagating every field QueryStatusBar reads: generation, spid, login, serverVersion, database, project, bigQuerySession).
  const singleConnection = useServiceSelector(connectionService, list =>
    isQuery && !activeTab.multiMode && activeTab.connectionId ? list.find(entry => entry.id === activeTab.connectionId) : undefined
  )
  const multiConnectionKey = useServiceSelector(connectionService, list => {
    if (!isQuery || !activeTab.multiMode) return ''
    const ids = new Set((activeTab.multiTargets ?? []).map(target => target.connectionId).filter((id): id is string => !!id))
    const targetIds = new Set((activeTab.multiTargets ?? []).map(target => target.targetId).filter((id): id is string => !!id))
    return list
      .filter(item => ids.has(item.id) || (!!item.targetId && targetIds.has(item.targetId)))
      .map(item => `${item.id}:${isLiveConnection(item) ? 1 : 0}:${item.color ?? ''}:${item.options.environment ?? ''}:${item.displayName ?? ''}:${item.server}`)
      .join('|')
  })
  const targetKey = useServiceSelector(targets, list => {
    if (!isQuery || !activeTab.multiMode) return ''
    const ids = new Set((activeTab.multiTargets ?? []).map(target => target.targetId).filter((id): id is string => !!id))
    return list
      .filter(item => ids.has(item.id))
      .map(item => `${item.id}:${item.details.color ?? ''}:${item.details.environment ?? ''}:${item.details.displayName ?? ''}:${targetServerName(item.options)}`)
      .join('|')
  })
  const connections = useMemo(() => connectionService.getSnapshot(), [connectionService, multiConnectionKey, singleConnection])
  const rememberedTargets = useMemo(() => targets.getSnapshot(), [targets, targetKey])
  const displayTab = activeTab ?? emptyTab
  const connection = singleConnection ?? (isQuery && activeTab.connectionId ? connections.find(item => item.id === activeTab.connectionId) : undefined)
  const liveConnection = connection && isLiveConnection(connection) ? connection : undefined
  const activeConnected = isQuery && (
    activeTab.multiMode
      ? activeTab.multiMode === 'cross'
        ? (activeTab.multiTargets ?? []).some(target => target.enabled && target.provider === 'sqlserver' && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
          && (activeTab.multiTargets ?? []).some(target => target.enabled && target.provider === 'bigquery' && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
        : (activeTab.multiTargets ?? []).some(target => target.enabled && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
      : !!liveConnection
  )
  const appearance = statusBarAppearance(displayTab, connection, connections, rememberedTargets)
  const accent = useConnectionAccent(appearance.accentColor)
  const titleText = activeTab ? `${activeTab.dirty ? '* ' : ''}${activeTab.name} — Varia SQL Manager` : 'Query editor — Varia SQL Manager'

  useEffect(() => { record.title(titleText) }, [record, titleText])

  const activateWindow = () => { controller.activateWindow(record.id) }
  const activateOnPrimaryPress = (event: React.PointerEvent) => { if (event.button === 0) activateWindow() }

  return <div className="popout-window query-popout-window" data-query-popout-window={record.id}>
    <div className="popout-header query-popout-header" onPointerDown={activateOnPrimaryPress} onFocus={activateWindow}>
      <span className="query-popout-title" draggable data-query-popout-drag-handle={record.id}
        title={`Drag onto another window to dock; ${returnPhrase} to move back into main window`}
        onDoubleClick={event => { if (gestures.matches('popout.returnToMain', event)) controller.moveWindowToMain(record.id) }}
        onDragStart={event => documentDrag.start(record.id, event.dataTransfer, 'sql')}
        onDragEnd={() => { documentDrag.end(); controller.clearExternalDragGuides() }}>
        {activeTab ? `${activeTab.dirty ? '● ' : ''}${activeTab.name}` : 'Query editor'}
      </span>
      <button type="button" className="icon-button popout-dock" aria-label="Move window back into main window" title="Move window back into main window"
        onClick={() => controller.moveWindowToMain(record.id)}><Icon name="window" /></button>
    </div>
    <main className="workspace query-popout-workspace">
      <EditorAreaPane controller={controller} windowId={record.id} localStatus={record.status} />
    </main>
    <footer className="status-bar query-popout-footer" aria-label="Status bar"
      data-state={backendDown ? 'error' : activeRunning && !activeWaiting ? 'executing' : !activeConnected ? 'disconnected' : 'ready'}
      style={{ borderTop: accent ? `2px solid ${accent}` : undefined }}
      onPointerDown={activateOnPrimaryPress} onFocus={activateWindow}>
      {appearance.environment && <span className="status-environment"><span className="visually-hidden">Environment: </span><EnvironmentTag environment={appearance.environment} place="status" about={appearance.environmentAbout} /></span>}
      {activeTab ? <QueryStatusBar tab={activeTab} connection={connection} /> : <span className="query-status" />}
      <EditorStatus tab={activeTab} status={record.status} />
      <NotificationBell />
    </footer>
  </div>
}
