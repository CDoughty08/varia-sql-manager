import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ServerDropLayer, { bindServerDrop } from './ServerDropLayer'
import { DockviewReact, positionToDirection, themeDark, themeLight, type DockviewApi, type DockviewGroupPanel, type DockviewReadyEvent, type IDockviewHeaderActionsProps, type IDockviewPanel, type IDockviewPanelHeaderProps, type IDockviewPanelProps, type IWatermarkPanelProps, type Position, type SerializedDockview } from 'dockview-react'
import { captureEditorGroups, editorGroupLimits, layoutViews, parseWindowGroupId, restoreEditorLayout, windowGroupId, type EditorGroupNode, type EditorGroupsLayout, type EditorPopoutBounds, type EditorPopoutWindow, type EditorTabRows, type RestoredEditorWindow } from '../../../shared/editor-groups'
import { editorPopoutLimits } from '../../../shared/popouts'
import { environmentPreset, environmentTag } from '../../../shared/environments'
import { targetServerName, type ConnectionTarget } from '../../../shared/connection-targets'
import { connectionPresets } from '../../../shared/theme/connection-colors'
import type { LiveConnection } from '../services/connections'
import { queryConnectionPresentation } from '../query-connection'
import { isSsisDocumentKind } from '../../../shared/ssis/catalog.ts'
import type { ThemeType } from '../../../shared/theme/types'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import type { Workbench } from '../core/workbench'
import { focusWhenDrawn } from '../core/modal'
import { nextFrame } from '../core/frame'
import { focusWindowOf, isElement } from '../core/focus'
import { observeResize, windowOf, windows } from '../core/windows'
import { useCommandEnabled, useKeybindingLabel } from '../core/useCommand'
import { withKey } from '../query-context'
import { documentInfo, documentKind, isCustomKind, isQueryDocument, isTextDocument, type QueryTab } from '../documents'
import { DockingGuides, type CrossWindowDragHost } from '../docking-guides'
import { documentDrag } from '../popouts/drag'
import TabShelves from './TabShelves'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import { EditorStatusService } from '../services/editor-status'
import { preparePopoutDocument, type PopoutDocument } from '../popouts/popout-document'
import QueryPopoutWindow from './QueryPopoutWindow'
import EnvironmentTag from '../EnvironmentTag'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import ReleaseNotes from '../release-notes/ReleaseNotes'
import HelpDocument from '../help/HelpDocument'
import { useMenuTarget } from '../menus/useMenuTarget'
import PaneMenuButton from '../PaneMenuButton'
import TabRenameBox from '../TabRenameBox'
import type { EditorGroupHost, EditorGroupInfo, EditorMove } from '../services/editor-groups'
import { liveQuerySession } from '../services/queries'
import TableDesigner from '../designer/TableDesigner'
import SsisProperties from '../ssis/SsisProperties'
import CatalogProperties from '../ssis/CatalogProperties'
import DatabaseProperties from '../properties/DatabaseProperties'
import TableProperties from '../properties/TableProperties'
import NewDatabase from '../new-database/NewDatabase'
import RestoreDatabase from '../restore/RestoreDatabase'
import ActivityMonitor from '../activity/ActivityMonitor'
import SsisOperations from '../ssis/SsisOperations'
import SsisExecutePackage from '../ssis/SsisExecutePackage'
import JobActivityMonitor from '../agent/JobActivityMonitor'
import JobDocument from '../agent/JobDocument'
import AlertDocument from '../agent/AlertDocument'
import OperatorDocument from '../agent/OperatorDocument'
import OperatorsDocument from '../agent/OperatorsDocument'
import SchedulesDocument from '../agent/SchedulesDocument'
import ProxyDocument from '../agent/ProxyDocument'
import CredentialDocument from '../agent/CredentialDocument'
import LogFileViewer from '../agent/LogFileViewer'
import AgentOverview from '../agent/AgentOverview'
import ObjectSearch from '../search/ObjectSearch'
import PeekTab from '../explorer/PeekTab'
import BigQueryPropertiesTab from '../explorer/BigQueryPropertiesTab'
import JobHistory from '../bigquery/JobHistory'
import PlanDocument from '../plans/PlanDocument'
import QueryBar from '../QueryBar'
import QuerySizeWarning from '../QuerySizeWarning'
import CrossEngineEditor from '../CrossEngineEditor'
import { multiTargetTriggerSummary, resolveMultiTargets } from '../MultiTargetPopover'

/**
 * The query editor panel's editor groups (docs/editor-groups.md): a Dockview of its own inside the workbench's editor
 * panel and inside every OS query popout window, one panel per open document. Each group has its own tab strip and one
 * Monaco editor, which moves into whichever text document the group shows; DocumentService keeps the documents and their
 * models. Tabs drag along a strip, into another group, or onto a group's side to split it (the compass shows where).
 */

/** One editor group's Monaco editor and the element it lives in, which moves into the text document the group shows. */
interface GroupEditor { readonly element: HTMLDivElement; readonly editor: QueryEditorInstance; shows: string; dispose(): void }
export interface Area {
  /** Shows document `id` in group `group`'s editor, in `slot`. */
  mount(group: string, slot: HTMLElement, id: string): void
  /** `slot` no longer shows group `group`'s editor (its document is hidden, or moved). */
  unmount(group: string, slot: HTMLElement): void
  /** Rebinds the status bar's caret tracker after a secondary editor binds, unbinds, or takes focus. */
  syncStatus(): void
}
export const AreaContext = createContext<Area | null>(null)
export const PaneWindowContext = createContext<{ readonly windowId?: string; readonly status?: EditorStatusService }>({})
const RestoredContext = createContext(false)

/** An open OS query popout window holding a full Dockview `EditorAreaPane`. */
export interface QueryPopoutRecord {
  readonly id: string
  readonly name: string
  readonly window: Window
  readonly root: HTMLElement
  readonly status: EditorStatusService
  bounds: EditorPopoutBounds
  /** Documents (and optional full split-tree JSON for Hot Exit restore) waiting for `<DockviewReact onReady>`. */
  pendingInit?: { readonly documents: readonly string[]; readonly active?: string; readonly layout?: SerializedDockview }
  /** Suppresses synthetic OS focus on restored non-active popouts so they do not steal activeId at startup. */
  suppressInitialFocus?: boolean
  /** When true, synthetic OS focus on this restored popout hands OS focus back to Main Window. */
  refocusMainOnInitialFocus?: boolean
  title(value: string): void
  dispose(): void
}

interface FrozenPopoutSnapshot {
  readonly id: string
  readonly layout?: SerializedDockview
  readonly tabRows: ReadonlyMap<string, EditorTabRows>
  readonly documents: readonly string[]
  readonly active?: string
  readonly bounds: EditorPopoutBounds
  closedDuringClose: boolean
}

interface PaneRuntime {
  readonly key: string
  readonly windowId?: string
  readonly api: DockviewApi
  readonly root: HTMLElement
  readonly parking: HTMLDivElement
  readonly guides: DockingGuides
  readonly editors: Map<string, GroupEditor>
  readonly disposables: { dispose(): void }[]
  readonly regions: { refresh(): void; dispose(): void }
  readonly localStatus?: EditorStatusService
  localStatusBinding?: { editor: QueryEditorInstance['instance']; binding: { dispose(): void } }
  focusInArea: boolean
  sortingPins: boolean
}

const redPresetColor = connectionPresets.find(preset => preset.name === 'red')!.stored
const purplePresetColor = connectionPresets.find(preset => preset.name === 'purple')!.stored
const clampSize = (value: number, min: number) => Math.min(editorPopoutLimits.maxSize, Math.max(min, Math.round(Number.isFinite(value) ? value : min)))
const clampCoordinate = (value: number) => Math.min(32_000, Math.max(-32_000, Math.round(Number.isFinite(value) ? value : 0)))
const paneKey = (windowId: string | undefined) => windowId || 'main'

const panelOptions = (id: string, title: string) => ({ id, contentComponent: 'document', tabComponent: 'document', title, renderer: 'onlyWhenVisible' as const })
const addOptions = (id: string, title: string) => ({ id, component: 'document', tabComponent: 'document', title, renderer: 'onlyWhenVisible' as const })
const areaThemes = {
  dark: { ...themeDark, name: 'varia-dark-groups', className: 'dockview-theme-dark varia-dock editor-groups' },
  light: { ...themeLight, name: 'varia-light-groups', className: 'dockview-theme-light varia-dock editor-groups' }
} satisfies Record<ThemeType, typeof themeDark>

/** A tab's tooltip: its file's path (or the name it would have, when renamed), its state, and where a reopened query was. */
export function tabTooltip(tab: QueryTab): string {
  const what = tab.file?.path ?? tab.baseName ?? tab.name
  return `${what}${tab.file?.readOnly ? ' (read-only)' : ''}${tab.dirty ? ' (unsaved changes)' : ''}${tab.lastServer ? `
Last connected to ${tab.lastServer}` : ''}`
}

/** The groups in order from Dockview's layout, qualified by `windowId` (`main:<id>` or `<windowId>:<id>`). */
export function groupsOf(json: SerializedDockview, windowId?: string): EditorGroupInfo[] {
  const groups: EditorGroupInfo[] = []
  type Node = SerializedDockview['grid']['root']
  const leaf = (data: { id: string; views: string[]; activeView?: string }) => {
    groups.push({
      id: windowGroupId(windowId, data.id),
      documents: [...data.views],
      ...data.activeView ? { active: data.activeView } : {},
      ...windowId ? { windowId } : {},
      ...json.activeGroup === data.id ? { activeInWindow: true } : {}
    })
  }
  const walk = (node: Node) => { if (node.type === 'leaf') leaf(node.data as { id: string; views: string[]; activeView?: string }); else (node.data as Node[]).forEach(walk) }
  walk(json.grid.root)
  return groups
}

/** Each panel's own document: a text document shows its group's editor; any other kind renders its own view. */
function DocumentPanel({ api }: IDockviewPanelProps) {
  const area = useContext(AreaContext)!
  const { status } = useContext(PaneWindowContext)
  const { documents } = useWorkbench()
  const kind = useServiceSelector(documents, snapshot => documentKind(snapshot.documents.find(document => document.id === api.id)))
  const multiMode = useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === api.id)?.multiMode)
  // Dockview keeps a panel's React tree while its tab is hidden; only the documents a group shows render, as the single
  // editor's workbench rendered only the active one.
  const [visible, setVisible] = useState(api.isVisible)
  const [group, setGroup] = useState(api.group.id)
  const [planSource, setPlanSource] = useState(false)
  const slot = useRef<HTMLDivElement>(null)
  const custom = isCustomKind(kind)
  const text = useRef(!custom)
  text.current = !custom
  useEffect(() => {
    // The group's editor moves in as the tab is chosen, not after React renders: a command that activates a document
    // and then uses its editor (Next Bookmark, Go to Query) finds it showing that document.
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
  // A text document keeps its (empty) slot while hidden, so the editor can move in the moment its tab is chosen.
  if (!custom) {
    const plan = kind === 'sqlplan', sql = kind === 'sql'
    const activatePanel = () => {
      if (!api.isActive) api.setActive()
      if (documents.getSnapshot().activeId !== api.id) documents.activate(api.id)
    }
    if (sql && multiMode === 'cross') {
      return <div className="document-view">
        {visible && <QueryBar tabId={api.id} status={status} onActivate={activatePanel} />}
        {visible && <QuerySizeWarning tabId={api.id} status={status} />}
        <CrossEngineEditor tabId={api.id} visible={visible} primarySlotRef={slot} onActivate={activatePanel} />
      </div>
    }
    const editor = <div className="editor-container" ref={slot} hidden={plan && !planSource} data-document-id={api.id} />
    if (plan) return <div className="document-view">
      {visible && <PlanDocument documentId={api.id} source={planSource} onSource={setPlanSource} />}
      {editor}
    </div>
    if (sql) return <div className="document-view">
      {visible && <QueryBar tabId={api.id} status={status} onActivate={activatePanel} />}
      {visible && <QuerySizeWarning tabId={api.id} status={status} />}
      {editor}
    </div>
    return editor
  }
  if (!visible) return null
  const id = api.id
  return <div className="document-view">
    {kind === 'tableDesigner' && <TableDesigner documentId={id} />}
    {kind === 'databaseProperties' && <DatabaseProperties documentId={id} />}
    {kind === 'tableProperties' && <TableProperties documentId={id} />}
    {kind === 'newDatabase' && <NewDatabase documentId={id} />}
    {isSsisDocumentKind(kind) && <SsisProperties documentId={id} />}
    {kind === 'ssisCatalogProperties' && <CatalogProperties documentId={id} />}
    {kind === 'activityMonitor' && <ActivityMonitor documentId={id} />}
    {kind === 'objectSearch' && <ObjectSearch documentId={id} />}
    {kind === 'peek' && <PeekTab documentId={id} />}
    {kind === 'bigQueryProperties' && <BigQueryPropertiesTab documentId={id} />}
    {kind === 'bigQueryJobs' && <JobHistory documentId={id} />}
    {kind === 'releaseNotes' && <ReleaseNotes documentId={id} />}
    {kind === 'help' && <HelpDocument documentId={id} />}
    {kind === 'ssisOperations' && <SsisOperations documentId={id} />}
    {kind === 'ssisExecutePackage' && <SsisExecutePackage documentId={id} />}
    {kind === 'agentJobActivity' && <JobActivityMonitor documentId={id} />}
    {kind === 'agentJob' && <JobDocument documentId={id} />}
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

const emptySwatches: readonly string[] = []
const tabConnectionKey = (conn: LiveConnection) =>
  `${conn.id}:${conn.generation}:${conn.targetId ?? ''}:${conn.lost ? 1 : 0}:${conn.lifecycle?.state ?? ''}:${conn.displayName ?? ''}:${conn.server}:${conn.color ?? ''}:${conn.environment ?? conn.options.environment ?? ''}:${conn.providerId ?? conn.options.provider ?? ''}`
const tabTargetKey = (target: ConnectionTarget) => {
  const lifecycle = target.lifecycle
  const lc = lifecycle ? `${lifecycle.state}:${'handle' in lifecycle && lifecycle.handle ? `${lifecycle.handle.id}:${lifecycle.handle.generation}` : ''}` : ''
  return `${target.id}:${lc}:${target.details.displayName ?? ''}:${targetServerName(target.options)}:${target.details.color ?? ''}:${target.details.environment ?? ''}`
}

/** A document's tab: its kind, name, environment, read-only, running and unsaved marks, and Close; double-click renames it. */
export function DocumentTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const workbench = useWorkbench(), id = api.id
  const { windowId } = useContext(PaneWindowContext)
  const tab = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(document => document.id === id))
  const busy = useServiceSelector(workbench.documents, snapshot => snapshot.busy)
  const query = useServiceSelector(workbench.queries, snapshot => snapshot[id]), running = !!query?.running
  const renaming = useServiceSelector(workbench.tabRename, snapshot => snapshot.id === id)
  const isMulti = !!tab?.multiMode
  const isCross = tab?.multiMode === 'cross'
  // Subscribe only to connections and remembered targets referenced by this tab so unrelated connection updates skip re-renders.
  const connRev = useServiceSelector(workbench.connections, list => {
    if (!tab) return ''
    if (!isMulti) {
      const conn = tab.connectionId ? list.find(value => value.id === tab.connectionId) : undefined
      return conn ? tabConnectionKey(conn) : ''
    }
    const multiTargets = tab.multiTargets ?? []
    const connIds = new Set(multiTargets.map(target => target.connectionId).filter((value): value is string => !!value))
    const targetIds = new Set(multiTargets.map(target => target.targetId).filter((value): value is string => !!value))
    return list
      .filter(conn => connIds.has(conn.id) || (!!conn.targetId && targetIds.has(conn.targetId)))
      .map(tabConnectionKey)
      .join('|')
  })
  const targetRev = useServiceSelector(workbench.targets, list => {
    if (!tab) return ''
    if (!isMulti) {
      const target = tab.targetId ? list.find(value => value.id === tab.targetId) : undefined
      return target ? tabTargetKey(target) : ''
    }
    const targetIds = new Set((tab.multiTargets ?? []).map(target => target.targetId).filter((value): value is string => !!value))
    return list.filter(target => targetIds.has(target.id)).map(tabTargetKey).join('|')
  })
  const { connection, presentation, multiSummary, multiResolved } = useMemo(() => {
    const connections = workbench.connections.getSnapshot()
    const rememberedTargets = workbench.targets.getSnapshot()
    const conn = tab?.connectionId ? connections.find(value => value.id === tab.connectionId) : undefined
    const pres = queryConnectionPresentation(tab ?? {}, conn, tab?.targetId ? rememberedTargets.find(target => target.id === tab.targetId) : undefined)
    const summary = isMulti && tab ? multiTargetTriggerSummary(tab, connections, rememberedTargets) : undefined
    const resolved = isMulti && tab ? resolveMultiTargets(tab, connections, rememberedTargets).filter(item => item.target.enabled) : []
    return { connection: conn, presentation: pres, multiSummary: summary, multiResolved: resolved }
  }, [tab, isMulti, connRev, targetRev, workbench.connections, workbench.targets])
  const environment = presentation.environment
  const prodTarget = isMulti ? multiResolved.find(item => environmentPreset(item.environment) === 'Production') : undefined
  const multiAccentColor = isMulti ? (prodTarget ? (prodTarget.color ?? redPresetColor) : isCross ? purplePresetColor : multiResolved.find(item => item.color)?.color) : undefined
  const accentColorInput = isMulti ? multiAccentColor : presentation.color
  const swatchColorInputs = isMulti && multiSummary ? multiSummary.colors.slice(0, 4) : emptySwatches
  // Narrow theme subscription: only re-render when this tab's resolved accent or swatches actually change.
  const tabAccent = useServiceSelector(workbench.theme, () => workbench.theme.accent(accentColorInput))
  const tabSwatchesKey = useServiceSelector(workbench.theme, () =>
    swatchColorInputs.map(color => workbench.theme.accent(color) ?? '').filter(Boolean).join('|')
  )
  const tabSwatches = tabSwatchesKey ? tabSwatchesKey.split('|') : emptySwatches
  const element = useRef<HTMLDivElement | null>(null)
  // Selected in its group: the group shows it.
  const [selected, setSelected] = useState(api.isVisible)
  useEffect(() => { setSelected(api.isVisible); const visibility = api.onDidVisibilityChange(event => setSelected(event.isVisible)); return () => visibility.dispose() }, [api])
  const menuTarget = useMenuTarget<HTMLDivElement>(() => workbench.documents.get(id) ? { kind: 'documentTab', tabId: id, ...windowId ? { popout: true } : {} } : null)
  const ref = useCallback((node: HTMLDivElement | null) => { element.current = node; menuTarget(node) }, [menuTarget])
  // Dockview's tab element is the tab (role, name, selection, roving focus): F2 renames while it has focus, and screen
  // readers hear its environment.
  // A query's live SQL session shows after its name, and screen readers hear it with the tab's environment and pin.
  const spid = tab && isQueryDocument(tab) && !isMulti && !presentation.disconnected ? liveQuerySession(query, connection)?.spid : undefined
  const session = spid === undefined ? 'No live SQL session' : `SQL session ID ${spid}`
  const multiNames = multiResolved.map(item => item.name).join(', ')
  const description = isMulti && multiSummary
    ? [multiSummary.label, isCross && 'Cross-Engine read-only', tab?.pinned && 'Pinned', tab?.file?.readOnly && 'Read-only', running && 'Executing'].filter(Boolean).join('. ') || undefined
    : [presentation.disconnected && presentation.server && presentation.label, environmentTag(environment)?.description, tab?.pinned && 'Pinned', tab?.file?.readOnly && 'Read-only', running && 'Executing', spid !== undefined && session].filter(Boolean).join('. ') || undefined
  const tooltip = tab
    ? isMulti && multiSummary
      ? [tabTooltip(tab), multiSummary.label, multiNames, isCross && 'Cross-Engine SELECT (read-only)', running && 'Executing'].filter(Boolean).join('\n')
      : [tabTooltip(tab), presentation.disconnected && presentation.server && presentation.label, environmentTag(environment)?.description, running && 'Executing'].filter(Boolean).join('\n')
    : ''
  useEffect(() => {
    const update = () => {
      const host = element.current?.closest<HTMLElement>('.dv-tab')
      if (!host) return
      host.dataset.documentTab = ''
      host.title = tooltip
      if (description) host.setAttribute('aria-description', description)
      else host.removeAttribute('aria-description')
    }
    update()
    // Moving or reordering a panel replaces its native tab wrapper while retaining this React header.
    const layout = containerApi.onDidLayoutChange(update)
    return () => layout.dispose()
  }, [containerApi, description, tooltip])
  const name = tab?.name
  const rememberedServer = tab && !isMulti && isQueryDocument(tab) && presentation.disconnected ? presentation.server : undefined
  // The SID chip stays on whole pixels as its text changes (including Disconnected <-> SID transitions). Shelf columns already keep tab origins on whole pixels.
  const sidText = tab && isQueryDocument(tab) ? (rememberedServer ? 'Disconnected' : String(spid ?? '')) : undefined
  useLayoutEffect(() => {
    const host = element.current, boxes = [...host?.querySelectorAll<HTMLElement>('.tab-sid') ?? []]
    if (!host || !boxes.length) return
    const owner = host.ownerDocument, view = windowOf(host)
    const snap = () => {
      for (const box of boxes) {
        if (!box.getClientRects().length) continue
        const text = owner.createRange(), style = view.getComputedStyle(box)
        text.selectNodeContents(box)
        const width = text.getBoundingClientRect().width
        if (width > 0) box.style.width = `${Math.ceil(width + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) - 0.01)}px`
      }
    }
    snap()
    let current = true
    void owner.fonts?.ready.then(() => { if (current) snap() })
    // Shelf layout can resize the slot after the strip's observer runs. Observe the tab's final width and padding.
    const shown = observeResize(host, snap)
    return () => { current = false; shown.dispose() }
  }, [name, sidText, rememberedServer, renaming])
  // The close button and the rename box take the pointer for themselves: Dockview would otherwise choose the tab, or
  // start dragging it, on the press.
  useEffect(() => {
    const node = element.current
    if (!node) return
    const own = (event: PointerEvent) => { if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin, .tab-rename')) event.stopPropagation() }
    node.addEventListener('pointerdown', own)
    return () => node.removeEventListener('pointerdown', own)
  }, [])
  if (!tab) return null
  const kind = documentInfo(tab), pin = `${tab.pinned ? 'Unpin' : 'Pin'} ${tab.name}`
  const tabIcon = isMulti ? (isCross ? 'split-horizontal' : tab.provider === 'bigquery' ? 'bigquery' : 'server') : kind.icon
  const tabIconLabel = isMulti ? (isCross ? 'Cross-Engine SELECT' : tab.provider === 'bigquery' ? 'Multi-Project BigQuery' : 'Multi-Server SQL') : kind.label
  const sid = !isMulti && isQueryDocument(tab) && (spid !== undefined || !!rememberedServer) && <span className="tab-sid" title={session} aria-hidden="true">{rememberedServer ? 'Disconnected' : `SID ${spid}`}</span>
  const metadata = isMulti ? true : !!(sid || environmentTag(environment))
  return <div
    className={selected ? 'query-tab active' : 'query-tab'}
    ref={ref}
    data-tab-id={id}
    data-dirty={tab.dirty || undefined}
    data-pinned={tab.pinned || undefined}
    data-query={isQueryDocument(tab) || undefined}
    data-multi-server={isMulti || undefined}
    data-cross-engine={isCross || undefined}
    data-tab-accent={tabAccent ? '' : undefined}
    style={accentVariable(tabAccent)}
    onDoubleClick={event => {
      if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin')) return
      if (windowId && workbench.gestures.matches('popout.returnToMain', event)) { workbench.editorGroups.moveToMainWindow(id); return }
      if (workbench.gestures.matches('documentTabs.rename', event)) workbench.tabRename.start(id)
    }}>
    <div className={renaming ? 'tab-select tab-renaming' : 'tab-select'}>
      <Icon name={tabIcon} className="tab-icon" label={tabIconLabel} />
      <div className="tab-content">
        <div className="tab-title">{renaming ? <TabRenameBox tabId={id} name={tab.name} service={workbench.tabRename} /> : <>
          <span className="tab-name">{tab.name}</span>{tab.file?.readOnly && <Icon name="lock" className="tab-readonly" label="Read-only" />}{running && <Icon name="loading" spin className="tab-running" label="Executing" />}
        </>}</div>
        {metadata && <div className="tab-metadata">
          {isMulti && multiSummary ? <>
            {tabSwatches.length > 0 && <span className="tab-swatch-stack" aria-hidden="true">
              {tabSwatches.map((bg, index) => <span key={index} className="tab-swatch" style={{ background: bg }} />)}
            </span>}
            {multiSummary.prodCount > 0 && <EnvironmentTag environment="Production" place="tab" about={`${multiSummary.prodCount} Production`} />}
            <span className="tab-multi-summary" aria-hidden="true">{isCross ? `${multiSummary.sqlCount} SQL + ${multiSummary.bqCount} BQ` : multiSummary.shortLabel}</span>
          </> : <>
            <EnvironmentTag environment={environment} place="tab" />{rememberedServer && <span className="tab-remembered-server" aria-hidden="true">{rememberedServer}</span>}{sid}
          </>}
        </div>}
      </div>
      {tab.dirty && <span className="dirty-dot" role="img" aria-label="Unsaved changes" />}
    </div>
    {/* Pinned tabs come first in their group (EditorAreaController.keepPinsFirst); focus stays on the tab as it moves. */}
    {isTextDocument(tab) && <button type="button" className="tab-pin" tabIndex={-1} aria-label={pin} title={pin} disabled={busy || workbench.documents.isFilling(id)}
      onClick={() => {
        if (!workbench.documents.setPinned(id, !tab.pinned)) return
        const owner = element.current?.ownerDocument ?? document
        focusWhenDrawn(nextFrame, () => owner.querySelector<HTMLElement>(`.editor-groups .dv-tab [data-tab-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus(), { preserveUserInput: true })
      }}>
      <Icon name={tab.pinned ? 'pinned' : 'pin'} />
    </button>}
    <button type="button" className="tab-close" tabIndex={-1} aria-label={`Close ${tab.name}`} title={running ? `Close ${tab.name} (its query is executing)` : `Close ${tab.name}`} disabled={busy}
      onClick={() => void workbench.commands.execute('file.close', { tabId: id }, 'toolbar')}><Icon name="close" /></button>
  </div>
}

/** The tab's connection color, for the server drop's swap (styles.css). */
const accentVariable = (accent: string | undefined): Record<string, string> => accent ? { '--tab-accent': accent } : {}

/** The editor panel's ⋯ menu, in the group whose header is at the main editor area's top right. */
function GroupActions({ group, containerApi }: IDockviewHeaderActionsProps) {
  const { commands } = useWorkbench()
  const { windowId } = useContext(PaneWindowContext)
  const enabled = useCommandEnabled('file.new'), key = useKeybindingLabel('file.new')
  const [corner, setCorner] = useState(false)
  useEffect(() => {
    if (windowId) { setCorner(false); return }
    const check = () => {
      const root = group.element.closest('.editor-groups-root')?.getBoundingClientRect(), box = group.element.getBoundingClientRect()
      setCorner(!!root && group.api.location.type === 'grid' && Math.abs(box.top - root.top) < 2 && Math.abs(box.right - root.right) < 2)
    }
    check()
    const layout = containerApi.onDidLayoutChange(check), location = group.api.onDidLocationChange(check)
    return () => { layout.dispose(); location.dispose() }
  }, [group, containerApi, windowId])
  return <><TabShelves group={group} windowId={windowId} /><div className="editor-group-actions">
    <button type="button" className="icon-button editor-group-new-query" aria-label="New query in this group" title={withKey('New query', key)} disabled={!enabled}
      onClick={() => { group.api.setActive(); void commands.execute('file.new', { editorGroup: windowGroupId(windowId, group.id) }, 'toolbar') }}><Icon name="add" /></button>
    {!windowId && corner && <PaneMenuButton pane="editor" />}
  </div></>
}

function EmptyEditor({ group }: IWatermarkPanelProps) {
  const { commands, documents, editorGroups } = useWorkbench(), restored = useContext(RestoredContext)
  const { windowId } = useContext(PaneWindowContext)
  const openCount = useServiceSelector(documents, snapshot => snapshot.documents.length)
  if (!restored) return null
  const newQuery = { label: 'New query', run: () => void commands.execute('file.new', undefined, 'toolbar') }
  if (!windowId && openCount > 0) {
    const state = <EmptyState className="workspace-empty" icon="window" title="All open queries are in separate windows"
      actions={[{ label: 'Move all back into main window', primary: true, run: () => editorGroups.moveAllToMainWindow() }, newQuery]} />
    return <div className="editor-empty">{!group && <div className="editor-group-actions"><PaneMenuButton pane="editor" /></div>}{state}</div>
  }
  // With no group there is no header: the editor panel's ⋯ menu stays at the top right; an empty group has its own.
  const state = <EmptyState className="workspace-empty" icon="file-code" title="No open queries" actions={[{ ...newQuery, primary: true }, { label: 'Open SQL file', run: () => void commands.execute('file.open', undefined, 'toolbar') }]} />
  return <div className="editor-empty">{!windowId && !group && <div className="editor-group-actions"><PaneMenuButton pane="editor" /></div>}{state}</div>
}

const components = { document: DocumentPanel }
const tabComponents = { document: DocumentTab }

/** Shared Dockview editor surface rendered inside Main Window (`windowId === undefined`) and every OS query window. */
export function EditorAreaPane({ controller, windowId, localStatus }: {
  readonly controller: EditorAreaController
  readonly windowId?: string
  readonly localStatus?: EditorStatusService
}) {
  const workbench = useWorkbench()
  const themeType = useServiceSnapshot(workbench.theme).active.type
  const root = useRef<HTMLDivElement>(null)
  const apiRef = useRef<DockviewApi | null>(null)
  const [restored, setRestored] = useState(false)
  const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null)
  const [paneVersion, setPaneVersion] = useState(0)
  const paneContext = useMemo(() => ({ windowId, status: localStatus }), [windowId, localStatus])
  const paneArea = useMemo<Area>(() => ({
    mount: (group, slot, id) => controller.mount(windowId, group, slot, id),
    unmount: (group, slot) => controller.unmount(windowId, group, slot),
    syncStatus: () => controller.syncStatus()
  }), [controller, windowId, paneVersion])
  // Handles React StrictMode remounts where dockview-react's useKeptInstance keeps apiRef alive without re-firing onReady.
  useEffect(() => {
    if (apiRef.current && root.current && !controller.hasPane(windowId)) {
      controller.registerPane(windowId, apiRef.current, root.current, localStatus)
      setPaneVersion(version => version + 1)
    }
    return () => controller.unregisterPane(windowId)
  }, [controller, windowId, localStatus])
  const onReady = useCallback((event: DockviewReadyEvent) => {
    apiRef.current = event.api
    controller.registerPane(windowId, event.api, root.current!, localStatus)
    setRestored(true)
    setRootElement(root.current)
    setPaneVersion(version => version + 1)
  }, [controller, windowId, localStatus])
  const activatePane = useCallback((event: React.FocusEvent) => {
    // Tab focus (right-click context menu, .tab-close, .tab-pin) is governed by Dockview primary press and chooseFocusedTabs.
    if (isElement(event.target) && event.target.closest('.dv-tab, .tab-close, .tab-pin, .tab-rename')) return
    controller.activateWindow(windowId, event.target)
  }, [controller, windowId])
  const activateOnPrimaryPress = useCallback((event: React.PointerEvent) => {
    if (event.button !== 0) return
    if (isElement(event.target) && event.target.closest('.tab-close, .tab-pin, .tab-rename')) return
    controller.activateWindow(windowId, event.target)
  }, [controller, windowId])
  return <div className="editor-groups-root" ref={root} onPointerDown={activateOnPrimaryPress} onFocus={activatePane}>
    <PaneWindowContext.Provider value={paneContext}><AreaContext.Provider value={paneArea}><RestoredContext.Provider value={restored}>
      <DockviewReact className="editor-groups-dock" theme={areaThemes[themeType]} components={components} tabComponents={tabComponents} defaultTabComponent={DocumentTab}
        disableTabsOverflowList disableFloatingGroups scrollbars="native"
        rightHeaderActionsComponent={GroupActions} watermarkComponent={EmptyEditor} defaultRenderer="onlyWhenVisible" dndStrategy="pointer" onReady={onReady} />
    </RestoredContext.Provider></AreaContext.Provider></PaneWindowContext.Provider>
    <ServerDropLayer root={rootElement} windowId={windowId} />
  </div>
}

/** The editor area. It stays mounted for the app's lifetime, owns Main + OS query windows, and portals each popout. */
export default function EditorArea() {
  const workbench = useWorkbench()
  const [controller] = useState(() => new EditorAreaController(workbench))
  const [popouts, setPopouts] = useState<readonly QueryPopoutRecord[]>([])
  // Layout effect runs before child EditorAreaPane useEffect on StrictMode remount so attachLifecycle precedes registerPane.
  useLayoutEffect(() => {
    controller.attachLifecycle()
    const unsubscribe = controller.subscribePopouts(setPopouts)
    const unload = () => controller.setUnloading()
    window.addEventListener('pagehide', unload)
    return () => {
      window.removeEventListener('pagehide', unload)
      unsubscribe()
      controller.dispose()
    }
  }, [controller])
  const anyPopout = popouts.length > 0
  useEffect(() => {
    if (!anyPopout) return
    const poll = setInterval(() => controller.pollPopouts(), 1000)
    return () => clearInterval(poll)
  }, [anyPopout, controller])
  return <>
    <EditorAreaPane controller={controller} />
    {popouts.map(record => createPortal(<QueryPopoutWindow record={record} controller={controller} />, record.root, record.id))}
  </>
}

/** Dockview names each group's region after its shown panel; an editor group showing a custom document would then be a
 * second region named as that document's own frame (New Database), so editor groups are named "Editor group: …". */
const groupPrefix = 'Editor group: '
function nameGroupRegions(root: HTMLElement): { refresh(): void; dispose(): void } {
  // Only Dockview's groups: a document's own regions ("… sections", a chart's table) keep their names as their titles change.
  const name = (element: Element) => {
    const label = element.getAttribute('aria-label')
    if (element.classList.contains('dv-groupview') && element.getAttribute('role') === 'region' && label && !label.startsWith(groupPrefix)) element.setAttribute('aria-label', groupPrefix + label)
  }
  const refresh = () => root.querySelectorAll('.dv-groupview[role="region"]').forEach(name)
  refresh()
  // Dockview labels a group as its shown tab changes. A group that arrives already labelled (groups a
  // restore rebuilds) is named by `refresh`, which the controller runs on every layout change: watching added nodes
  // would also watch every line Monaco draws.
  const Observer = windowOf(root).MutationObserver ?? MutationObserver
  const observer = new Observer(records => { for (const record of records) if (isElement(record.target)) name(record.target) })
  observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['aria-label', 'role'] })
  return { refresh, dispose: () => observer.disconnect() }
}

/** Menus, the palette and dialogs come and go over the editor area: focus there says nothing about where the user is. */
const transientFocus = '.menu-layer, [role="dialog"], [role="alertdialog"]'
/** Reports whether each element that takes focus in `root`'s document (transient layers aside) is inside the editor area. */
function followFocus(root: HTMLElement, report: (inside: boolean) => void): { dispose(): void } {
  const doc = root.ownerDocument
  const focused = (event: FocusEvent) => { const target = event.target; if (isElement(target) && !target.closest(transientFocus)) report(root.contains(target) || !!target.closest('.editor-overflow-widgets')) }
  doc.addEventListener('focusin', focused, true)
  return { dispose: () => doc.removeEventListener('focusin', focused, true) }
}

/**
 * A tab that focus reaches from another tab of its strip shows its document, as the single strip's arrow keys did:
 * Dockview's roving focus (arrows, Home, End) then chooses tabs, and Close, Rename and Delete act on the focused tab,
 * which is the active one. Focus that comes from elsewhere (a closing menu restoring it) chooses nothing, and a press
 * chooses a tab only when Dockview says (the primary button): a right-click leaves the shown document as it is.
 */
function chooseFocusedTabs(root: HTMLElement, choose: (id: string) => void): { dispose(): void } {
  let pressed = false
  const press = () => { pressed = true }
  const release = () => { pressed = false }
  const focused = (event: FocusEvent) => {
    const target = event.target
    const from = isElement(event.relatedTarget) ? event.relatedTarget.closest('.dv-tab') : null
    const roving = !pressed && isElement(target) && target.classList.contains('dv-tab') && !!from && from !== target && from.parentElement === target.parentElement
    const id = roving ? target.querySelector('[data-tab-id]')?.getAttribute('data-tab-id') : undefined
    if (id) choose(id)
  }
  root.addEventListener('pointerdown', press, true)
  root.ownerDocument.addEventListener('pointerup', release, true)
  root.ownerDocument.addEventListener('pointercancel', release, true)
  root.ownerDocument.defaultView?.addEventListener('blur', release)
  root.addEventListener('focusin', focused)
  return { dispose: () => {
    root.removeEventListener('pointerdown', press, true)
    root.ownerDocument.removeEventListener('pointerup', release, true)
    root.ownerDocument.removeEventListener('pointercancel', release, true)
    root.ownerDocument.defaultView?.removeEventListener('blur', release)
    root.removeEventListener('focusin', focused)
  } }
}

/**
 * Coordinates the Main Window editor area and every open OS query popout window with `DocumentService` and
 * `EditorGroupService`: document-to-window ownership, deterministic new-document routing, asynchronous popout
 * mount handshakes, cross-window transfers with safe Monaco detachment, and per-window status tracking.
 */
export class EditorAreaController implements EditorGroupHost {
  private readonly panes = new Map<string, PaneRuntime>()
  /** Document ID -> owning OS query popout window ID (absent means Main Window). */
  private readonly owners = new Map<string, string>()
  private popouts: QueryPopoutRecord[] = []
  private readonly popoutListeners = new Set<(records: readonly QueryPopoutRecord[]) => void>()
  private readonly workbenchDisposables: { dispose(): void }[] = []
  private reconciling = false
  private restoringLayout = false
  private closing = false
  private frozenPopouts: FrozenPopoutSnapshot[] = []
  private unloading = false
  private disposed = false
  private globalStatus?: { editor: QueryEditorInstance['instance']; binding: { dispose(): void } }

  constructor(private readonly workbench: Workbench) {}

  /** Subscribes to workbench documents (re-entrant for React StrictMode remounts). */
  attachLifecycle(): void {
    this.disposed = false
    this.unloading = false
    if (this.workbenchDisposables.length) return
    this.workbenchDisposables.push(
      { dispose: this.workbench.documents.subscribe(() => this.reconcile()) },
      this.workbench.documents.useTextFocus(id => this.focusText(id))
    )
  }

  subscribePopouts(listener: (records: readonly QueryPopoutRecord[]) => void): () => void {
    this.popoutListeners.add(listener)
    listener([...this.popouts])
    return () => { this.popoutListeners.delete(listener) }
  }
  private emitPopouts(): void {
    const snapshot = [...this.popouts]
    for (const listener of this.popoutListeners) listener(snapshot)
  }
  setUnloading(): void { this.unloading = true }

  /** The owning window ID (`undefined` for Main Window). */
  private ownerOf(docId: string): string | undefined { return this.owners.get(docId) }
  private paneFor(windowId: string | undefined): PaneRuntime | undefined { return this.panes.get(paneKey(windowId)) }
  hasPane(windowId: string | undefined): boolean { return this.panes.has(paneKey(windowId)) }
  private popoutById(windowId: string | undefined): QueryPopoutRecord | undefined { return windowId ? this.popouts.find(record => record.id === windowId) : undefined }
  private paneForWindowName(name: string): PaneRuntime | undefined {
    if (name === 'main') return this.paneFor(undefined)
    const record = this.popouts.find(item => item.name === name)
    return record ? this.paneFor(record.id) : undefined
  }
  private allTextDocuments(ids: readonly string[]): boolean {
    return ids.length > 0 && ids.every(id => isTextDocument(this.workbench.documents.get(id)))
  }
  private ownedIdsOf(windowId: string): string[] {
    const pane = this.paneFor(windowId)
    let ordered: string[] = []
    if (pane) {
      try { ordered = groupsOf(pane.api.toJSON(), windowId).flatMap(group => group.documents) }
      catch { ordered = [] }
    } else {
      ordered = [...this.popoutById(windowId)?.pendingInit?.documents ?? []]
    }
    for (const [docId, owner] of this.owners) {
      if (owner === windowId && !ordered.includes(docId)) ordered.push(docId)
    }
    return ordered
  }
  clearExternalDragGuides(): void {
    for (const pane of this.panes.values()) pane.guides.dragLeave()
  }
  private totalGroupCount(): number {
    let total = 0
    for (const pane of this.panes.values()) total += pane.api.groups.length
    for (const record of this.popouts) {
      if (!this.panes.has(record.id)) {
        total += record.pendingInit?.layout ? Math.max(1, groupsOf(record.pendingInit.layout, record.id).length) : 1
      }
    }
    return total
  }

  /** Activates `windowId`'s clicked/focused group (or its active panel) in `DocumentService`. */
  activateWindow(windowId: string | undefined, target?: EventTarget | null): void {
    if (this.disposed || this.reconciling) return
    const pane = this.paneFor(windowId)
    if (pane && isElement(target)) {
      const group = pane.api.groups.find(item => item.element.contains(target))
      if (group && group !== pane.api.activeGroup && group.activePanel) group.api.setActive()
    }
    const activePanelId = pane?.api.activePanel?.id ?? this.popoutById(windowId)?.pendingInit?.active
    if (!activePanelId) return
    const changed = this.workbench.documents.getSnapshot().activeId !== activePanelId
    if (changed) {
      this.publish(activePanelId)
      this.workbench.documents.activate(activePanelId)
    }
    this.followStatus()
    if (changed) this.publish()
  }

  registerPane(windowId: string | undefined, api: DockviewApi, root: HTMLElement, localStatus?: EditorStatusService): void {
    if (this.disposed || (windowId && !this.popoutById(windowId))) return
    const key = paneKey(windowId)
    this.unregisterPane(windowId)
    const parking = root.ownerDocument.createElement('div')
    const { documents, editorGroups } = this.workbench
    const newQuery = (event: MouseEvent) => {
      const target = event.target
      if (!isElement(target) || !target.closest('.dv-tabs-and-actions-container') || target.closest('.dv-tab, button, a, input, [role="menu"], [role="listbox"]') || !this.workbench.gestures.matches('documentTabs.newQuery', event)) return
      const group = api.groups.find(group => group.element.contains(target))
      if (!group) return
      group.api.setActive()
      void this.workbench.commands.execute('file.new', { editorGroup: windowGroupId(windowId, group.id) }, 'toolbar')
    }
    root.addEventListener('dblclick', newQuery)
    const view = root.ownerDocument.defaultView
    // Popout windows hold only query editors, so Alt+Tabbing or clicking their OS title bar activates their active query.
    // Main Window also hosts Results, Object Explorer and Menubar, so clicking Main must NOT switch activeId away from a popout.
    const onWindowFocus = () => {
      if (this.disposed || this.reconciling) return
      if (windowId) {
        const record = this.popoutById(windowId)
        if (record?.suppressInitialFocus) return
        this.activateWindow(windowId)
      }
    }
    if (windowId) view?.addEventListener('focus', onWindowFocus)
    const windowName = windowId ? this.popoutById(windowId)?.name ?? '' : 'main'
    const crossWindow: CrossWindowDragHost = {
      windowName,
      platform: window.varia?.platform ?? '',
      fetchWindowRects: () => typeof window.varia?.windowRects === 'function'
        ? window.varia.windowRects().then(result => result.ok ? result.value : undefined)
        : Promise.resolve(undefined),
      dragOverWindow: (targetWindowName, ids, clientX, clientY) => {
        const destPane = this.paneForWindowName(targetWindowName)
        if (!destPane) return false
        if (destPane.windowId && !this.allTextDocuments(ids)) return false
        return destPane.guides.dragOver(ids, clientX, clientY)
      },
      dragLeaveWindow: targetWindowName => {
        if (targetWindowName) this.paneForWindowName(targetWindowName)?.guides.dragLeave()
        else this.clearExternalDragGuides()
      },
      dropOnWindow: (targetWindowName, ids, activeId, clientX, clientY) => {
        const destPane = this.paneForWindowName(targetWindowName)
        if (!destPane) return
        const result = destPane.guides.externalDrop(ids, clientX, clientY)
        if (!result.inRoot) return
        if (destPane.windowId && !this.allTextDocuments(ids)) return
        if (result.hit) {
          this.moveIdsToPane(ids, activeId, destPane, {
            group: result.hit.group,
            position: result.hit.position,
            edge: !result.hit.group && destPane.api.groups.length > 0
          })
          return
        }
        this.moveIdsToPane(ids, activeId, destPane, {
          group: result.hoveredGroup ?? destPane.api.activeGroup,
          position: 'center',
          edge: false
        })
      },
      tearOff: (ids, activeId, at) => { this.popOutIds(ids, activeId, at) }
    }
    const guides = new DockingGuides(
      api,
      root,
      error => this.workbench.commands.reportError(error instanceof Error ? error.message : 'The editor could not move.'),
      () => false,
      () => {},
      crossWindow
    )
    api.updateOptions({ dropPositionResolver: guides })
    const regions = nameGroupRegions(root)
    const pane: PaneRuntime = { key, windowId, api, root, parking, guides, editors: new Map(), disposables: [], regions, localStatus, focusInArea: true, sortingPins: false }
    // HTML5 drag-and-drop fallback for query popout header handles (works across OS windows even on Linux Wayland).
    const carriedWindow = (event: DragEvent) => {
      const draggedWinId = documentDrag.carried(event.dataTransfer)
      return draggedWinId && draggedWinId !== windowId && this.popoutById(draggedWinId) ? draggedWinId : undefined
    }
    const onDocDragOver = (event: DragEvent) => {
      const draggedWinId = carriedWindow(event)
      if (!draggedWinId) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      for (const other of this.panes.values()) if (other !== pane) other.guides.dragLeave()
      guides.dragOver(this.ownedIdsOf(draggedWinId), event.clientX, event.clientY)
    }
    const onDocDragLeave = (event: DragEvent) => {
      if (!carriedWindow(event)) return
      const box = root.getBoundingClientRect()
      if (event.clientX <= box.left || event.clientY <= box.top || event.clientX >= box.right || event.clientY >= box.bottom) guides.dragLeave()
    }
    const onDocDrop = (event: DragEvent) => {
      const draggedWinId = carriedWindow(event)
      if (!draggedWinId) return
      event.preventDefault()
      event.stopPropagation()
      documentDrag.end()
      const result = guides.externalDrop(this.ownedIdsOf(draggedWinId), event.clientX, event.clientY)
      this.clearExternalDragGuides()
      if (!result.inRoot) return
      const drop = result.hit
        ? { group: result.hit.group, position: result.hit.position, edge: !result.hit.group && pane.api.groups.length > 0 }
        : { group: result.hoveredGroup ?? pane.api.activeGroup, position: 'center' as const, edge: false }
      this.moveWindowToPane(draggedWinId, pane, drop)
    }
    root.addEventListener('dragover', onDocDragOver, true)
    root.addEventListener('dragleave', onDocDragLeave, true)
    root.addEventListener('drop', onDocDrop, true)
    pane.disposables.push(
      guides,
      regions,
      { dispose: () => root.removeEventListener('dblclick', newQuery) },
      { dispose: () => { if (windowId) view?.removeEventListener('focus', onWindowFocus) } },
      { dispose: () => { root.removeEventListener('dragover', onDocDragOver, true); root.removeEventListener('dragleave', onDocDragLeave, true); root.removeEventListener('drop', onDocDrop, true) } },
      api.onDidActivePanelChange(event => {
        if (!this.reconciling && event.panel && documents.getSnapshot().activeId !== event.panel.id) {
          this.publish(event.panel.id)
          documents.activate(event.panel.id)
        }
        this.followStatus()
        if (!this.reconciling) this.publish()
      }),
      api.onDidLayoutChange(() => { if (this.reconciling) return; this.keepPinsFirst(pane); this.publish() }),
      api.onDidRemoveGroup(group => {
        this.dropEditor(pane, group.id)
        if (!this.restoringLayout) editorGroups.forgetTabRows(windowGroupId(windowId, group.id))
      }),
      // A group past the per-window or total cap (a drop that would split once more) goes back: its documents join the active group.
      api.onDidAddGroup(group => {
        if (api.groups.length > editorGroupLimits.groups || this.totalGroupCount() > editorGroupLimits.maxTotalGroups) {
          queueMicrotask(() => this.mergeInto(pane, group))
        }
      }),
      followFocus(root, inside => {
        pane.focusInArea = inside
        if (inside) for (const other of this.panes.values()) if (other !== pane) other.focusInArea = false
        if (!inside) documents.dropPendingFocus()
      }),
      chooseFocusedTabs(root, id => { if (documents.getSnapshot().activeId !== id) api.getPanel(id)?.api.setActive() }),
      bindServerDrop(root, this.workbench.serverDrop, {
        insertHeld: event => this.workbench.gestures.matches('explorer.dropServerName', event),
        addHeld: event => this.workbench.gestures.matches('explorer.dropServersAdd', event),
        activateGroupOf: element => api.groups.find(group => group.element.contains(element))?.api.setActive(),
        openInGroupOf: (element, run) => {
          const group = api.groups.find(item => item.element.contains(element))
          if (!group) { run(); return }
          group.api.setActive()
          editorGroups.withTargetGroup(windowGroupId(windowId, group.id), run)
          focusWindowOf(root)
        },
        reportError: error => this.workbench.commands.reportError(error instanceof Error ? error.message : 'The query could not move to that server.')
      }, key)
    )
    this.panes.set(key, pane)
    // Attach to EditorGroupService only once Main Window's Dockview is mounted so queued hot-exit restores apply cleanly.
    if (!windowId) pane.disposables.push(editorGroups.attach(this))
    const record = this.popoutById(windowId)
    if (record?.pendingInit) {
      const init = record.pendingInit
      record.pendingInit = undefined
      const docs = documents.getSnapshot().documents
      const byId = new Map(docs.map(doc => [doc.id, doc]))
      this.reconciling = true
      this.restoringLayout = !!init.layout
      try {
        if (init.layout) {
          try {
            api.fromJSON(init.layout, { reuseExistingPanels: true })
            for (const panel of api.panels) this.guard(panel)
          } catch {
            // Fall back to flat group placement if the restored split JSON is rejected.
            for (const docId of init.documents) {
              const doc = byId.get(docId)
              if (!doc || this.ownerOf(docId) !== windowId || api.getPanel(docId)) continue
              this.addToPane(pane, docId, doc.name, docId !== init.active)
            }
          }
        }
        this.restoringLayout = false
        for (const docId of init.documents) {
          const doc = byId.get(docId)
          if (!doc || this.ownerOf(docId) !== windowId || api.getPanel(docId)) continue
          this.addToPane(pane, docId, doc.name, docId !== init.active)
        }
        for (const panel of [...api.panels]) {
          if (!byId.has(panel.id) || this.ownerOf(panel.id) !== windowId) api.removePanel(panel)
        }
        if (init.active && api.getPanel(init.active)) api.getPanel(init.active)?.api.setActive()
      } finally { this.restoringLayout = false; this.reconciling = false }
      for (const group of [...pane.editors.keys()]) if (!api.groups.some(item => item.id === group)) this.dropEditor(pane, group)
      this.keepPinsFirst(pane)
    }
    this.reconcile()
    this.publish()
    this.followStatus()
    if (windowId) {
      const activeId = documents.getSnapshot().activeId
      if (activeId && this.ownerOf(activeId) === windowId) {
        focusWindowOf(root)
        this.focusLater(root.ownerDocument)
      }
    }
  }

  unregisterPane(windowId: string | undefined): void {
    const key = paneKey(windowId)
    const pane = this.panes.get(key)
    if (!pane) return
    this.panes.delete(key)
    pane.disposables.forEach(item => item.dispose())
    pane.disposables.length = 0
    pane.localStatusBinding?.binding.dispose()
    pane.localStatusBinding = undefined
    for (const editor of pane.editors.values()) editor.dispose()
    pane.editors.clear()
  }

  /** Chooses the owning window and optional local group for a newly created document (`reconcile()`). */
  private routeNewDocument(doc: QueryTab): { readonly windowId?: string; readonly localGroupId?: string } {
    if (isCustomKind(documentKind(doc))) return {}
    const target = this.workbench.editorGroups.pendingTargetGroup()
    if (target) {
      const parsed = parseWindowGroupId(target)
      if (!parsed.windowId || this.popoutById(parsed.windowId)) return parsed
    }
    const activeWin = windows.active()
    const popout = activeWin ? this.popouts.find(record => record.window === activeWin && !record.window.closed) : undefined
    return popout ? { windowId: popout.id } : {}
  }

  /** Brings every open pane's panels in line with `DocumentService`: new/closed documents, titles, and active tab. */
  private reconcile(defaultToMain = false): void {
    if (this.disposed || this.reconciling) return
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const { documents: list, activeId } = this.workbench.documents.getSnapshot()
    const open = new Set(list.map(document => document.id))
    const focused = this.focusedDocument()
    const tabFocusLeaves = !!focused && !open.has(focused)
    let customOpenedFromPopout = false

    // Forget ownership for closed documents and assign ownership for brand-new documents.
    const isClosedDuringClose = (winId: string) => this.closing && this.frozenPopouts.some(item => item.id === winId && item.closedDuringClose)
    for (const [docId, winId] of [...this.owners]) {
      if (!open.has(docId) || (!this.popoutById(winId) && !isClosedDuringClose(winId))) this.owners.delete(docId)
    }
    const pendingGroupByDoc = new Map<string, string>()
    for (const doc of list) {
      const existingOwner = this.owners.get(doc.id)
      if (existingOwner) continue
      const inMain = !!mainPane.api.getPanel(doc.id)
      if (inMain) continue
      const route = defaultToMain ? {} : this.routeNewDocument(doc)
      if (route.windowId) {
        this.owners.set(doc.id, route.windowId)
        const rec = this.popoutById(route.windowId)
        if (rec?.pendingInit && !rec.pendingInit.documents.includes(doc.id)) {
          rec.pendingInit = { ...rec.pendingInit, documents: [...rec.pendingInit.documents, doc.id], active: doc.id === activeId ? doc.id : rec.pendingInit.active }
        }
      } else if (isCustomKind(documentKind(doc)) && windows.active() !== window) {
        customOpenedFromPopout = true
      }
      if (route.localGroupId) pendingGroupByDoc.set(doc.id, route.localGroupId)
    }

    // Reconcile panels in each mounted pane (main + mounted popouts).
    this.reconciling = true
    try {
      for (const pane of this.panes.values()) {
        for (const panel of [...pane.api.panels]) {
          const expectedOwner = this.ownerOf(panel.id)
          if (!open.has(panel.id) || expectedOwner !== pane.windowId) pane.api.removePanel(panel)
        }
        for (const doc of list) {
          if (this.ownerOf(doc.id) !== pane.windowId) continue
          const panel = pane.api.getPanel(doc.id)
          if (!panel) {
            this.addToPane(pane, doc.id, doc.name, doc.id !== activeId, pendingGroupByDoc.get(doc.id))
          } else if (panel.title !== doc.name) {
            panel.api.setTitle(doc.name)
          }
        }
      }
    } finally { this.reconciling = false }

    // Prune closed docs from unmounted pendingInit and close any OS query popout whose last tab was closed.
    const emptyPopouts: string[] = []
    for (const record of [...this.popouts]) {
      if (record.pendingInit) {
        const remaining = record.pendingInit.documents.filter(id => open.has(id) && this.ownerOf(id) === record.id)
        record.pendingInit = remaining.length
          ? { ...record.pendingInit, documents: remaining, active: record.pendingInit.active && remaining.includes(record.pendingInit.active) ? record.pendingInit.active : remaining[0] }
          : undefined
      }
      const hasOwned = list.some(doc => this.ownerOf(doc.id) === record.id)
      if (!hasOwned) emptyPopouts.push(record.id)
    }
    for (const winId of emptyPopouts) this.closePopoutRecord(winId)

    for (const pane of this.panes.values()) this.keepPinsFirst(pane)

    // Activate `activeId` inside its owning pane so switching tabs from a menu/palette/command selects it there.
    if (activeId) {
      const ownerPane = this.paneFor(this.ownerOf(activeId))
      if (ownerPane && ownerPane.api.activePanel?.id !== activeId) {
        this.reconciling = true
        try { ownerPane.api.getPanel(activeId)?.api.setActive() } finally { this.reconciling = false }
      }
      if (tabFocusLeaves && ownerPane) {
        focusWindowOf(ownerPane.root)
        ownerPane.root.querySelector(`[data-tab-id="${CSS.escape(activeId)}"]`)?.closest<HTMLElement>('.dv-tab')?.focus()
      } else if (emptyPopouts.length > 0 && ownerPane) {
        focusWindowOf(ownerPane.root)
        this.focusLater(ownerPane.root.ownerDocument)
      }
    }
    if (customOpenedFromPopout) focusWindowOf(mainPane.root)
    this.followStatus()
    this.publish()
  }

  private addToPane(pane: PaneRuntime, id: string, title: string, inactive: boolean, preferredGroupId?: string): IDockviewPanel {
    const group = (preferredGroupId ? pane.api.groups.find(item => item.id === preferredGroupId) : undefined) ?? pane.api.activeGroup
    const panel = pane.api.addPanel({ ...addOptions(id, title), ...group ? { position: { referenceGroup: group } } : {}, inactive })
    this.guard(panel)
    return panel
  }

  /**
   * Pinned tabs come first in each group, in their own order, as VS Code's do: a pin or unpin, a pinned tab opened or moved
   * into a group, and a drag past the pins all end with the pins first. Each group keeps the tab it shows, and the active
   * group stays the active one.
   */
  private keepPinsFirst(pane: PaneRuntime): void {
    if (this.disposed || pane.sortingPins) return
    const pinned = (panel: IDockviewPanel) => !!this.workbench.documents.get(panel.id)?.pinned
    const reconciling = this.reconciling
    pane.sortingPins = this.reconciling = true
    try {
      for (const group of pane.api.groups) {
        const order = [...group.panels.filter(pinned), ...group.panels.filter(panel => !pinned(panel))]
        if (order.every((panel, index) => group.panels[index] === panel)) continue
        const shown = group.activePanel
        order.forEach((panel, index) => { if (group.panels[index] !== panel) panel.api.moveTo({ group, position: 'center', index, skipSetActive: true }) })
        if (shown && group.activePanel !== shown) group.model.openPanel(shown, { skipSetGroupActive: true })
      }
    } finally { pane.sortingPins = false; this.reconciling = reconciling }
  }

  /**
   * Dockview's own close goes through File › Close, which asks about unsaved changes. Its tab keys never reach it: Delete
   * and Backspace on a focused tab are File › Close's catalogue keys, which KeybindingService takes first.
   */
  private guard(panel: IDockviewPanel): void {
    const id = panel.id
    Object.defineProperty(panel.api, 'close', { configurable: true, value: () => { void this.workbench.commands.execute('file.close', { tabId: id }, 'keybinding') } })
  }

  /** The groups across Main Window and every OS query window in deterministic order for `EditorGroupService` & `DocumentService`. */
  private publish(overrideActiveId?: string): void {
    if (this.disposed) return
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const groups: EditorGroupInfo[] = []
    const refreshPane = (pane: PaneRuntime) => {
      pane.regions.refresh()
      for (const strip of pane.root.querySelectorAll('.dv-tabs-container:not([aria-label])')) strip.setAttribute('aria-label', 'Query documents')
      return groupsOf(pane.api.toJSON(), pane.windowId)
    }
    groups.push(...refreshPane(mainPane))
    for (const record of this.popouts) {
      const pane = this.paneFor(record.id)
      if (pane) {
        groups.push(...refreshPane(pane))
      } else if (record.pendingInit?.documents.length) {
        const pendingDocs = record.pendingInit.documents
        const pendingSet = new Set(pendingDocs)
        const pendingGroups = (record.pendingInit.layout ? groupsOf(record.pendingInit.layout, record.id) : [])
          .map(group => {
            const docs = group.documents.filter(docId => pendingSet.has(docId))
            const active = group.active && docs.includes(group.active) ? group.active : docs[0]
            return { ...group, documents: docs, ...active ? { active } : {} }
          })
          .filter(group => group.documents.length > 0)
        if (pendingGroups.length) {
          const placed = new Set(pendingGroups.flatMap(group => group.documents))
          const extras = pendingDocs.filter(docId => !placed.has(docId))
          if (extras.length) {
            const last = pendingGroups[pendingGroups.length - 1]
            pendingGroups[pendingGroups.length - 1] = { ...last, documents: [...last.documents, ...extras] }
          }
          groups.push(...pendingGroups)
        } else {
          groups.push({
            id: windowGroupId(record.id, 'pending'),
            documents: [...pendingDocs],
            ...record.pendingInit.active ? { active: record.pendingInit.active } : {},
            windowId: record.id
          })
        }
      }
    }
    const activeDocId = overrideActiveId ?? this.workbench.documents.getSnapshot().activeId
    const activeGroup = (activeDocId ? groups.find(group => group.documents.includes(activeDocId))?.id : undefined)
      ?? (mainPane.api.activeGroup ? windowGroupId(undefined, mainPane.api.activeGroup.id) : groups[0]?.id ?? '')
    this.workbench.editorGroups.update({ groups, activeGroup })
    this.workbench.documents.reorder(groups.flatMap(group => group.documents))
  }

  /** The status bar's Ln and Col follow the active document's editor globally AND each popout's active editor locally. */
  private followStatus(): void {
    const globalEditor = this.workbench.documents.boundEditor
    if (this.globalStatus?.editor !== globalEditor) {
      this.globalStatus?.binding.dispose()
      this.globalStatus = globalEditor ? { editor: globalEditor, binding: this.workbench.editorStatus.bindEditor(globalEditor) } : undefined
    }
    for (const pane of this.panes.values()) {
      if (!pane.localStatus) continue
      const activeId = pane.api.activePanel?.id ?? ''
      const localEditor = activeId ? this.workbench.documents.editorOf(activeId) : undefined
      if (pane.localStatusBinding?.editor === localEditor) continue
      pane.localStatusBinding?.binding.dispose()
      pane.localStatusBinding = localEditor ? { editor: localEditor, binding: pane.localStatus.bindEditor(localEditor) } : undefined
    }
  }
  syncStatus(): void { this.followStatus() }

  mount(windowId: string | undefined, group: string, slot: HTMLElement, id: string): void {
    const pane = this.paneFor(windowId)
    if (this.disposed || !pane) return
    let editor = pane.editors.get(group)
    if (!editor) {
      const element = slot.ownerDocument.createElement('div')
      element.className = 'editor-host'
      slot.append(element)
      const created = createQueryEditor(this.workbench, element)
      // Clicking or tabbing into a group's editor makes its document the active one. Monaco reports widget focus only as
      // a change, and it reports a blur a task late: focus that left the editor (for a plan's canvas in another group)
      // and came back before then raised no new focus, leaving the plan active under the caret. Every focusin counts too.
      const activate = () => {
        const shows = pane.editors.get(group)?.shows
        if (!shows) return
        this.workbench.documents.setActivePane(shows, 'primary')
        if (!pane.api.getPanel(shows)?.api.isActive) pane.api.getPanel(shows)?.api.setActive()
        if (this.workbench.documents.getSnapshot().activeId !== shows) this.workbench.documents.activate(shows)
        this.followStatus()
      }
      const focus = created.instance.onDidFocusEditorWidget(activate)
      element.addEventListener('focusin', activate)
      editor = {
        element,
        editor: created,
        shows: '',
        dispose: () => {
          focus.dispose()
          element.removeEventListener('focusin', activate)
          this.workbench.documents.releaseEditor(created.instance)
          created.dispose()
          element.remove()
        }
      }
      pane.editors.set(group, editor)
    }
    // Another group's editor left in this slot (a restore rebuilds the groups around the same panels) goes.
    for (const [other, value] of pane.editors) if (other !== group && value.element.parentElement === slot) this.dropEditor(pane, other)
    // Moving the editor's element blurs it: it keeps the keyboard when it had it, or when nothing has it now and the editor
    // area had it last (a menu or the palette closed onto the old panel, which a new document hid), as the single editor
    // kept it across tab switches.
    const doc = pane.root.ownerDocument
    const active = doc.activeElement
    const keep = editor.editor.contains(active) || ((!active || active === doc.body) && pane.focusInArea && doc.hasFocus())
    const moved = editor.element.parentElement !== slot
    if (moved) slot.append(editor.element)
    editor.editor.setVisible(true)
    // Layout synchronously whenever the editor moves into a new slot (e.g., Cross-Engine Split <-> File toggle).
    if (moved) editor.editor.instance.layout?.()
    editor.shows = id
    this.workbench.documents.showIn(editor.editor.instance, id)
    if (keep && this.workbench.documents.getSnapshot().activeId === id && !editor.editor.contains(doc.activeElement)) this.workbench.documents.focusActive()
    this.followStatus()
  }

  unmount(windowId: string | undefined, group: string, slot: HTMLElement): void {
    const pane = this.paneFor(windowId)
    const editor = pane?.editors.get(group)
    if (pane && editor && editor.element.parentElement === slot) {
      editor.editor.setVisible(false)
      pane.parking.append(editor.element)
    }
  }

  private dropEditor(pane: PaneRuntime, group: string): void {
    const editor = pane.editors.get(group)
    if (!editor) return
    pane.editors.delete(group)
    if (this.globalStatus?.editor === editor.editor.instance) { this.globalStatus.binding.dispose(); this.globalStatus = undefined }
    if (pane.localStatusBinding?.editor === editor.editor.instance) { pane.localStatusBinding.binding.dispose(); pane.localStatusBinding = undefined }
    editor.dispose()
    this.followStatus()
  }

  private mergeInto(pane: PaneRuntime, group: DockviewGroupPanel): void {
    if (this.disposed || this.paneFor(pane.windowId) !== pane) return
    // Re-check caps in the microtask: an edge rearrangement at the exact cap transiently adds a group before deleting the emptied source.
    if (pane.api.groups.length <= editorGroupLimits.groups && this.totalGroupCount() <= editorGroupLimits.maxTotalGroups) return
    const target = pane.api.groups.find(item => item !== group && item.api.location.type === 'grid')
    if (!target || !pane.api.groups.includes(group)) return
    const exceededTotal = this.totalGroupCount() > editorGroupLimits.maxTotalGroups && pane.api.groups.length <= editorGroupLimits.groups
    for (const panel of [...group.panels]) panel.api.moveTo({ group: target, position: 'center' })
    this.workbench.commands.reportWarning(exceededTotal
      ? `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`
      : `The query editor shows at most ${editorGroupLimits.groups} editor groups per window.`)
  }

  private activePane(): PaneRuntime | undefined {
    const activeId = this.workbench.documents.getSnapshot().activeId
    return (activeId ? this.paneFor(this.ownerOf(activeId)) : undefined) ?? this.paneFor(undefined)
  }

  private focusText(id: string): boolean {
    const editor = this.workbench.documents.editorOf(id), element = editor?.getContainerDomNode()
    const graph = element?.closest('.document-view')?.querySelector<HTMLElement>('.plan-canvas')
    if (graph?.checkVisibility()) { focusWindowOf(graph); graph.focus(); return true }
    if (!editor || !element?.checkVisibility()) return false
    focusWindowOf(element)
    editor.focus()
    return true
  }

  private focusLater(doc: Document = document): void {
    const target = doc.activeElement
    focusWhenDrawn(nextFrame, () => {
      const active = doc.activeElement
      if (!active || active === doc.body || active === target) this.workbench.documents.focusActive()
    }, { preserveUserInput: true })
  }

  /** Current page zoom factor (e.g. 1.0 at 100%, 1.2 at +1 level), used to convert screen DIPs to CSS pixels for window.open. */
  private pageZoomFactor(): number {
    const raw = typeof window.varia?.zoomFactor === 'function' ? window.varia.zoomFactor() : 1
    return Number.isFinite(raw) && raw > 0 ? raw : 1
  }

  /** Computes default CSS-pixel size for a new OS query popout window based on the source pane and current zoom. */
  private popoutSize(sourcePane: PaneRuntime | undefined, scale: number): { readonly width: number; readonly height: number } {
    const sourceWin = sourcePane?.root.ownerDocument.defaultView ?? window
    const screen = sourceWin.screen as Screen & { availLeft?: number; availTop?: number }
    const minW = Math.max(editorPopoutLimits.minWidth, Math.ceil(editorPopoutLimits.minWidth / scale))
    const minH = Math.max(editorPopoutLimits.minHeight, Math.ceil(editorPopoutLimits.minHeight / scale))
    const maxCss = Math.max(minW, Math.floor(editorPopoutLimits.maxSize / scale))
    const availWidthCss = Math.max(minW, Math.floor((screen.availWidth || 1280) / scale))
    const availHeightCss = Math.max(minH, Math.floor((screen.availHeight || 720) / scale))
    const box = sourcePane?.root.getBoundingClientRect()
    const rawWidth = box && box.width > 0 ? Math.min(box.width, Math.max(minW, availWidthCss - Math.round(120 / scale))) : Math.round(760 / scale)
    const rawHeight = box && box.height > 0 ? Math.min(box.height, Math.max(minH, availHeightCss - Math.round(120 / scale))) : Math.round(560 / scale)
    return {
      width: Math.min(maxCss, clampSize(rawWidth, minW)),
      height: Math.min(maxCss, clampSize(rawHeight, minH))
    }
  }

  /** Computes on-display CSS-pixel bounds on the source window's screen (for menu/palette pop-outs and fallbacks). */
  private popoutBounds(sourcePane: PaneRuntime | undefined): { x: number; y: number; width: number; height: number } {
    const scale = this.pageZoomFactor()
    const sourceWin = sourcePane?.root.ownerDocument.defaultView ?? window
    const screen = sourceWin.screen as Screen & { availLeft?: number; availTop?: number }
    // Ceil minimum origins so Math.round(origin * scale) never lands below screen.availLeft / availTop under zoom.
    const availLeft = Math.ceil((screen.availLeft ?? 0) / scale)
    const availTop = Math.ceil((screen.availTop ?? 0) / scale)
    const availWidth = Math.max(editorPopoutLimits.minWidth / scale, (screen.availWidth || 1280) / scale)
    const availHeight = Math.max(editorPopoutLimits.minHeight / scale, (screen.availHeight || 720) / scale)
    const box = sourcePane?.root.getBoundingClientRect()
    const { width, height } = this.popoutSize(sourcePane, scale)
    const desiredX = sourceWin.screenX / scale + (box ? box.x : 40 / scale) + 28 / scale
    const desiredY = sourceWin.screenY / scale + (box ? box.y : 40 / scale) + 28 / scale
    const maxX = Math.max(availLeft, Math.floor(availLeft + Math.max(0, availWidth - Math.min(width, editorPopoutLimits.grabWidth / scale) - 24 / scale)))
    const maxY = Math.max(availTop, Math.floor(availTop + Math.max(0, availHeight - (editorPopoutLimits.grabHeight + 40) / scale)))
    const x = clampCoordinate(Math.max(availLeft, Math.min(desiredX, maxX)))
    const y = clampCoordinate(Math.max(availTop, Math.min(desiredY, maxY)))
    return { x, y, width, height }
  }

  /** Computes CSS-pixel bounds anchored under a drag release point (unclamped to Monitor 1 so multi-monitor tear-off works). */
  private popoutBoundsAt(sourcePane: PaneRuntime | undefined, at: { readonly x: number; readonly y: number }): { x: number; y: number; width: number; height: number } {
    const scale = this.pageZoomFactor()
    const { width, height } = this.popoutSize(sourcePane, scale)
    return { x: clampCoordinate(at.x - Math.round(80 / scale)), y: clampCoordinate(at.y - Math.round(16 / scale)), width, height }
  }

  private popOut(id: string, options: { readonly wholeGroup?: boolean; readonly at?: { readonly x: number; readonly y: number } }): void {
    const sourcePane = this.paneFor(this.ownerOf(id))
    const sourcePanel = sourcePane?.api.getPanel(id)
    const movingIds = options.wholeGroup && sourcePanel ? sourcePanel.group.panels.map(panel => panel.id) : [id]
    this.popOutIds(movingIds, id, options.at)
  }

  private popOutIds(ids: readonly string[], activeId?: string, at?: { readonly x: number; readonly y: number }): void {
    if (this.disposed || this.unloading || !ids.length || this.popouts.length >= editorPopoutLimits.maxWindows) return
    const movingIds = [...new Set(ids)]
    if (!this.allTextDocuments(movingIds)) return
    const sourceWindowId = this.ownerOf(movingIds[0])
    if (movingIds.some(docId => this.ownerOf(docId) !== sourceWindowId)) return
    const sourcePane = this.paneFor(sourceWindowId)
    if (sourceWindowId) {
      const ownedCount = this.workbench.documents.getSnapshot().documents.filter(item => this.ownerOf(item.id) === sourceWindowId).length
      if (ownedCount <= movingIds.length) return
    }
    const sourcePanel = sourcePane?.api.getPanel(movingIds[0])
    const addsGroup = !sourcePanel || sourcePanel.group.panels.length > movingIds.length
    if (addsGroup && this.totalGroupCount() >= editorGroupLimits.maxTotalGroups) {
      this.workbench.commands.reportWarning(`The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`)
      return
    }
    const activeMoving = activeId && movingIds.includes(activeId) ? activeId : movingIds[0]
    const doc = this.workbench.documents.get(activeMoving)
    if (!doc) return
    const scale = this.pageZoomFactor()
    let bounds = at ? this.popoutBoundsAt(sourcePane, at) : this.popoutBounds(sourcePane)
    const windowId = crypto.randomUUID()
    const name = 'varia-editor-' + windowId
    const openAt = (rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): Window | null => {
      try { return window.open('about:blank', name, `left=${rect.x},top=${rect.y},width=${rect.width},height=${rect.height}`) } catch { return null }
    }
    let child = openAt(bounds)
    if (!child && at) {
      // A release near a display's top, bottom, right, or corner edge can fail main's grab-strip check: nudge onto that display before falling back.
      const downDy = Math.ceil(24 / scale)
      const upDy = Math.ceil((editorPopoutLimits.grabHeight + 24) / scale)
      const leftDx = Math.ceil(editorPopoutLimits.grabWidth / scale)
      const candidates = [
        { ...bounds, y: clampCoordinate(bounds.y + downDy) },
        { ...bounds, y: clampCoordinate(bounds.y - upDy) },
        { ...bounds, x: clampCoordinate(bounds.x - leftDx) },
        { ...bounds, x: clampCoordinate(bounds.x - leftDx), y: clampCoordinate(bounds.y + downDy) },
        { ...bounds, x: clampCoordinate(bounds.x - leftDx), y: clampCoordinate(bounds.y - upDy) },
        this.popoutBounds(sourcePane)
      ]
      for (const candidate of candidates) {
        child = openAt(candidate)
        if (child) { bounds = candidate; break }
      }
    }
    let prepared: PopoutDocument | undefined, attached: { dispose(): void } | undefined
    const status = new EditorStatusService(callback => nextFrame(callback))
    const initialTitle = `${doc.dirty ? '* ' : ''}${doc.name} — Varia SQL Manager`
    try {
      if (!child) throw new Error('The window was refused.')
      prepared = preparePopoutDocument(child, document, initialTitle)
      prepared.root.dataset.pane = 'editor'
      prepared.root.dataset.queryPopout = windowId
      attached = this.workbench.attachWindow(child)
    } catch {
      status.dispose()
      attached?.dispose()
      prepared?.dispose()
      if (child && !child.closed) {
        try { child.close() } catch {}
        if (!child.closed) void window.varia?.closePopout?.(name).catch(() => {})
      }
      this.workbench.commands.reportWarning(`Could not open a new window for ${doc.name}. The query stays in its current window.`)
      return
    }
    const target = child, frame = prepared, listeners = attached
    const closed = () => this.popoutClosed(windowId)
    const dipBounds: EditorPopoutBounds = {
      x: clampCoordinate(Math.round(bounds.x * scale)),
      y: clampCoordinate(Math.round(bounds.y * scale)),
      width: clampSize(Math.round(bounds.width * scale), editorPopoutLimits.minWidth),
      height: clampSize(Math.round(bounds.height * scale), editorPopoutLimits.minHeight)
    }
    const record: QueryPopoutRecord = {
      id: windowId,
      name,
      window: target,
      root: frame.root,
      status,
      bounds: dipBounds,
      pendingInit: { documents: movingIds, active: activeMoving },
      title: frame.setTitle,
      dispose: () => {
        try { target.removeEventListener('pagehide', closed) } catch {}
        try { target.removeEventListener('resize', resized) } catch {}
        status.dispose()
        listeners.dispose()
        frame.dispose()
      }
    }
    const resized = () => { record.bounds = this.windowBounds(record) }
    target.addEventListener('pagehide', closed)
    target.addEventListener('resize', resized)
    // Detach every moving document BEFORE removing from the source Dockview so unmount cannot overwrite view states.
    for (const docId of movingIds) this.workbench.documents.detachDocument(docId)
    for (const docId of movingIds) this.owners.set(docId, windowId)
    for (const docId of movingIds) this.removeFromSourceWindow(sourceWindowId, docId)
    this.popouts.push(record)
    this.emitPopouts()
    this.publish(activeMoving)
    this.workbench.documents.activate(activeMoving)
    this.followStatus()
  }

  private placeIdsInPane(
    targetPane: PaneRuntime,
    ordered: readonly string[],
    activeId: string | undefined,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const valid = ordered.filter(docId => !!this.workbench.documents.get(docId) && !targetPane.api.getPanel(docId))
    if (!valid.length) {
      if (activeId && targetPane.api.getPanel(activeId)) targetPane.api.getPanel(activeId)?.api.setActive()
      return
    }
    let direction: 'above' | 'below' | 'left' | 'right' | 'within' =
      drop?.position === 'top' ? 'above'
        : drop?.position === 'bottom' ? 'below'
          : drop?.position === 'left' ? 'left'
            : drop?.position === 'right' ? 'right'
              : 'within'
    let landingGroup: DockviewGroupPanel | undefined
    const checkGroupCap = (): boolean => {
      if (targetPane.api.groups.length < editorGroupLimits.groups && this.totalGroupCount() < editorGroupLimits.maxTotalGroups) return true
      this.workbench.commands.reportWarning(targetPane.api.groups.length >= editorGroupLimits.groups
        ? `The query editor shows at most ${editorGroupLimits.groups} editor groups per window.`
        : `The workbench shows at most ${editorGroupLimits.maxTotalGroups} editor groups across all windows.`)
      return false
    }
    if (drop?.edge && direction !== 'within' && targetPane.api.groups.length > 0 && drop.position) {
      if (checkGroupCap()) {
        landingGroup = targetPane.api.addGroup({ direction: positionToDirection(drop.position) })
        direction = 'within'
      } else {
        landingGroup = targetPane.api.activeGroup
        direction = 'within'
      }
    } else if (drop?.group && targetPane.api.groups.includes(drop.group)) {
      if (direction !== 'within' && !checkGroupCap()) direction = 'within'
      landingGroup = drop.group
    } else {
      landingGroup = targetPane.api.activeGroup
      direction = 'within'
    }
    const firstId = valid[0]
    const firstDoc = this.workbench.documents.get(firstId)!
    const firstPosition = landingGroup
      ? { referenceGroup: landingGroup, direction, ...drop?.index !== undefined ? { index: drop.index } : {} }
      : undefined
    const firstPanel = targetPane.api.addPanel({ ...addOptions(firstId, firstDoc.name), ...firstPosition ? { position: firstPosition } : {}, inactive: firstId !== activeId })
    this.guard(firstPanel)
    const groupForRest = firstPanel.group
    for (const docId of valid.slice(1)) {
      const doc = this.workbench.documents.get(docId)!
      const panel = targetPane.api.addPanel({ ...addOptions(docId, doc.name), position: { referenceGroup: groupForRest, direction: 'within' }, inactive: docId !== activeId })
      this.guard(panel)
    }
    if (activeId && targetPane.api.getPanel(activeId)) targetPane.api.getPanel(activeId)?.api.setActive()
    else firstPanel.api.setActive()
  }

  private moveIdsToPane(
    ids: readonly string[],
    activeId: string | undefined,
    targetPane: PaneRuntime,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const validIds = [...new Set(ids)].filter(docId => !!this.workbench.documents.get(docId) && this.ownerOf(docId) !== targetPane.windowId)
    if (!validIds.length) return
    if (targetPane.windowId && !this.allTextDocuments(validIds)) return
    const prevOwners = new Map<string, string | undefined>(validIds.map(docId => [docId, this.ownerOf(docId)]))
    const sourceWindowIds = new Set<string | undefined>(prevOwners.values())
    const active = activeId && validIds.includes(activeId) ? activeId : validIds[0]
    for (const docId of validIds) this.workbench.documents.detachDocument(docId)
    for (const docId of validIds) {
      if (targetPane.windowId) this.owners.set(docId, targetPane.windowId)
      else this.owners.delete(docId)
    }
    for (const docId of validIds) this.removeFromSourceWindow(prevOwners.get(docId), docId)
    this.reconciling = true
    try { this.placeIdsInPane(targetPane, validIds, active, drop) }
    finally { this.reconciling = false }
    for (const sourceWindowId of sourceWindowIds) {
      if (sourceWindowId && sourceWindowId !== targetPane.windowId) this.closePopoutIfEmpty(sourceWindowId, validIds)
    }
    this.keepPinsFirst(targetPane)
    this.publish(active)
    this.workbench.documents.activate(active)
    this.followStatus()
    focusWindowOf(targetPane.root)
    this.focusLater(targetPane.root.ownerDocument)
  }

  private moveToMain(id: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    const sourceWindowId = this.ownerOf(id)
    const mainPane = this.paneFor(undefined)
    if (!sourceWindowId || !mainPane) return
    const targetGroup = drop?.group ? mainPane.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
    this.moveIdsToPane([id], id, mainPane, { group: targetGroup, position: drop?.position, index: drop?.index })
  }

  private moveToWindow(id: string, targetWindowId: string, drop?: { readonly group?: string; readonly position?: 'center' | 'left' | 'right' | 'top' | 'bottom'; readonly index?: number }): void {
    const doc = this.workbench.documents.get(id)
    const targetRecord = this.popoutById(targetWindowId)
    if (!doc || !isTextDocument(doc) || !targetRecord) return
    const sourceWindowId = this.ownerOf(id)
    if (sourceWindowId === targetWindowId) {
      const pane = this.paneFor(targetWindowId)
      const panel = pane?.api.getPanel(id)
      const localGroup = drop?.group ? pane?.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
      if (pane && panel && localGroup) {
        panel.api.moveTo({ group: localGroup, position: drop?.position ?? 'center', ...drop?.index !== undefined ? { index: drop.index } : {} })
        panel.api.setActive()
        this.publish()
        this.focusLater(pane.root.ownerDocument)
      }
      return
    }
    const targetPane = this.paneFor(targetWindowId)
    if (targetPane) {
      const localGroup = drop?.group ? targetPane.api.groups.find(g => g.id === parseWindowGroupId(drop.group!).localId) : undefined
      this.moveIdsToPane([id], id, targetPane, { group: localGroup, position: drop?.position, index: drop?.index })
      return
    }
    this.workbench.documents.detachDocument(id)
    this.owners.set(id, targetWindowId)
    this.removeFromSourceWindow(sourceWindowId, id)
    if (targetRecord.pendingInit) {
      targetRecord.pendingInit = { ...targetRecord.pendingInit, documents: [...targetRecord.pendingInit.documents.filter(item => item !== id), id], active: id }
    }
    if (sourceWindowId) this.closePopoutIfEmpty(sourceWindowId)
    this.publish(id)
    this.workbench.documents.activate(id)
    this.followStatus()
  }

  private removeFromSourceWindow(sourceWindowId: string | undefined, docId: string): void {
    const sourcePane = this.paneFor(sourceWindowId)
    if (sourcePane) {
      this.reconciling = true
      try {
        const panel = sourcePane.api.getPanel(docId)
        if (panel) sourcePane.api.removePanel(panel)
      } finally { this.reconciling = false }
    }
    const sourceRecord = this.popoutById(sourceWindowId)
    if (sourceRecord?.pendingInit) {
      const remaining = sourceRecord.pendingInit.documents.filter(item => item !== docId)
      sourceRecord.pendingInit = remaining.length
        ? { ...sourceRecord.pendingInit, documents: remaining, active: sourceRecord.pendingInit.active === docId ? remaining[0] : sourceRecord.pendingInit.active }
        : undefined
    }
  }

  private closePopoutIfEmpty(windowId: string, movedIds?: readonly string[]): void {
    const stillOwned = this.workbench.documents.getSnapshot().documents.some(doc => this.ownerOf(doc.id) === windowId)
    if (!stillOwned) this.closePopoutRecord(windowId, movedIds)
  }

  private closePopoutRecord(windowId: string, ownedIds?: readonly string[]): void {
    const record = this.popoutById(windowId)
    if (!record) return
    if (documentDrag.endIf(windowId)) this.clearExternalDragGuides()
    const goToLine = this.workbench.editorDialogs.getSnapshot().goToLine
    if (goToLine && (
      ownedIds?.includes(goToLine.tabId)
      || this.ownerOf(goToLine.tabId) === windowId
      || (!record.window.closed && !!record.window.document?.querySelector?.('.go-to-line-dialog'))
    )) {
      this.workbench.editorDialogs.closeGoToLine()
    }
    this.unregisterPane(windowId)
    this.popouts = this.popouts.filter(item => item !== record)
    record.dispose()
    if (!record.window.closed) {
      try { record.window.close() } catch {}
      if (!record.window.closed) void window.varia?.closePopout?.(record.name).catch(() => {})
    }
    this.emitPopouts()
  }

  /** Moves every document in OS query popout `windowId` into `targetPane` (Main Window or another popout) and closes `windowId`. */
  private moveWindowToPane(
    windowId: string,
    targetPane: PaneRuntime,
    drop?: { readonly group?: DockviewGroupPanel; readonly position?: Position; readonly edge?: boolean; readonly index?: number }
  ): void {
    const record = this.popoutById(windowId)
    if (!record || targetPane.windowId === windowId) return
    const pane = this.paneFor(windowId)
    const ordered = this.ownedIdsOf(windowId)
    let activeInWindow: string | undefined
    try { activeInWindow = pane?.api.activePanel?.id ?? record.pendingInit?.active ?? ordered[0] }
    catch { activeInWindow = record.pendingInit?.active ?? ordered[0] }
    for (const docId of ordered) {
      try { this.workbench.documents.detachDocument(docId) } catch { /* Closing window may already be torn down. */ }
    }
    for (const docId of [...this.owners.keys()]) {
      if (this.owners.get(docId) !== windowId) continue
      if (targetPane.windowId) this.owners.set(docId, targetPane.windowId)
      else this.owners.delete(docId)
    }
    // Keep reconciling active across closePopoutRecord + placeIdsInPane so close callbacks cannot re-enter reconcile() and bypass drop placement.
    this.reconciling = true
    try {
      this.closePopoutRecord(windowId, ordered)
      this.placeIdsInPane(targetPane, ordered, activeInWindow, drop)
    } finally { this.reconciling = false }
    this.keepPinsFirst(targetPane)
    const nextActive = (activeInWindow && this.workbench.documents.get(activeInWindow) ? activeInWindow : undefined) ?? targetPane.api.activePanel?.id
    this.publish(nextActive)
    if (nextActive) this.workbench.documents.activate(nextActive)
    this.followStatus()
    focusWindowOf(targetPane.root)
    this.focusLater(targetPane.root.ownerDocument)
  }

  /** Docks every document in OS query popout `windowId` back into Main Window and closes that popout. */
  moveWindowToMain(windowId: string): void {
    const mainPane = this.paneFor(undefined)
    if (mainPane) this.moveWindowToPane(windowId, mainPane)
  }

  moveAllToMain(): void {
    const ids = this.popouts.map(record => record.id)
    for (const id of ids) this.moveWindowToMain(id)
  }

  /** Where an OS query popout window currently sits in zoom-independent screen DIPs for `session.json`. */
  private windowBounds(record: QueryPopoutRecord): EditorPopoutBounds {
    const view = record.window
    // Minimized Windows BrowserWindows report (-32000, -32000) and 0×0 content size: keep the last visible bounds.
    if (view.closed || view.innerWidth <= 0 || view.innerHeight <= 0 || view.screenX <= -30_000 || view.screenY <= -30_000) return record.bounds
    const scale = this.pageZoomFactor()
    const rawX = Math.round(view.screenX)
    let rawY = Math.round(view.screenY)
    // Maximized framed Windows BrowserWindows sit ~8px above availTop due to invisible DWM borders: clamp onto availTop so onDisplay() accepts them on restore.
    const viewScreen = view.screen as Screen & { availTop?: number }
    const availTop = typeof viewScreen?.availTop === 'number' && Number.isFinite(viewScreen.availTop) ? Math.round(viewScreen.availTop) : 0
    if (rawY < availTop && rawY >= availTop - 16) rawY = availTop
    return {
      x: clampCoordinate(rawX),
      y: clampCoordinate(rawY),
      width: clampSize(view.innerWidth * scale, editorPopoutLimits.minWidth),
      height: clampSize(view.innerHeight * scale, editorPopoutLimits.minHeight)
    }
  }

  /** Captures an OS query popout window's live split tree (or pending restore layout), shelf rows, and bounds. */
  private snapshotPopout(record: QueryPopoutRecord): FrozenPopoutSnapshot {
    const bounds = this.windowBounds(record)
    record.bounds = bounds
    const pane = this.paneFor(record.id)
    let layout: SerializedDockview | undefined
    const tabRows = new Map<string, EditorTabRows>()
    if (pane) {
      try {
        layout = pane.api.toJSON()
        for (const group of pane.api.groups) {
          const rows = this.workbench.editorGroups.getTabRows(windowGroupId(record.id, group.id))
          if (rows) tabRows.set(group.id, rows)
        }
      } catch { layout = undefined }
    } else if (record.pendingInit?.layout) {
      layout = record.pendingInit.layout
      for (const group of groupsOf(layout, record.id)) {
        const localId = parseWindowGroupId(group.id).localId
        const rows = this.workbench.editorGroups.getTabRows(group.id)
        if (rows) tabRows.set(localId, rows)
      }
    }
    const documents = this.ownedIdsOf(record.id)
    let active: string | undefined
    try { active = pane?.api.activePanel?.id ?? record.pendingInit?.active ?? documents[0] }
    catch { active = record.pendingInit?.active ?? documents[0] }
    return { id: record.id, layout, tabRows, documents, active, bounds, closedDuringClose: false }
  }

  /** Freezes all open OS query popout windows before quit teardown so closing them preserves their layout in `session.json`. */
  prepareClose(): void {
    this.closing = true
    const alreadyClosed = this.frozenPopouts.filter(item => item.closedDuringClose)
    const live = this.popouts.map(record => this.snapshotPopout(record))
    this.frozenPopouts = [...alreadyClosed, ...live]
  }

  /** Restores any OS query popout documents whose window closed during an aborted quit back into Main Window. */
  closeCancelled(): void {
    if (!this.closing && !this.frozenPopouts.length) return
    this.closing = false
    const closedSnapshots = this.frozenPopouts.filter(item => item.closedDuringClose)
    this.frozenPopouts = []
    if (!closedSnapshots.length) return
    const mainPane = this.paneFor(undefined)
    for (const snapshot of closedSnapshots) {
      const stillOpen = snapshot.documents.filter(docId => !!this.workbench.documents.get(docId) && this.ownerOf(docId) === snapshot.id)
      for (const [docId, owner] of [...this.owners]) {
        if (owner === snapshot.id) this.owners.delete(docId)
      }
      if (mainPane && stillOpen.length) {
        const active = snapshot.active && stillOpen.includes(snapshot.active) ? snapshot.active : stillOpen[0]
        this.reconciling = true
        try { this.placeIdsInPane(mainPane, stillOpen, active) }
        finally { this.reconciling = false }
      }
    }
    if (mainPane) this.keepPinsFirst(mainPane)
    this.reconcile()
    this.publish()
    this.followStatus()
  }

  /** The user closed an OS query popout window via `×` / `Alt+F4`: dock all of its tabs back into Main Window (unless quitting). */
  private popoutClosed(windowId: string): void {
    if (this.unloading || this.disposed) return
    const record = this.popoutById(windowId)
    if (!record) return
    if (this.closing) {
      // Closed by the OS/quit after prepareClose(): preserve the frozen split tree/tabRows if teardown prevents a fresh read.
      const index = this.frozenPopouts.findIndex(item => item.id === windowId)
      const existing = index >= 0 ? this.frozenPopouts[index] : undefined
      const fresh = this.snapshotPopout(record)
      const snapshot: FrozenPopoutSnapshot = {
        id: windowId,
        layout: fresh.layout ?? existing?.layout,
        tabRows: fresh.layout ? fresh.tabRows : (existing?.tabRows ?? fresh.tabRows),
        documents: fresh.documents.length ? fresh.documents : (existing?.documents ?? []),
        active: fresh.active ?? existing?.active,
        bounds: fresh.bounds,
        closedDuringClose: true
      }
      if (index >= 0) this.frozenPopouts[index] = snapshot
      else this.frozenPopouts.push(snapshot)
      for (const docId of snapshot.documents) {
        try { this.workbench.documents.detachDocument(docId) } catch {}
      }
      this.closePopoutRecord(windowId, snapshot.documents)
      return
    }
    this.moveWindowToMain(windowId)
  }

  pollPopouts(): void {
    if (this.disposed || this.unloading) return
    for (const record of [...this.popouts]) {
      if (record.window.closed) { this.popoutClosed(record.id); continue }
      record.bounds = this.windowBounds(record)
    }
  }

  // EditorGroupHost: the moves commands ask for.
  move(id: string, to: EditorMove): void {
    if ('popOut' in to) { this.popOut(id, to); return }
    if ('moveToMain' in to) { this.moveToMain(id, to); return }
    if ('moveToWindow' in to) { this.moveToWindow(id, to.moveToWindow, to); return }
    if ('group' in to) {
      const target = parseWindowGroupId(to.group)
      const currentWindowId = this.ownerOf(id)
      if (target.windowId !== currentWindowId) {
        if (target.windowId) this.moveToWindow(id, target.windowId, { group: to.group, index: to.index })
        else this.moveToMain(id, { group: to.group, index: to.index })
        return
      }
      const pane = this.paneFor(currentWindowId)
      const panel = pane?.api.getPanel(id), group = pane?.api.groups.find(item => item.id === target.localId)
      if (!pane || !panel || !group) return
      panel.api.moveTo({ group, position: 'center', ...to.index !== undefined ? { index: to.index } : {} })
      pane.api.getPanel(id)?.api.setActive()
      this.publish()
      this.focusLater(pane.root.ownerDocument)
      return
    }
    const beside = parseWindowGroupId(to.beside)
    const pane = this.paneFor(beside.windowId)
    const panel = pane?.api.getPanel(id), group = pane?.api.groups.find(item => item.id === beside.localId)
    if (!pane || !panel || !group) return
    panel.api.moveTo({ group, position: to.split === 'down' ? 'bottom' : to.split === 'up' ? 'top' : to.split })
    // The moved document stays the one shown, in its new group, and keeps the keyboard, as VS Code's moves do.
    pane.api.getPanel(id)?.api.setActive()
    this.publish()
    this.focusLater(pane.root.ownerDocument)
  }

  focusGroup(groupId: string): void {
    const parsed = parseWindowGroupId(groupId)
    const pane = this.paneFor(parsed.windowId)
    const group = pane?.api.groups.find(item => item.id === parsed.localId)
    if (!pane || !group) return
    focusWindowOf(pane.root)
    group.api.setActive()
    const shown = group.activePanel
    if (shown) {
      shown.api.setActive()
      if (this.workbench.documents.getSnapshot().activeId !== shown.id) this.workbench.documents.activate(shown.id)
      this.focusLater(pane.root.ownerDocument)
    }
  }

  join(windowId?: string): void {
    const pane = windowId !== undefined ? this.paneFor(windowId) : this.activePane()
    if (!pane) return
    const groups = groupsOf(pane.api.toJSON(), pane.windowId)
    const first = pane.api.groups.find(item => item.id === parseWindowGroupId(groups[0]?.id ?? '').localId)
    if (!first || groups.length < 2) return
    const active = pane.api.activePanel?.id
    this.reconciling = true
    try {
      for (const info of groups.slice(1)) for (const id of info.documents) pane.api.getPanel(id)?.api.moveTo({ group: first, position: 'center' })
      if (active) pane.api.getPanel(active)?.api.setActive()
    } finally { this.reconciling = false }
    this.keepPinsFirst(pane)
    this.publish()
    this.focusLater(pane.root.ownerDocument)
  }

  focusedDocument(): string | undefined {
    const tab = windows.activeElement()?.closest('.dv-tab')
    if (!tab) return undefined
    for (const pane of this.panes.values()) {
      if (pane.root.contains(tab)) return tab.querySelector('[data-tab-id]')?.getAttribute('data-tab-id') ?? undefined
    }
    return undefined
  }

  focusTab(id: string): void {
    const pane = this.paneFor(this.ownerOf(id))
    if (!pane) return
    focusWindowOf(pane.root)
    pane.root.querySelector<HTMLElement>(`.dv-tab[data-tab-panel-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
  }

  /** Opens a persisted OS query popout window at its saved DIP bounds; returns false if main refuses it (e.g. unplugged monitor). */
  private openRestoredPopout(win: RestoredEditorWindow, suppressInitialFocus: boolean): boolean {
    if (this.disposed || this.unloading || !win.documents.length || this.popouts.length >= editorPopoutLimits.maxWindows) return false
    const activeId = win.active && win.documents.includes(win.active) ? win.active : win.documents[0]
    const doc = this.workbench.documents.get(activeId)
    if (!doc) return false
    const dipBounds: EditorPopoutBounds = {
      x: clampCoordinate(win.bounds.x),
      y: clampCoordinate(win.bounds.y),
      width: clampSize(win.bounds.width, editorPopoutLimits.minWidth),
      height: clampSize(win.bounds.height, editorPopoutLimits.minHeight)
    }
    const scale = this.pageZoomFactor()
    const maxWidthCss = Math.max(editorPopoutLimits.minWidth, Math.floor(editorPopoutLimits.maxSize / scale))
    const maxHeightCss = Math.max(editorPopoutLimits.minHeight, Math.floor(editorPopoutLimits.maxSize / scale))
    const openRect = {
      x: clampCoordinate(Math.round(dipBounds.x / scale)),
      y: clampCoordinate(Math.round(dipBounds.y / scale)),
      width: Math.min(maxWidthCss, clampSize(Math.round(dipBounds.width / scale), editorPopoutLimits.minWidth)),
      height: Math.min(maxHeightCss, clampSize(Math.round(dipBounds.height / scale), editorPopoutLimits.minHeight))
    }
    // Never round a saved top coordinate 1px below its display workArea top under non-100% zoom.
    if (Math.round(openRect.y * scale) < dipBounds.y) openRect.y = clampCoordinate(openRect.y + 1)
    const name = 'varia-editor-' + crypto.randomUUID()
    let child: Window | null = null
    try { child = window.open('about:blank', name, `left=${openRect.x},top=${openRect.y},width=${openRect.width},height=${openRect.height}`) } catch { child = null }
    if (!child) return false
    let prepared: PopoutDocument | undefined, attached: { dispose(): void } | undefined
    const status = new EditorStatusService(callback => nextFrame(callback))
    const initialTitle = `${doc.dirty ? '* ' : ''}${doc.name} — Varia SQL Manager`
    try {
      prepared = preparePopoutDocument(child, document, initialTitle)
      prepared.root.dataset.pane = 'editor'
      prepared.root.dataset.queryPopout = win.id
      attached = this.workbench.attachWindow(child)
    } catch {
      status.dispose()
      attached?.dispose()
      prepared?.dispose()
      if (!child.closed) {
        try { child.close() } catch {}
        if (!child.closed) void window.varia?.closePopout?.(name).catch(() => {})
      }
      return false
    }
    const target = child, frame = prepared, listeners = attached
    const closed = () => this.popoutClosed(win.id)
    let focusTimer: ReturnType<typeof setTimeout> | undefined
    const onInitialFocus = (event: FocusEvent) => {
      if (!record.suppressInitialFocus) return
      event.stopImmediatePropagation()
      const refocusMain = !!record.refocusMainOnInitialFocus
      clearSuppress()
      if (refocusMain) try { window.focus() } catch {}
    }
    const clearSuppress = () => {
      record.suppressInitialFocus = false
      record.refocusMainOnInitialFocus = false
      if (focusTimer !== undefined) { clearTimeout(focusTimer); focusTimer = undefined }
      try { target.removeEventListener('focus', onInitialFocus) } catch {}
      try { target.removeEventListener('pointerdown', clearSuppress, true) } catch {}
    }
    const record: QueryPopoutRecord = {
      id: win.id,
      name,
      window: target,
      root: frame.root,
      status,
      bounds: dipBounds,
      pendingInit: { documents: win.documents, active: activeId, layout: win.json },
      suppressInitialFocus,
      refocusMainOnInitialFocus: false,
      title: frame.setTitle,
      dispose: () => {
        if (focusTimer !== undefined) { clearTimeout(focusTimer); focusTimer = undefined }
        try { target.removeEventListener('pagehide', closed) } catch {}
        try { target.removeEventListener('resize', resized) } catch {}
        try { target.removeEventListener('focus', onInitialFocus) } catch {}
        try { target.removeEventListener('pointerdown', clearSuppress, true) } catch {}
        status.dispose()
        listeners.dispose()
        frame.dispose()
      }
    }
    const resized = () => { record.bounds = this.windowBounds(record) }
    target.addEventListener('pagehide', closed)
    target.addEventListener('resize', resized)
    if (suppressInitialFocus) {
      target.addEventListener('focus', onInitialFocus)
      target.addEventListener('pointerdown', clearSuppress, true)
      focusTimer = setTimeout(clearSuppress, 2000)
    }
    for (const docId of win.documents) this.owners.set(docId, win.id)
    this.popouts.push(record)
    return true
  }

  capture(place: (id: string) => number | undefined): EditorGroupsLayout | undefined {
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return undefined
    const claimed = new Set<number>()
    const unclaimedPlace = (id: string): number | undefined => {
      const value = place(id)
      return value !== undefined && !claimed.has(value) ? value : undefined
    }
    const markClaimed = (layout: EditorGroupsLayout) => { for (const view of layoutViews(layout)) claimed.add(view) }
    const mainLayout = captureEditorGroups(mainPane.api.toJSON(), unclaimedPlace, group => this.workbench.editorGroups.getTabRows(windowGroupId(undefined, group)))
    if (mainLayout) markClaimed(mainLayout)

    const snapshots: FrozenPopoutSnapshot[] = []
    if (this.closing) {
      const seenIds = new Set<string>()
      for (const frozen of this.frozenPopouts) {
        seenIds.add(frozen.id)
        const live = this.popoutById(frozen.id)
        snapshots.push(live ? this.snapshotPopout(live) : frozen)
      }
      for (const live of this.popouts) {
        if (!seenIds.has(live.id)) snapshots.push(this.snapshotPopout(live))
      }
    } else {
      for (const record of this.popouts) snapshots.push(this.snapshotPopout(record))
    }

    const clampDim = (value: number | undefined, fallback: number) => Math.min(32_000, Math.max(0, Math.round(typeof value === 'number' && Number.isFinite(value) ? value : fallback)))
    const capturedWindows: EditorPopoutWindow[] = []
    for (const snapshot of snapshots) {
      let sub: EditorGroupsLayout | undefined
      if (snapshot.layout) {
        // Scope to documents currently owned by this window so stale pendingInit.layout never steals a moved-out tab.
        const allowed = new Set(snapshot.documents)
        const windowPlace = (id: string) => allowed.has(id) ? unclaimedPlace(id) : undefined
        try { sub = captureEditorGroups(snapshot.layout, windowPlace, group => snapshot.tabRows.get(group) ?? { pinned: 1, unpinned: 1 }) }
        catch { sub = undefined }
        if (sub) {
          const inSub = new Set(layoutViews(sub))
          const extras: number[] = []
          for (const docId of snapshot.documents) {
            const mapped = unclaimedPlace(docId)
            if (mapped !== undefined && !inSub.has(mapped) && !extras.includes(mapped)) extras.push(mapped)
          }
          if (extras.length) sub = { ...sub, root: appendViewsToLastLeaf(sub.root, extras) }
        }
      }
      if (!sub) {
        const seenInWindow = new Set<number>()
        const views: number[] = []
        for (const docId of snapshot.documents) {
          const mapped = unclaimedPlace(docId)
          if (mapped !== undefined && !seenInWindow.has(mapped)) { seenInWindow.add(mapped); views.push(mapped) }
        }
        if (views.length) {
          const active = snapshot.active === undefined ? undefined : unclaimedPlace(snapshot.active)
          const rows = snapshot.tabRows.values().next().value
          sub = {
            root: { type: 'branch', children: [{ type: 'leaf', views, ...active !== undefined && views.includes(active) ? { active } : {}, ...rows && (rows.pinned !== 1 || rows.unpinned !== 1) ? { tabRows: rows } : {} }] },
            orientation: 'HORIZONTAL',
            width: snapshot.bounds.width,
            height: snapshot.bounds.height,
            activeGroup: 0
          }
        }
      }
      if (!sub) continue
      markClaimed(sub)
      capturedWindows.push({
        id: snapshot.id,
        root: sub.root,
        orientation: sub.orientation,
        width: clampDim(sub.width, snapshot.bounds.width),
        height: clampDim(sub.height, snapshot.bounds.height),
        ...sub.activeGroup !== undefined ? { activeGroup: sub.activeGroup } : {},
        bounds: snapshot.bounds
      })
    }

    if (!mainLayout && !capturedWindows.length) return undefined
    const base: EditorGroupsLayout = mainLayout
      ? {
          ...mainLayout,
          width: clampDim(mainLayout.width, 800),
          height: clampDim(mainLayout.height, 600),
          ...capturedWindows.length ? { windows: capturedWindows } : {}
        }
      : {
          root: { type: 'branch', children: [] },
          orientation: 'HORIZONTAL',
          width: clampDim(mainPane.api.width, 800),
          height: clampDim(mainPane.api.height, 600),
          windows: capturedWindows
        }
    const activePlace = place(this.workbench.documents.getSnapshot().activeId)
    return boundCapturedMultiWindow(base, activePlace)
  }

  restore(layout: EditorGroupsLayout, id: (place: number) => string | undefined): void {
    const mainPane = this.paneFor(undefined)
    if (!mainPane) return
    const names = new Map(this.workbench.documents.getSnapshot().documents.map(document => [document.id, document.name]))
    const rows = new Map<string, EditorTabRows>()
    const restored = restoreEditorLayout(
      layout,
      place => { const value = id(place); return value && names.has(value) ? value : undefined },
      panelId => panelOptions(panelId, names.get(panelId) ?? ''),
      (windowId, group, value) => rows.set(windowGroupId(windowId, group), value)
    )
    if (!restored) return
    this.closing = false
    this.frozenPopouts = []
    for (const record of [...this.popouts]) this.closePopoutRecord(record.id)
    this.owners.clear()
    this.workbench.editorGroups.restoreTabRows(rows)
    // Detach any document that will move out of Main Window before clearing/replacing Main's Dockview.
    for (const win of restored.windows) {
      for (const docId of win.documents) this.workbench.documents.detachDocument(docId)
    }
    this.reconciling = true
    this.restoringLayout = true
    try {
      if (restored.main) {
        // Live panels are reused, so their editors' models and undo stay; documents the layout leaves out come back below.
        mainPane.api.fromJSON(restored.main, { reuseExistingPanels: true })
        for (const panel of mainPane.api.panels) this.guard(panel)
      } else {
        mainPane.api.clear()
      }
    } catch (error) {
      this.workbench.commands.reportWarning('The editor groups could not be restored: ' + (error instanceof Error ? error.message : 'the layout was refused.'))
    } finally { this.restoringLayout = false; this.reconciling = false }
    for (const group of [...mainPane.editors.keys()]) if (!mainPane.api.groups.some(item => item.id === group)) this.dropEditor(mainPane, group)

    const dockedToMain: { readonly windowId: string; readonly documents: readonly string[]; readonly active?: string }[] = []
    for (const win of restored.windows) {
      if (!this.allTextDocuments(win.documents) || !this.openRestoredPopout(win, win.id !== restored.activeWindowId)) {
        dockedToMain.push({ windowId: win.id, documents: win.documents, active: win.active })
      }
    }
    // Drop savedTabRows entries for any refused/off-screen popout windows so they never leak.
    for (const fallback of dockedToMain) {
      for (const key of rows.keys()) {
        if (parseWindowGroupId(key).windowId === fallback.windowId) this.workbench.editorGroups.forgetTabRows(key)
      }
    }
    // Dock refused/off-screen windows directly into Main Window BEFORE reconcile() so routeNewDocument() cannot hijack them into another popout.
    if (dockedToMain.length) {
      this.reconciling = true
      try {
        for (const fallback of dockedToMain) this.placeIdsInPane(mainPane, fallback.documents, fallback.active)
      } finally { this.reconciling = false }
      this.keepPinsFirst(mainPane)
    }
    const activeInMain = !restored.activeWindowId || !this.popoutById(restored.activeWindowId)
    if (activeInMain) {
      for (const record of this.popouts) if (record.suppressInitialFocus) record.refocusMainOnInitialFocus = true
    }
    this.emitPopouts()
    this.reconcile(true)
    this.publish(restored.activeDocumentId)
    this.followStatus()
    if (activeInMain && this.popouts.length > 0) {
      try { window.focus() } catch {}
    }
  }

  dispose(): void {
    this.disposed = true
    this.unloading = true
    this.closing = false
    this.frozenPopouts = []
    for (const record of [...this.popouts]) this.closePopoutRecord(record.id)
    for (const key of [...this.panes.keys()]) this.unregisterPane(key === 'main' ? undefined : key)
    this.workbenchDisposables.forEach(item => item.dispose())
    this.workbenchDisposables.length = 0
    this.globalStatus?.binding.dispose()
    this.globalStatus = undefined
    this.popoutListeners.clear()
  }
}

type LeafNode = Extract<EditorGroupNode, { type: 'leaf' }>

function appendViewsToLastLeaf(node: EditorGroupNode, extras: readonly number[]): EditorGroupNode {
  if (node.type === 'leaf') return { ...node, views: [...node.views, ...extras] }
  if (!node.children.length) return node
  const last = node.children.length - 1
  return { ...node, children: [...node.children.slice(0, last), appendViewsToLastLeaf(node.children[last], extras)] }
}

function measureTree(root: EditorGroupNode): { readonly leaves: LeafNode[]; readonly nodes: number; readonly maxDepth: number } {
  const leaves: LeafNode[] = []
  let nodes = 0, maxDepth = 0
  const walk = (node: EditorGroupNode, depth: number) => {
    nodes++
    if (depth > maxDepth) maxDepth = depth
    if (node.type === 'leaf') leaves.push(node)
    else node.children.forEach(child => walk(child, depth + 1))
  }
  walk(root, 0)
  return { leaves, nodes, maxDepth }
}

function foldLeaves(leaves: readonly LeafNode[], maxLeaves: number, activePlace: number | undefined): LeafNode[] {
  if (leaves.length <= maxLeaves) return leaves.map(({ size: _size, ...leaf }) => leaf)
  if (maxLeaves <= 0) return []
  const kept = leaves.slice(0, maxLeaves - 1).map(({ size: _size, ...leaf }) => leaf)
  const overflow = leaves.slice(maxLeaves - 1)
  const foldedViews = overflow.flatMap(leaf => leaf.views)
  const foldedActive = activePlace !== undefined && foldedViews.includes(activePlace) ? activePlace : overflow[0]?.active ?? foldedViews[0]
  const foldedRows = overflow[0]?.tabRows
  const foldedLeaf: LeafNode = { type: 'leaf', views: foldedViews, ...foldedActive !== undefined ? { active: foldedActive } : {}, ...foldedRows ? { tabRows: foldedRows } : {} }
  return [...kept, foldedLeaf]
}

/**
 * Ensures a captured single- or multi-window layout obeys every `editorGroupsLayoutSchema` bound (per-window groups <= 16,
 * total groups <= 64, total nodes <= 128, depth <= 8, windows <= 16) and points `activeGroup` at `activePlace` when present.
 */
function boundCapturedMultiWindow(layout: EditorGroupsLayout, activePlace: number | undefined): EditorGroupsLayout {
  let mainRoot: EditorGroupNode = layout.root.type === 'branch' ? layout.root : { type: 'branch', children: [layout.root] }
  let mainInfo = measureTree(mainRoot)
  const origMainLeafCount = mainInfo.leaves.length
  let mainFolded = false
  if (mainInfo.leaves.length > editorGroupLimits.groups || mainInfo.maxDepth > editorGroupLimits.depth) {
    mainRoot = { type: 'branch', children: foldLeaves(mainInfo.leaves, editorGroupLimits.groups, activePlace) }
    mainInfo = measureTree(mainRoot)
    mainFolded = true
  }

  const windows = (layout.windows ?? []).slice(0, editorGroupLimits.windows).map(win => {
    let winRoot: EditorGroupNode = win.root.type === 'branch' ? win.root : { type: 'branch', children: [win.root] }
    let info = measureTree(winRoot)
    if (info.leaves.length > editorGroupLimits.groups || info.maxDepth > editorGroupLimits.depth) {
      winRoot = { type: 'branch', children: foldLeaves(info.leaves, editorGroupLimits.groups, activePlace) }
      info = measureTree(winRoot)
    }
    return { win: { ...win, root: winRoot }, info }
  })

  // Enforce totalGroups <= maxTotalGroups (64) by folding leaves from the last windows first, then Main.
  let totalGroups = mainInfo.leaves.length + windows.reduce((sum, entry) => sum + entry.info.leaves.length, 0)
  if (totalGroups > editorGroupLimits.maxTotalGroups) {
    for (let index = windows.length - 1; index >= 0 && totalGroups > editorGroupLimits.maxTotalGroups; index--) {
      const current = windows[index].info.leaves.length
      if (current <= 1) continue
      const excess = totalGroups - editorGroupLimits.maxTotalGroups
      const target = Math.max(1, current - excess)
      const root: EditorGroupNode = { type: 'branch', children: foldLeaves(windows[index].info.leaves, target, activePlace) }
      const info = measureTree(root)
      totalGroups -= current - info.leaves.length
      windows[index] = { win: { ...windows[index].win, root }, info }
    }
    if (totalGroups > editorGroupLimits.maxTotalGroups && mainInfo.leaves.length > 1) {
      const target = Math.max(1, mainInfo.leaves.length - (totalGroups - editorGroupLimits.maxTotalGroups))
      mainRoot = { type: 'branch', children: foldLeaves(mainInfo.leaves, target, activePlace) }
      mainInfo = measureTree(mainRoot)
      mainFolded = true
    }
  }

  // Enforce totalNodes <= nodes (128) by flattening nested split branches in place until within budget.
  let nodes = mainInfo.nodes + windows.reduce((sum, entry) => sum + entry.info.nodes, 0)
  if (nodes > editorGroupLimits.nodes) {
    if (mainInfo.nodes > mainInfo.leaves.length + 1) {
      const prevNodes = mainInfo.nodes
      mainRoot = { type: 'branch', children: mainInfo.leaves.map(({ size: _size, ...leaf }) => leaf) }
      mainInfo = measureTree(mainRoot)
      nodes -= prevNodes - mainInfo.nodes
    }
    for (let index = 0; index < windows.length && nodes > editorGroupLimits.nodes; index++) {
      const entry = windows[index]
      if (entry.info.nodes <= entry.info.leaves.length + 1) continue
      const prevNodes = entry.info.nodes
      const root: EditorGroupNode = { type: 'branch', children: entry.info.leaves.map(({ size: _size, ...leaf }) => leaf) }
      const info = measureTree(root)
      nodes -= prevNodes - info.nodes
      windows[index] = { win: { ...entry.win, root }, info }
    }
  }

  const finalWindows: EditorPopoutWindow[] = windows.map(({ win, info }) => {
    const activeByPlace = activePlace === undefined ? -1 : info.leaves.findIndex(leaf => leaf.views.includes(activePlace))
    const activeGroup = activeByPlace >= 0
      ? activeByPlace
      : win.activeGroup !== undefined && win.activeGroup < info.leaves.length
        ? win.activeGroup
        : 0
    return { ...win, activeGroup }
  })

  const allLeaves: LeafNode[] = [...mainInfo.leaves, ...windows.flatMap(entry => entry.info.leaves)]
  const globalByPlace = activePlace === undefined ? -1 : allLeaves.findIndex(leaf => leaf.views.includes(activePlace))
  const fallbackGlobal = mainFolded && layout.activeGroup !== undefined && layout.activeGroup < origMainLeafCount
    ? Math.min(layout.activeGroup, Math.max(0, mainInfo.leaves.length - 1))
    : layout.activeGroup !== undefined && layout.activeGroup < allLeaves.length
      ? layout.activeGroup
      : 0
  const activeGroup = globalByPlace >= 0 ? globalByPlace : fallbackGlobal

  return {
    root: mainRoot,
    orientation: layout.orientation,
    width: layout.width,
    height: layout.height,
    ...finalWindows.length ? { windows: finalWindows } : {},
    activeGroup
  }
}
