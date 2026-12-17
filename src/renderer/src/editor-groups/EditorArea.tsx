import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DockviewGroupPanel, IDockviewPanelProps, IWatermarkPanelProps } from 'dockview-react'
import { editorGroupLimits, windowGroupId } from '../../../shared/editor-groups'
import { isSsisDocumentKind } from '../../../shared/ssis/catalog.ts'
import { tabEmphasisInputFromSettings, tabEmphasisPresentation } from '../../../shared/theme/tab-emphasis'
import ActivityMonitor from '../activity/ActivityMonitor'
import QueryStoreDocument from '../query-store/QueryStoreDocument'
import PlanComparisonTab from '../query-store/PlanComparisonTab'
import AgentOverview from '../agent/AgentOverview'
import AlertDocument from '../agent/AlertDocument'
import CredentialDocument from '../agent/CredentialDocument'
import FleetJobActivity from '../agent/FleetJobActivity'
import JobActivityMonitor from '../agent/JobActivityMonitor'
import AgentRun from '../agent/AgentRun'
import JobDiffDocument from '../agent/JobDiffDocument'
import JobDocument from '../agent/JobDocument'
import LogFileViewer from '../agent/LogFileViewer'
import OperatorDocument from '../agent/OperatorDocument'
import OperatorsDocument from '../agent/OperatorsDocument'
import ProxyDocument from '../agent/ProxyDocument'
import SchedulesDocument from '../agent/SchedulesDocument'
import JobHistory from '../bigquery/JobHistory'
import BigQueryPlanDocument from '../bigquery/BigQueryPlanDocument'
import { useCommandEnabled, useKeybindingLabel } from '../core/useCommand'
import type { Workbench } from '../core/workbench'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import CrossEngineEditor from '../CrossEngineEditor'
import TableDesigner from '../designer/TableDesigner'
import ObjectDiffDocument from '../diff/ObjectDiffDocument'
import { documentInfo, documentKind, isCustomKind, isTextDocument, type QueryTab } from '../documents'
import BigQueryPropertiesTab from '../explorer/BigQueryPropertiesTab'
import PeekTab from '../explorer/PeekTab'
import HelpDocument from '../help/HelpDocument'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import NewDatabase from '../new-database/NewDatabase'
import PaneMenuButton from '../PaneMenuButton'
import PlanDocument from '../plans/PlanDocument'
import DeadlockDocument from '../deadlocks/DeadlockDocument'
import RecentDeadlocksDocument from '../deadlocks/RecentDeadlocksDocument'
import { PlanHistoryDocument } from '../plans/RetainedPlans'
import DatabaseProperties from '../properties/DatabaseProperties'
import TableProperties from '../properties/TableProperties'
import { withKey } from '../query-context'
import QueryBar from '../QueryBar'
import QuerySplit from '../results/QuerySplit'
import ReleaseNotes from '../release-notes/ReleaseNotes'
import RestoreDatabase from '../restore/RestoreDatabase'
import ObjectSearch from '../search/ObjectSearch'
import QueryHistoryPanel from '../history/QueryHistoryPanel'
import type { EditorStatusService } from '../services/editor-status'
import CatalogProperties from '../ssis/CatalogProperties'
import SsisExecutePackage from '../ssis/SsisExecutePackage'
import SsisCandidate from '../agent/SsisCandidate'
import SsisOperations from '../ssis/SsisOperations'
import SsisProperties from '../ssis/SsisProperties'
import { EditorAreaController } from './EditorAreaController'
import QueryPopoutWindow from './QueryPopoutWindow'
import ServerDropLayer from './ServerDropLayer'
import { DocumentTab, tabTooltip } from './SqlDocumentTab'
import { AreaContext, SqlEditorHost, type Area } from './SqlEditorHost'
import { sqlOverflowInfo } from './TabShelves'
import type { EditorPopoutRecord, ExternalStore, TabDocumentAdapter, TabDocumentItem, TabDocumentSnapshot } from './tab-document-host'
import WorkbenchEditorArea, { PaneWindowContext, WorkbenchEditorPane } from './WorkbenchEditorArea'

export { AreaContext, type Area } from './SqlEditorHost'
export { DocumentTab, tabTooltip } from './SqlDocumentTab'
export { EditorAreaController } from './EditorAreaController'
export { groupsOf } from './layout-bounds'
export { PaneWindowContext } from './WorkbenchEditorArea'
export type QueryPopoutRecord = EditorPopoutRecord

const sqlHosts = new WeakMap<EditorAreaController, SqlEditorHost>()

/** Each panel's own SQL document: a text document shows its group's Monaco editor; any other kind renders its own view. */
function DocumentPanel({ api }: { readonly api: IDockviewPanelProps['api'] }) {
  const area = useContext(AreaContext)!
  const { status } = useContext(PaneWindowContext)
  const { documents } = useWorkbench()
  const kind = useServiceSelector(documents, snapshot => documentKind(snapshot.documents.find(document => document.id === api.id)))
  const multiMode = useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === api.id)?.multiMode)
  const [visible, setVisible] = useState(api.isVisible)
  const [group, setGroup] = useState(api.group.id)
  const [planSource, setPlanSource] = useState(false)
  const [xdlSource, setXdlSource] = useState(false)
  const slot = useRef<HTMLDivElement>(null)
  const custom = isCustomKind(kind)
  const text = useRef(!custom)
  text.current = !custom
  useEffect(() => {
    const visibility = api.onDidVisibilityChange(event => {
      const element = slot.current
      if (text.current && element) { if (event.isVisible) area.mount(api.group.id, element, api.id); else area.unmount(api.group.id, element) }
      setVisible(event.isVisible)
    })
    const moved = api.onDidGroupChange(() => setGroup(api.group.id))
    setVisible(api.isVisible); setGroup(api.group.id)
    return () => { visibility.dispose(); moved.dispose() }
  }, [api, area])
  useLayoutEffect(() => {
    const element = slot.current
    if (!visible || custom || !element) return
    area.mount(group, element, api.id)
    return () => area.unmount(group, element)
  }, [area, api.id, group, visible, custom, multiMode])
  if (!custom) {
    const plan = kind === 'sqlplan', xdl = kind === 'xdl', sql = kind === 'sql'
    const activatePanel = () => {
      if (!api.isActive) api.setActive()
      if (documents.getSnapshot().activeId !== api.id) documents.activate(api.id)
    }
    // A hidden tab renders no bar, only its space: the visibility event mounts and measures a query tab's editor before
    // React has rendered the bar back, so the slot is already the size it will keep and that measure is right. (A
    // cross-engine tab has no slot until React commits.)
    const bar = visible ? <QueryBar tabId={api.id} status={status} onActivate={activatePanel} /> : <div className="query-bar" aria-hidden="true" />
    const editor = <div className="editor-container" ref={slot} hidden={(plan && !planSource) || (xdl && !xdlSource)} data-document-id={api.id} />
    if (plan) return <div className="document-view">
      {visible && <PlanDocument documentId={api.id} source={planSource} onSource={setPlanSource} />}
      {editor}
    </div>
    if (xdl) return <div className="document-view">
      {visible && <DeadlockDocument documentId={api.id} source={xdlSource} onSource={setXdlSource} />}
      {editor}
    </div>
    if (sql) return <div className="document-view query-document">
      {bar}
      <QuerySplit tabId={api.id} visible={visible} place={group} cross={multiMode === 'cross'} activate={activatePanel}>
        {multiMode === 'cross' ? <CrossEngineEditor tabId={api.id} visible={visible} primarySlotRef={slot} onActivate={activatePanel} /> : editor}
      </QuerySplit>
    </div>
    return editor
  }
  if (!visible) return null
  const id = api.id
  if (kind === 'planHistory') return <PlanHistoryDocument documentId={id} />
  return <div className="document-view">
    {kind === 'tableDesigner' && <TableDesigner documentId={id} />}
    {kind === 'databaseProperties' && <DatabaseProperties documentId={id} />}
    {kind === 'tableProperties' && <TableProperties documentId={id} />}
    {kind === 'newDatabase' && <NewDatabase documentId={id} />}
    {isSsisDocumentKind(kind) && <SsisProperties documentId={id} />}
    {kind === 'ssisCatalogProperties' && <CatalogProperties documentId={id} />}
    {kind === 'activityMonitor' && <ActivityMonitor documentId={id} />}
    {kind === 'queryStore' && <QueryStoreDocument documentId={id} />}
    {kind === 'planComparison' && <PlanComparisonTab documentId={id} />}
    {kind === 'deadlocks' && <RecentDeadlocksDocument documentId={id} />}
    {kind === 'objectSearch' && <ObjectSearch documentId={id} />}
    {kind === 'objectDiff' && <ObjectDiffDocument documentId={id} />}
    {kind === 'queryHistory' && <QueryHistoryPanel documentId={id} />}
    {kind === 'peek' && <PeekTab documentId={id} />}
    {kind === 'bigQueryProperties' && <BigQueryPropertiesTab documentId={id} />}
    {kind === 'bigQueryJobs' && <JobHistory documentId={id} />}
    {kind === 'bigQueryPlan' && <BigQueryPlanDocument documentId={id} />}
    {kind === 'releaseNotes' && <ReleaseNotes documentId={id} />}
    {kind === 'help' && <HelpDocument documentId={id} />}
    {(kind === 'ssisOperations' || kind === 'ssisExecution') && <SsisOperations documentId={id} />}
    {kind === 'ssisExecutePackage' && <SsisExecutePackage documentId={id} />}
    {kind === 'agentJobActivity' && <JobActivityMonitor documentId={id} />}
    {kind === 'ssisCandidate' && <SsisCandidate documentId={id} />}
    {kind === 'agentRun' && <AgentRun documentId={id} />}
    {kind === 'agentFleetJobActivity' && <FleetJobActivity documentId={id} />}
    {kind === 'agentJob' && <JobDocument documentId={id} />}
    {kind === 'agentJobDiff' && <JobDiffDocument documentId={id} />}
    {kind === 'agentAlert' && <AlertDocument documentId={id} />}
    {kind === 'agentOperator' && <OperatorDocument documentId={id} />}
    {kind === 'agentOperators' && <OperatorsDocument documentId={id} />}
    {kind === 'agentSchedules' && <SchedulesDocument documentId={id} />}
    {kind === 'agentProxy' && <ProxyDocument documentId={id} />}
    {kind === 'credential' && <CredentialDocument documentId={id} />}
    {kind === 'agentLogViewer' && <LogFileViewer documentId={id} />}
    {kind === 'agentOverview' && <AgentOverview documentId={id} />}
    {kind === 'restoreDatabase' && <RestoreDatabase documentId={id} />}
  </div>
}

function SqlNewQueryButton({ group, windowId }: { readonly group: DockviewGroupPanel; readonly windowId?: string }) {
  const { commands } = useWorkbench()
  const enabled = useCommandEnabled('file.new'), key = useKeybindingLabel('file.new')
  return <button type="button" className="icon-button editor-group-new-query" aria-label="New query in this group" title={withKey('New query', key)} disabled={!enabled}
    onClick={() => { group.api.setActive(); void commands.execute('file.new', { editorGroup: windowGroupId(windowId, group.id) }, 'toolbar') }}><Icon name="add" /></button>
}

function EmptyEditor({ group, windowId, restored }: { readonly group?: IWatermarkPanelProps['group']; readonly windowId?: string; readonly restored: boolean }) {
  const { commands, documents, editorGroups } = useWorkbench()
  const openCount = useServiceSelector(documents, snapshot => snapshot.documents.length)
  if (!restored) return null
  const newQuery = { label: 'New query', run: () => void commands.execute('file.new', undefined, 'toolbar') }
  if (!windowId && openCount > 0) {
    const state = <EmptyState className="workspace-empty" icon="window" title="All open queries are in separate windows"
      actions={[{ label: 'Move all back into main window', primary: true, run: () => editorGroups.moveAllToMainWindow() }, newQuery]} />
    return <div className="editor-empty">{!group && <div className="editor-group-actions"><PaneMenuButton pane="editor" workspace="sql" /></div>}{state}</div>
  }
  const state = <EmptyState className="workspace-empty" icon="file-code" title="No open queries" actions={[{ ...newQuery, primary: true }, { label: 'Open SQL file', run: () => void commands.execute('file.open', undefined, 'toolbar') }]} />
  return <div className="editor-empty">{!windowId && !group && <div className="editor-group-actions"><PaneMenuButton pane="editor" workspace="sql" /></div>}{state}</div>
}

function createSqlTabAdapter(workbench: Workbench, sqlHost: SqlEditorHost): TabDocumentAdapter {
  const itemCache = new WeakMap<QueryTab, TabDocumentItem>()
  const toItem = (tab: QueryTab): TabDocumentItem => {
    const cached = itemCache.get(tab)
    if (cached) return cached
    const kind = documentInfo(tab)
    const overflow = sqlOverflowInfo(tab)
    const tabIcon = tab.multiMode === 'cross'
      ? 'query-cross-engine'
      : tab.multiMode === 'same'
        ? (tab.provider === 'bigquery' ? 'query-bigquery' : 'query-tsql')
        : kind.icon
    const item: TabDocumentItem = {
      id: tab.id,
      name: tab.name,
      dirty: tab.dirty,
      pinned: tab.pinned,
      icon: tabIcon,
      iconLabel: kind.label,
      tooltip: tabTooltip(tab),
      ...overflow,
      canPin: isTextDocument(tab),
      canRename: true,
      canPopOut: isTextDocument(tab),
      readOnly: tab.file?.readOnly
    }
    itemCache.set(tab, item)
    return item
  }
  let cachedRaw: ReturnType<Workbench['documents']['getSnapshot']> | undefined
  let cachedSnapshot: TabDocumentSnapshot | undefined
  const store: ExternalStore<TabDocumentSnapshot> = {
    getSnapshot: () => {
      const raw = workbench.documents.getSnapshot()
      if (raw === cachedRaw && cachedSnapshot) return cachedSnapshot
      cachedRaw = raw
      cachedSnapshot = {
        documents: raw.documents.map(toItem),
        activeId: raw.activeId,
        busy: raw.busy
      }
      return cachedSnapshot
    },
    subscribe: listener => workbench.documents.subscribe(listener)
  }
  return {
    workspace: 'sql',
    tablistLabel: 'Query documents',
    overflowNoun: 'query',
    editorGroups: workbench.editorGroups,
    store,
    tabRename: workbench.tabRename,
    get: id => {
      const tab = workbench.documents.get(id)
      return tab ? toItem(tab) : undefined
    },
    activate: id => { workbench.documents.activate(id) },
    reorder: ids => { workbench.documents.reorder(ids) },
    close: (id, source) => { void workbench.commands.execute('file.close', { tabId: id }, source) },
    setPinned: (id, pinned) => workbench.documents.setPinned(id, pinned),
    focusDocument: () => { workbench.documents.focusActive() },
    dropPendingFocus: () => { workbench.documents.dropPendingFocus() },
    canPopOut: id => isTextDocument(workbench.documents.get(id)),
    canOpenInPopout: id => !isCustomKind(documentKind(workbench.documents.get(id))),
    contextMenuTarget: (id, popout) => workbench.documents.get(id)
      ? { kind: 'documentTab', tabId: id, workspace: 'sql', ...popout ? { popout: true } : {} }
      : null,
    onStripDoubleClick: groupId => { void workbench.commands.execute('file.new', { editorGroup: groupId }, 'toolbar') },
    onBeforeMoveToWindow: ids => { for (const id of ids) workbench.documents.detachDocument(id) },
    onPopoutRecordClosing: (record, ownedIds, ownerOf) => {
      const goToLine = workbench.editorDialogs.getSnapshot().goToLine
      if (goToLine && (
        ownedIds?.includes(goToLine.tabId)
        || ownerOf(goToLine.tabId) === record.id
        || (!record.window.closed && !!record.window.document?.querySelector?.('.go-to-line-dialog'))
      )) {
        workbench.editorDialogs.closeGoToLine()
      }
    },
    onPaneMounted: pane => sqlHost.onPaneMounted(pane),
    onPaneUnmounted: windowId => { sqlHost.onPaneUnmounted(windowId) },
    onGroupRemoved: (windowId, groupId) => { sqlHost.onGroupRemoved(windowId, groupId) },
    onPaneStateChanged: () => { sqlHost.followStatus() },
    onRestorePrunePane: (windowId, api) => { sqlHost.prunePane(windowId, api) },
    popoutWindowTitle: activeDoc => activeDoc ? `${activeDoc.dirty ? '* ' : ''}${activeDoc.name} — Varia SQL Manager` : 'Query editor — Varia SQL Manager',
    popoutRootAttributes: windowId => ({ 'data-query-popout': windowId }),
    renderPanel: (_id, { api }) => <DocumentPanel api={api} />,
    renderTab: (_id, { props }) => <DocumentTab {...props} />,
    renderGroupActions: (group, windowId) => <SqlNewQueryButton group={group} windowId={windowId} />,
    renderWatermark: ({ group, windowId, restored }) => <EmptyEditor group={group} windowId={windowId} restored={restored} />,
    renderPaneOverlay: (root, windowId) => <ServerDropLayer root={root} windowId={windowId} />,
    groupCapWarning: scope => scope === 'window'
      ? `The query editor shows at most ${editorGroupLimits.groups} editor groups per window.`
      : `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`,
    popoutErrorWarning: docName => `Could not open a new window for ${docName}. The query stays in its current window.`
  }
}

/** Shared SQL Dockview editor surface rendered inside Main Window (`windowId === undefined`) and every OS query window. */
export function EditorAreaPane({ controller, windowId, localStatus }: {
  readonly controller: EditorAreaController
  readonly windowId?: string
  readonly localStatus?: EditorStatusService
}) {
  const { settings } = useWorkbench()
  const tabKey = useServiceSelector(settings, snapshot => {
    const v = snapshot.values
    return `${v['textEditor.editorTab.activeTabEmphasis']}|${v['textEditor.editorTab.indicatorColorMode']}|${v['textEditor.editorTab.indicatorCustomColor']}|${v['textEditor.editorTab.indicatorThicknessPx']}|${v['textEditor.editorTab.activeWashOpacity']}|${v['textEditor.editorTab.activeFrameOpacity']}|${v['textEditor.editorTab.inactiveTabOpacity']}|${v['textEditor.editorTab.inactiveConnectionStripeOpacity']}|${v['textEditor.editorTab.unfocusedSplitEmphasis']}|${v['textEditor.editorTab.showDialectIcons']}|${v['textEditor.editorTab.dialectIconColoring']}`
  })
  const tabPresentation = useMemo(
    () => tabEmphasisPresentation(tabEmphasisInputFromSettings(settings.getSnapshot().values)),
    [settings, tabKey]
  )
  const [paneVersion, setPaneVersion] = useState(0)
  const sqlHost = sqlHosts.get(controller)
  const paneArea = useMemo<Area>(() => ({
    mount: (group, slot, id) => { sqlHost?.mount(windowId, group, slot, id) },
    unmount: (group, slot) => { sqlHost?.unmount(windowId, group, slot) },
    syncStatus: () => { sqlHost?.followStatus() }
  }), [sqlHost, windowId, paneVersion])
  return <AreaContext.Provider value={paneArea}>
    <WorkbenchEditorPane controller={controller} adapter={controller.adapter} windowId={windowId} localStatus={localStatus} onPaneVersion={setPaneVersion} tabPresentation={tabPresentation} />
  </AreaContext.Provider>
}

/** SQL Workbench's editor area: thin adapter over `WorkbenchEditorArea` owning Monaco `GroupEditor`s, `QueryBar`, `ServerDropLayer`, and `QueryPopoutWindow`. */
export default function EditorArea() {
  const workbench = useWorkbench()
  const [{ controller, adapter, sqlHost }] = useState(() => {
    let ctrl!: EditorAreaController
    const host = new SqlEditorHost(workbench, windowId => ctrl.isFocusInArea(windowId))
    const baseAdapter = createSqlTabAdapter(workbench, host)
    const sqlAdapter: TabDocumentAdapter = {
      ...baseAdapter,
      renderPopoutWindow: record => <QueryPopoutWindow record={record} controller={ctrl} />
    }
    ctrl = new EditorAreaController(workbench, sqlAdapter)
    sqlHosts.set(ctrl, host)
    return { controller: ctrl, adapter: sqlAdapter, sqlHost: host }
  })
  useLayoutEffect(() => {
    sqlHost.attach()
    return () => { sqlHost.dispose() }
  }, [sqlHost])
  return <WorkbenchEditorArea
    adapter={adapter}
    controller={controller}
    renderMainPane={ctrl => <EditorAreaPane controller={ctrl} />}
  />
}
