import { useEffect } from 'react'
import { isLiveConnection } from '../services/connection-availability'
import { isQueryDocument, type QueryTab } from '../documents'
import { useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { statusBarAppearance } from '../status-bar-appearance'
import EnvironmentTag from '../EnvironmentTag'
import QueryStatusBar from '../QueryStatusBar'
import EditorStatus from '../EditorStatus'
import Icon from '../Icon'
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
  const { documents, queries, connections: connectionService, targets, editorGroups, backend } = workbench
  const { documents: tabs } = useServiceSnapshot(documents)
  const queryState = useServiceSnapshot(queries)
  const connections = useServiceSnapshot(connectionService)
  const rememberedTargets = useServiceSnapshot(targets)
  const { state: backendState } = useServiceSnapshot(backend)
  const activeTabId = useServiceSelector(editorGroups, snapshot => {
    const owned = snapshot.groups.filter(group => group.windowId === record.id)
    const activeGroup = owned.find(group => group.id === snapshot.activeGroup) ?? owned.find(group => group.activeInWindow) ?? owned[0]
    return activeGroup?.active ?? activeGroup?.documents[0] ?? ''
  })
  const activeTab = tabs.find(tab => tab.id === activeTabId)
  const displayTab = activeTab ?? emptyTab
  const isQuery = !!activeTab && isQueryDocument(activeTab)
  const connection = isQuery && activeTab.connectionId ? connections.find(item => item.id === activeTab.connectionId) : undefined
  const liveConnection = connection && isLiveConnection(connection) ? connection : undefined
  const activeConnected = isQuery && (
    activeTab.multiMode
      ? activeTab.multiMode === 'cross'
        ? (activeTab.multiTargets ?? []).some(target => target.enabled && target.provider === 'sqlserver' && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
          && (activeTab.multiTargets ?? []).some(target => target.enabled && target.provider === 'bigquery' && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
        : (activeTab.multiTargets ?? []).some(target => target.enabled && !!target.connectionId && connections.some(item => item.id === target.connectionId && isLiveConnection(item)))
      : !!liveConnection
  )
  const activeRunning = !!activeTab && !!queryState[activeTab.id]?.running
  const backendDown = backendState.status !== 'ready' && backendState.status !== 'starting'
  const appearance = statusBarAppearance(displayTab, connection, connections, rememberedTargets)
  const accent = useConnectionAccent(appearance.accentColor)
  const titleText = activeTab ? `${activeTab.dirty ? '* ' : ''}${activeTab.name} — Varia SQL Manager` : 'Query editor — Varia SQL Manager'

  useEffect(() => { record.title(titleText) }, [record, titleText])

  const activateWindow = () => { controller.activateWindow(record.id) }
  const activateOnPrimaryPress = (event: React.PointerEvent) => { if (event.button === 0) activateWindow() }

  return <div className="popout-window query-popout-window" data-query-popout-window={record.id}>
    <div className="popout-header query-popout-header" onPointerDown={activateOnPrimaryPress} onFocus={activateWindow}>
      <span className="query-popout-title" title={activeTab?.name ?? 'Query editor'}>
        {activeTab ? `${activeTab.dirty ? '● ' : ''}${activeTab.name}` : 'Query editor'}
      </span>
      <button type="button" className="icon-button popout-dock" aria-label="Move window back into main window" title="Move window back into main window"
        onClick={() => controller.moveWindowToMain(record.id)}><Icon name="window" /></button>
    </div>
    <main className="workspace query-popout-workspace">
      <EditorAreaPane controller={controller} windowId={record.id} localStatus={record.status} />
    </main>
    <footer className="status-bar query-popout-footer" aria-label="Status bar"
      data-state={backendDown ? 'error' : activeRunning ? 'executing' : !activeConnected ? 'disconnected' : 'ready'}
      style={{ borderTop: accent ? `2px solid ${accent}` : undefined }}
      onPointerDown={activateOnPrimaryPress} onFocus={activateWindow}>
      {appearance.environment && <span className="status-environment"><span className="visually-hidden">Environment: </span><EnvironmentTag environment={appearance.environment} place="status" about={appearance.environmentAbout} /></span>}
      {activeTab ? <QueryStatusBar tab={activeTab} connection={connection} /> : <span className="query-status" />}
      <EditorStatus tab={activeTab} status={record.status} />
    </footer>
  </div>
}
