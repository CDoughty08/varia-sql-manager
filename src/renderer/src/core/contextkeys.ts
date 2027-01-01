import type { BackendStatus, RecentFile } from '../../../shared/contracts'
import { contextRecord, type ContextKeys } from '../../../shared/commands/context-keys'
import type { Platform } from '../../../shared/commands/keybindings'
import { isSsisDocumentKind } from '../../../shared/ssis/catalog.ts'
import { documentProvider, isMultiServerDocument, isQueryDocument, isTextDocument, type QueryDocument } from '../documents'
import type { DocumentSnapshot } from '../services/documents'
import type { EditorGroupSnapshot } from '../services/editor-groups'
import type { BookmarkSnapshot } from '../editor/bookmarks'
import type { EditorOptions } from '../services/editor-options'
import { panelShown, type QueryOutputService } from '../services/query-output'
import { windows, type WindowRegistry } from './windows'
import type { ShellOptions } from '../services/shell-options'
import { hasActiveTransaction, liveQueryTransaction, type QuerySnapshot } from '../services/queries'
import type { RecoverySnapshot } from '../services/recovery'
import type { BackendSnapshot } from '../services/backend'
import type { LiveConnection } from '../services/connections'
import { isLiveConnection } from '../services/connection-availability'
import type { ExplorerContextState } from '../explorer/ExplorerService'
import type { InputModeSnapshot } from './input-mode'
import type { NotificationSnapshot } from './notifications'
import type { UpdateState } from '../../../shared/updates'
import { onUnexpectedError } from './errors'
import { peekEditorAttribute } from '../explorer/peek-editor'
import type { Disposable, ExternalStore } from './types'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { WorkspaceId } from '../../../shared/workspace'
import type { TabCostPrompt } from '../services/bigquery-cost'
import type { WorkspaceSnapshot } from '../services/workspace'

export interface FocusFacts {
  readonly editorFocus: boolean; readonly editorTextFocus: boolean; readonly inputFocus: boolean; readonly activePanel: 'explorer' | 'editor' | 'output' | ''; readonly outputGridFocus: boolean; readonly liveGridFocus: boolean
  readonly searchHitsFocus: boolean; readonly planOutlineFocus: boolean
  readonly designerFocus: boolean; readonly queryBarFocus: boolean; readonly activityMonitorFocus: boolean; readonly documentTabFocus: boolean
  readonly peekFocus: boolean; readonly peekTabFocus: boolean; readonly peekEditorFocus: boolean; readonly objectInspectorFocus: boolean
  readonly agentStepsFocus: boolean
  readonly agentFlowFocus: boolean
  readonly ssisCanvasFocus: boolean
  readonly ssisCanvasSurfaceFocus: boolean
  readonly messagesFocus: boolean; readonly resultsFocus: boolean; readonly explorerFocus: boolean; readonly explorerTypeAhead: boolean; readonly explorerServerFocus: boolean; readonly optionsDialogFocus: boolean
}
/** A table designer's state for its commands: TableDesignerService publishes one per open designer. */
export interface DesignerKeys { readonly editable: boolean; readonly rowSelected: boolean; readonly keyRemovable: boolean }
export interface DesignerContextState { readonly byDocument: Readonly<Record<string, DesignerKeys>>; readonly saving: boolean }
/** A Database Properties document's state for its verbs: DatabasePropertiesService publishes one per open document. */
export interface PropertiesKeys { readonly changed: boolean; readonly applicable: boolean; readonly applying: boolean; readonly refreshable: boolean }
export interface PropertiesContextState { readonly byDocument: Readonly<Record<string, PropertiesKeys>> }
/** A New Database document's state for its verbs: NewDatabaseService publishes one per open document. */
export interface NewDatabaseKeys { readonly creatable: boolean; readonly creating: boolean }
export interface NewDatabaseContextState { readonly byDocument: Readonly<Record<string, NewDatabaseKeys>> }
/** A Restore Database document's state for its verbs: RestoreService publishes one per open document. */
export interface RestoreKeys { readonly runnable: boolean; readonly running: boolean; readonly refreshable: boolean }
export interface RestoreContextState { readonly byDocument: Readonly<Record<string, RestoreKeys>> }
/** An Activity Monitor's state for its commands: ActivityMonitorService publishes one per open monitor. */
export interface ActivityContextState { readonly byDocument: Readonly<Record<string, { readonly paused: boolean; readonly split: boolean }>> }
/** An Integration Services Operations document's state for its commands: SsisOperationsService publishes one per document. */
export interface SsisOperationsKeys {
  readonly stoppable: boolean; readonly paused: boolean; readonly refreshable: boolean; readonly pausable: boolean
  /** The Integration Services document's shown place, and whether Back and Forward have a step. */
  readonly place: 'list' | 'package' | 'execution' | 'compare'; readonly canGoBack: boolean; readonly canGoForward: boolean
}
export interface SsisOperationsContextState { readonly byDocument: Readonly<Record<string, SsisOperationsKeys>> }
/** A Job History document's state for its commands: JobHistoryService publishes one per document. */
export interface JobHistoryKeys {
  readonly paused: boolean; readonly refreshable: boolean; readonly pausable: boolean; readonly selected: boolean
  readonly openResults: boolean; readonly reattach: boolean; readonly viewPlan: boolean; readonly openSql: boolean; readonly rerun: boolean; readonly cancel: boolean
}
/** The keys of the actions on one job: the selected one's, or the one a menu was opened on. */
export const jobHistoryJobKeys = (job: Partial<JobHistoryKeys> | undefined) => ({
  jobHistoryJobSelected: !!job?.selected, jobHistoryCanOpenResults: !!job?.openResults, jobHistoryCanReattach: !!job?.reattach, jobHistoryCanViewPlan: !!job?.viewPlan, jobHistoryCanOpenSql: !!job?.openSql,
  jobHistoryCanRerun: !!job?.rerun, jobHistoryCanCancel: !!job?.cancel
})
export interface JobHistoryContextState { readonly byDocument: Readonly<Record<string, JobHistoryKeys>> }
/** The parts of a DOM element and of the editor that `focusFacts` reads, so tests can pass plain objects. */
export interface FocusElement { matches(selector: string): boolean; closest(selector: string): { getAttribute(name: string): string | null } | null }
export interface FocusEditor<E> { getContainerDomNode(): { contains(node: E): boolean }; getId?(): string; hasTextFocus(): boolean }

const noFocus: FocusFacts = { editorFocus: false, editorTextFocus: false, inputFocus: false, activePanel: '', outputGridFocus: false, liveGridFocus: false, searchHitsFocus: false, planOutlineFocus: false, designerFocus: false, queryBarFocus: false, activityMonitorFocus: false, documentTabFocus: false, peekFocus: false, peekTabFocus: false, peekEditorFocus: false, objectInspectorFocus: false, agentStepsFocus: false, agentFlowFocus: false, ssisCanvasFocus: false, ssisCanvasSurfaceFocus: false,
  messagesFocus: false, resultsFocus: false, explorerFocus: false, explorerTypeAhead: false, explorerServerFocus: false, optionsDialogFocus: false }
const panels: ReadonlySet<string> = new Set(['explorer', 'editor'])

/** Focus keys for editor text and owned widgets, including widgets hosted outside the editor container and secondary split panes. */
export function focusFacts<E extends FocusElement>(element: E | null, editor: FocusEditor<E> | readonly FocusEditor<E>[] | undefined): FocusFacts {
  if (!element) return noFocus
  const allEditors = !editor ? [] : Array.isArray(editor) ? editor : [editor]
  const elementDoc = (element as unknown as { ownerDocument?: Document | null }).ownerDocument
  // Scope editor focus to the same OS window as `element` so an unfocused popout's stale Monaco hasTextFocus() cannot mask Main inputs.
  const editors = elementDoc
    ? allEditors.filter(instance => {
        const containerDoc = (instance.getContainerDomNode() as unknown as { ownerDocument?: Document | null })?.ownerDocument
        return !containerDoc || containerDoc === elementDoc
      })
    : allEditors
  const output = element.closest('[data-output-owner]')
  const editorTextFocus = !output && editors.some(instance => instance.hasTextFocus())
  // Monaco defers widget blur; ownership of the browser's focused element is current when its next key arrives.
  const editorFocus = editorTextFocus || !output && editors.some(instance => {
    const editorId = instance.getId?.()
    return instance.getContainerDomNode().contains(element) ||
      (!!editorId && element.closest('[data-query-editor-id]')?.getAttribute('data-query-editor-id') === editorId)
  })
  const inputFocus = !editorTextFocus && (element.matches('input, textarea, select') || !!element.closest('[contenteditable]:not([contenteditable="false"])'))
  // DockWorkspace marks each pane host.
  const pane = element.closest('[data-pane]')?.getAttribute('data-pane') ?? ''
  const tree = element.closest('[data-explorer-tree]')
  const serverFocused = tree?.getAttribute('data-server-focused')
  return {
    editorFocus, editorTextFocus, inputFocus, activePanel: output ? 'output' : panels.has(pane) ? pane as FocusFacts['activePanel'] : editorFocus ? 'editor' : '', outputGridFocus: !!element.closest('[data-result-grid]') || !!element.closest('[data-output-view="live"]'),
    // Any live view's grid (LiveGridPane marks its frame), with Query Output's menu or its owner's own (Job History); not a
    // control drawn in that frame, which takes its own keys (Enter presses a button).
    liveGridFocus: !!element.closest('[data-live-probe]') && !element.closest('button, a, input, select, textarea'),
    searchHitsFocus: !!element.closest('[data-search-hits]'), planOutlineFocus: !!element.closest('[data-plan-outline]'),
    designerFocus: !!element.closest('[data-designer]'), queryBarFocus: !!element.closest('[data-query-bar]'), activityMonitorFocus: !!element.closest('[data-activity-monitor]'),
    documentTabFocus: !!element.closest('[data-document-tab]'), peekFocus: !!element.closest('[data-peek-card]'), peekTabFocus: !!element.closest('[data-peek-tab]'), peekEditorFocus: !!element.closest(`[${peekEditorAttribute}]`), objectInspectorFocus: !!element.closest('[data-object-inspector]'), messagesFocus: !!element.closest('[data-output-view="messages"]') && !element.closest('.find-widget'),
    // The Results pane (not its Messages strip, which takes the query keys as the Messages pane does), or its overflow
    // picker, which is drawn over the page outside any pane.
    resultsFocus: (output?.getAttribute('data-output-panel') === 'results' && !element.closest('[data-messages-strip]') && !element.closest('[data-output-view="messages"]')) || !!element.closest('[data-results-picker]'),
    // The tree marks itself while type-ahead collects a name (ExplorerTree), so Space types rather than peeks.
    explorerFocus: !!tree, explorerTypeAhead: tree?.getAttribute('data-type-ahead') != null, explorerServerFocus: serverFocused != null && serverFocused !== 'false', optionsDialogFocus: !!element.closest('[data-options-dialog]'),
    // A job document's Steps section (its list and the selected step's editor), where Alt+Up and Alt+Down move the selected step.
    // Not in a step's command editor: Monaco's focused element (native-edit-context) is no input, and Alt+Up/Down are its own there.
    agentStepsFocus: !!element.closest('[data-agent-steps]') && !element.closest('.monaco-editor'),
    // The Flow view's graph: its steps' accessible tree, which keeps focus while the canvas draws (Enter edits, Delete deletes the step).
    agentFlowFocus: !!element.closest('[data-agent-flow]'),
    // M-13: Treat toolbar, selection bar, Toolbox, and Lineage panel inside an active SSIS canvas designer tab
    // as canvas focus (while excluding open modal dialogs so shortcuts never fire behind a modal).
    ssisCanvasFocus: !element.closest('[role="dialog"], .modal-backdrop, .ssis-editor-backdrop, .ssis-expr-backdrop, .ssis-winforms-backdrop')
      && (!!element.closest('[data-ssis-canvas]') || !!element.closest('[data-ssis-designer="canvas"]')),
    ssisCanvasSurfaceFocus: !element.closest('[role="dialog"], .modal-backdrop, .ssis-editor-backdrop, .ssis-expr-backdrop, .ssis-winforms-backdrop')
      && !!element.closest('[data-ssis-canvas]')
      && !element.closest('button, a, input, select, textarea, [role="tab"], [role="option"], [role="menuitem"], [role="listbox"]')
  }
}

export interface ContextInputs {
  readonly platform: Platform
  readonly focus?: FocusFacts
  readonly documents: DocumentSnapshot
  readonly queries: QuerySnapshot
  readonly connections: readonly Pick<LiveConnection, 'id' | 'providerId' | 'lost' | 'targetId' | 'lifecycle' | 'inExplorer' | 'reconnectable'>[]
  readonly quickInputVisible: boolean
  /** The active main-window workspace (`activeWorkspace`); defaults to `'sql'`. */
  readonly activeWorkspace?: WorkspaceId
  /** Whether SSIS Studio is enabled (`ssisStudio.enabled`). */
  readonly ssisStudioEnabled?: boolean
  /** Whether an SSIS solution, project, or standalone package is open (`ssisSolutionOpen`). */
  readonly ssisSolutionOpen?: boolean
  /** Whether the open SSIS Studio workspace root is trusted (`ssisWorkspaceTrusted`). */
  readonly ssisWorkspaceTrusted?: boolean
  /** SSIS Studio document tabs for workspace-aware `hasActiveDocument`/`anyDocumentDirty`/`multipleDocuments`/`documentBusy`. */
  readonly ssisDocuments?: { readonly documents: readonly { readonly id: string; readonly dirty: boolean }[]; readonly activeId: string; readonly busy: boolean }
  /** SSIS Studio editor groups for workspace-aware `multipleEditorGroups`/`activeDocumentPopout`. */
  readonly ssisEditorGroups?: EditorGroupSnapshot
  /** Whether SSIS Studio has any dirty document (including outer panes such as Variables). */
  readonly ssisHasDirtyDocuments?: boolean
  readonly wordWrap: boolean
  /** View White Space and line numbers in the query editor; without them, those keys are false. */
  readonly whitespace?: boolean
  readonly lineNumbers?: boolean
  /** How the results grid shows white space (queryResults.grid.whitespace); without it, its keys are false. */
  readonly resultsWhitespace?: SettingsValues['queryResults.grid.whitespace']
  /** How sorted grids order text (queryResults.grid.sortText); without it, its keys are false. */
  readonly resultsSortText?: SettingsValues['queryResults.grid.sortText']
  /** Options defaults for the active query's Results controls. */
  readonly resultsColumnProfile?: boolean
  /** queryResults.grid.cellPreview. */
  readonly resultsCellPreview?: boolean
  /** queryResults.grid.cellPreviewPosition. */
  readonly resultsCellPreviewPosition?: string
  readonly resultsProfileSelectedOnly?: boolean
  /** queryResults.grid.columnProfilePosition. */
  readonly resultsProfilePosition?: string
  readonly resultsRowSize?: boolean
  /** Whether results show as tabs (queryResults.grid.layout). */
  readonly resultsLayout?: SettingsValues['queryResults.grid.layout']
  /** Bookmarks per open document (`BookmarkService`). */
  readonly bookmarks?: Readonly<Record<string, number>>
  readonly backendStatus: BackendStatus | ''
  readonly output?: Pick<QueryOutputService, 'get'>
  /** Window › Panel Tabs. */
  readonly panelTabs?: boolean
  /** SSIS Studio outer dock pane visibility (`SsisPaneService`). */
  readonly ssisPanes?: Readonly<Record<string, boolean>>
  /** The Object Explorer selection's keys; without them, those keys are false or ''. */
  readonly explorer?: ExplorerContextState
  /** The tabs with results to close (`ResultsService.context`): result sets or captured plans. */
  readonly results?: Readonly<Record<string, true>>
  /** The tabs with a result set a grid can show (`ResultsService.resultSets`). */
  readonly resultSets?: Readonly<Record<string, true>>
  /** The tabs with two or more results or comparisons (`ResultsService.steppable`). */
  readonly resultsSteppable?: Readonly<Record<string, true>>
  /** The tabs whose focused results grid is drawn transposed (`ResultsService.turned`). */
  readonly resultsTurned?: Readonly<Record<string, unknown>>
  /** The tabs whose focused results grid is a comparison, and whether its inputs are open (`ResultsService.comparing`). */
  readonly resultsComparing?: Readonly<Record<string, { readonly inputsOpen: boolean }>>
  readonly comparisonToggles?: Readonly<Record<string, { readonly exact: boolean; readonly oneRow: boolean; readonly changesOnly: boolean; readonly partner?: boolean }>>
  readonly scriptingRunning?: boolean
  /** The editor types over text (OVR). */
  readonly overtype?: boolean
  /** File › Recent Files lists something. */
  readonly recentFiles?: boolean
  /** AutoRecover has documents to offer. */
  readonly recoveryFiles?: boolean
  /** The table designers' keys; without them, those keys are false. */
  readonly designer?: DesignerContextState
  /** The Database Properties documents' keys; without them, those keys are false. */
  readonly properties?: PropertiesContextState
  /** The Table Properties documents' keys, which share the properties keys. */
  readonly tableProperties?: PropertiesContextState
  /** The New Database documents' keys; without them, those keys are false. */
  readonly newDatabase?: NewDatabaseContextState
  /** The Restore Database documents' keys; without them, those keys are false. */
  readonly restore?: RestoreContextState
  /** A toast is showing or waiting (`hasNotifications`). */
  readonly notifications?: boolean
  /** The update check's state; without it, the update keys are false. */
  readonly update?: UpdateState
  /** The Activity Monitors' keys; without them, those keys are false. */
  readonly activity?: ActivityContextState
  /** The Integration Services Operations documents' keys; without them, those keys are false. */
  readonly ssis?: SsisOperationsContextState
  /** Whether the selected SSIS Catalog package in Object Explorer currently has an active execution. */
  readonly ssisPackageRunning?: boolean
  /** The Job History documents' keys; without them, those keys are false. */
  readonly jobHistory?: JobHistoryContextState
  /** Each BigQuery tab's cost-threshold prompt state (`activeTabCostPrompt`); without it, ''. */
  readonly tabCostPrompts?: Readonly<Record<string, TabCostPrompt>>
  /** The editor groups; without them, the documents are one group. */
  readonly editorGroups?: EditorGroupSnapshot
  /** Live availability of manual Reconnect All (`StartupReconnectService.canReconnectAll()`). */
  readonly canReconnectAll?: boolean
}
/** Every context key from service snapshots and focus facts; without focus, the focus keys are false or ''. */
export function computeContextKeys(inputs: ContextInputs): ContextKeys {
  const { documents, connections } = inputs, focus = inputs.focus ?? noFocus
  const active = documents.documents.find(document => document.id === documents.activeId)
  const connected = isLiveConnection
  const offline = (connection: ContextInputs['connections'][number]) => !!connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'disconnected' || connection.lifecycle.state === 'lost')
  const isConnectionLive = (connectionId: string | undefined) => !!connectionId && connections.some(connection => connection.id === connectionId && connected(connection))
  const isDocumentConnected = (document: QueryDocument | undefined): boolean => {
    if (!document) return false
    if (document.multiMode) {
      const enabled = (document.multiTargets ?? []).filter(target => target.enabled)
      if (document.multiMode === 'cross') {
        return enabled.some(target => target.provider === 'sqlserver' && isConnectionLive(target.connectionId))
          && enabled.some(target => target.provider === 'bigquery' && isConnectionLive(target.connectionId))
      }
      return enabled.some(target => isConnectionLive(target.connectionId))
    }
    return isConnectionLive(document.connectionId)
  }
  const output = active && isQueryDocument(active) ? inputs.output?.get(active.id) : undefined
  const grid = inputs.activeWorkspace === 'ssis' ? undefined : output?.grid
  const folded = inputs.activeWorkspace === 'ssis' ? undefined : output?.folded
  const resultsWhitespace = grid?.whitespace ?? inputs.resultsWhitespace
  const resultsSortText = grid?.sortText ?? inputs.resultsSortText
  const activeConnection = active?.connectionId ? connections.find(connection => connection.id === active.connectionId) : undefined
  const transaction = active && !active.multiMode ? liveQueryTransaction(inputs.queries[active.id], activeConnection) : undefined
  const rememberedConnection = activeConnection ?? (active?.targetId ? connections.find(connection => connection.targetId === active.targetId) : undefined)
  const designer = active ? inputs.designer?.byDocument[active.id] : undefined, monitor = active ? inputs.activity?.byDocument[active.id] : undefined
  const properties = active ? inputs.properties?.byDocument[active.id] ?? inputs.tableProperties?.byDocument[active.id] : undefined
  const newDatabase = active ? inputs.newDatabase?.byDocument[active.id] : undefined
  const restore = active ? inputs.restore?.byDocument[active.id] : undefined
  const operations = active ? inputs.ssis?.byDocument[active.id] : undefined
  const history = active ? inputs.jobHistory?.byDocument[active.id] : undefined
  const groups = inputs.editorGroups?.groups ?? []
  const effectiveWorkspace = inputs.activeWorkspace ?? 'sql'
  const inSsis = effectiveWorkspace === 'ssis'
  const ssisDocs = inputs.ssisDocuments
  const ssisActive = ssisDocs?.documents.find(doc => doc.id === ssisDocs.activeId)
  const ssisGroups = inputs.ssisEditorGroups?.groups ?? []
  return contextRecord(inputs.platform, {
    ...focus, textInputFocus: focus.editorTextFocus || focus.inputFocus || focus.peekEditorFocus,
    quickInputVisible: inputs.quickInputVisible, activeWorkspace: effectiveWorkspace, ssisStudioEnabled: inputs.ssisStudioEnabled ?? true, ssisSolutionOpen: !!inputs.ssisSolutionOpen, ssisWorkspaceTrusted: !!inputs.ssisWorkspaceTrusted, backendStatus: inputs.backendStatus, backendReady: inputs.backendStatus === 'ready', editorWordWrap: inputs.wordWrap,
    editorWhitespace: !!inputs.whitespace, editorLineNumbers: !!inputs.lineNumbers,
    resultsWhitespaceSpaces: resultsWhitespace === 'spaces', resultsWhitespaceAll: resultsWhitespace === 'all',
    resultsSortTextChars: resultsSortText === 'chars', resultsSortTextBytes: resultsSortText === 'bytes',
    resultsCellPreview: panelShown(folded, 'preview', grid?.cellPreview ?? !!inputs.resultsCellPreview), resultsCellPreviewLeft: inputs.resultsCellPreviewPosition === 'left',
    resultsColumnProfile: panelShown(folded, 'profile', grid?.columnProfile ?? !!inputs.resultsColumnProfile), resultsProfileLeft: inputs.resultsProfilePosition === 'left',
    resultsProfileSelectedOnly: grid?.columnProfileSelectedOnly ?? !!inputs.resultsProfileSelectedOnly, resultsRowSize: grid?.rowSize ?? !!inputs.resultsRowSize,
    resultsTabs: (grid?.layout ?? inputs.resultsLayout) === 'tabs', resultsGridTransposed: !!active && !!inputs.resultsTurned?.[active.id],
    resultsGridComparison: !!active && !!inputs.resultsComparing?.[active.id], comparisonInputsOpen: !!active && !!inputs.resultsComparing?.[active.id]?.inputsOpen,
    comparisonExactText: !!active && !!inputs.comparisonToggles?.[active.id]?.exact, comparisonOneRow: !!active && !!inputs.comparisonToggles?.[active.id]?.oneRow, comparisonChangesOnly: !!active && !!inputs.comparisonToggles?.[active.id]?.changesOnly,
    comparisonRowHasPartner: !!active && !!inputs.comparisonToggles?.[active.id]?.partner,
    hasBookmarks: Object.values(inputs.bookmarks ?? {}).some(count => count > 0), activeDocumentHasBookmarks: !!active && (inputs.bookmarks?.[active.id] ?? 0) > 0,
    anyDocumentDirty: inSsis
      ? (!!inputs.ssisHasDirtyDocuments || !!ssisDocs?.documents.some(doc => doc.dirty))
      : (!!documents.unsavedFill || documents.documents.some(document => document.dirty)),
    editorOvertype: !!inputs.overtype, hasRecentFiles: !!inputs.recentFiles, hasRecoveryFiles: !!inputs.recoveryFiles,
    // A query's engine follows its connection (and activePane in Cross-Engine Split); every other document is SQL Server's.
    hasActiveDocument: inSsis ? !!ssisActive : !!active, activeDocumentProvider: documentProvider(active), activeDocumentIsQuery: isQueryDocument(active), activeDocumentIsMultiServer: isMultiServerDocument(active), activeDocumentCrossFile: isQueryDocument(active) && active?.multiMode === 'cross' && active.crossView === 'file', activeDocumentIsText: isTextDocument(active), activeDocumentIsDesigner: active?.kind === 'tableDesigner', activeDocumentIsSsis: isSsisDocumentKind(active?.kind),
    activeDocumentIsProperties: active?.kind === 'databaseProperties', propertiesChanged: !!properties?.changed, propertiesApplicable: !!properties?.applicable, propertiesApplying: !!properties?.applying,
    propertiesRefreshable: !!properties?.refreshable, activeDocumentIsTableProperties: active?.kind === 'tableProperties',
    activeDocumentIsNewDatabase: active?.kind === 'newDatabase', newDatabaseCreatable: !!newDatabase?.creatable, newDatabaseCreating: !!newDatabase?.creating,
    activeDocumentIsRestore: active?.kind === 'restoreDatabase', restoreRunnable: !!restore?.runnable, restoreRunning: !!restore?.running, restoreRefreshable: !!restore?.refreshable,
    activeDocumentIsActivityMonitor: active?.kind === 'activityMonitor', activeDocumentIsQueryStore: active?.kind === 'queryStore', activeDocumentIsPeek: active?.kind === 'peek', activityPaused: !!monitor?.paused, activitySplit: !!monitor?.split,
    activeDocumentIsJobActivity: active?.kind === 'agentJobActivity', activeDocumentIsFleetJobActivity: active?.kind === 'agentFleetJobActivity', activeDocumentIsAgentJob: active?.kind === 'agentJob',
    activeDocumentIsAgentAlert: active?.kind === 'agentAlert', activeDocumentIsAgentOperator: active?.kind === 'agentOperator', activeDocumentIsAgentOperators: active?.kind === 'agentOperators',
    activeDocumentIsAgentProxy: active?.kind === 'agentProxy', activeDocumentIsCredential: active?.kind === 'credential',
    activeDocumentIsLogViewer: active?.kind === 'agentLogViewer', activeDocumentIsAgentSchedules: active?.kind === 'agentSchedules',
    activeDocumentIsAgentOverview: active?.kind === 'agentOverview', activeDocumentIsSsisCatalog: active?.kind === 'ssisCatalogProperties',
    activeDocumentIsSsisOperations: (active?.kind === 'ssisOperations' || active?.kind === 'ssisExecution'), activeDocumentIsSsisExecute: active?.kind === 'ssisExecutePackage', ssisPackageRunning: !!inputs.ssisPackageRunning, ssisPlace: (active?.kind === 'ssisOperations' || active?.kind === 'ssisExecution') ? operations?.place ?? 'list' : '', ssisCanGoBack: !!operations?.canGoBack, ssisCanGoForward: !!operations?.canGoForward, ssisOperationStoppable: !!operations?.stoppable, ssisOperationsPaused: !!operations?.paused, ssisOperationsRefreshable: !!operations?.refreshable, ssisOperationsPausable: !!operations?.pausable,
    activeDocumentIsJobHistory: active?.kind === 'bigQueryJobs', jobHistoryPaused: !!history?.paused, jobHistoryRefreshable: !!history?.refreshable, jobHistoryPausable: !!history?.pausable,
    ...jobHistoryJobKeys(history),
    designerEditable: !!designer?.editable, designerRowSelected: !!designer?.rowSelected, designerPrimaryKeyRemovable: !!designer?.keyRemovable, designerSaving: !!inputs.designer?.saving,
    multipleDocuments: inSsis ? (ssisDocs?.documents.length ?? 0) > 1 : documents.documents.length > 1,
    multipleEditorGroups: inSsis ? ssisGroups.length > 1 : groups.length > 1,
    activeDocumentPopout: inSsis
      ? (!!ssisActive && ssisGroups.some(group => !!group.windowId && group.documents.includes(ssisActive.id)))
      : (!!active && groups.some(group => !!group.windowId && group.documents.includes(active.id))),
    documentBusy: inSsis ? !!ssisDocs?.busy : documents.busy,
    hasConnection: connections.some(connected), hasLostConnection: connections.some(connection => connection.inExplorer !== false && offline(connection)),
    hasReconnectableConnection: inputs.canReconnectAll !== undefined
      ? inputs.canReconnectAll
      : connections.some(connection => connection.inExplorer !== false && offline(connection) && !!connection.reconnectable),
    activeDocumentConnected: isDocumentConnected(active), activeConnectionLost: !!rememberedConnection && offline(rememberedConnection),
    anyDocumentConnected: documents.documents.some(document => isQueryDocument(document) && isDocumentConnected(document)),
    queryRunning: !!active && !!inputs.queries[active.id]?.running, queryCanceling: !!active && !!inputs.queries[active.id]?.running?.canceling,
    activeTabHasOpenTransaction: connected(activeConnection) && hasActiveTransaction(transaction, activeConnection.providerId ?? active?.provider),
    activeTabReadOnlyLocked: isQueryDocument(active) && !!active?.readOnlyLock,
    hasResults: !!active && !!inputs.results?.[active.id], hasResultSets: !!active && !!inputs.resultSets?.[active.id], multipleResults: !!active && !!inputs.resultsSteppable?.[active.id],
    hasExecutionPlan: !!output?.available.includes('plan'), hasClientStatistics: !!output?.available.includes('statistics'), outputPaneVisible: !!output?.shown, panelTabsVisible: !!inputs.panelTabs,
    ssisSolutionExplorerVisible: !!inputs.ssisPanes?.solutionExplorer,
    ssisVariablesVisible: !!inputs.ssisPanes?.variables,
    ssisSearchVisible: !!inputs.ssisPanes?.search,
    ssisPropertiesVisible: !!inputs.ssisPanes?.properties,
    ssisColumnLineageVisible: !!inputs.ssisPanes?.columnLineage,
    ...inputs.explorer,
    activeTabCostPrompt: active ? inputs.tabCostPrompts?.[active.id] ?? '' : '',
    includeActualPlan: isQueryDocument(active) && !!active?.includeActualPlan,
    includeLivePlan: isQueryDocument(active) && !!active?.includeLivePlan,
    includeClientStatistics: isQueryDocument(active) && !!active?.includeClientStatistics,
    scriptingRunning: !!inputs.scriptingRunning, hasNotifications: !!inputs.notifications,
    updateBusy: inputs.update?.status === 'checking' || inputs.update?.status === 'downloading' || inputs.update?.status === 'preparing', updateReady: inputs.update?.status === 'ready',
    updateAvailable: inputs.update?.status === 'available' && inputs.update.size !== undefined
  })
}

export interface ContextKeyOptions {
  readonly platform: Platform
  readonly documents: ExternalStore<DocumentSnapshot>
  readonly queries: ExternalStore<QuerySnapshot>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly backend: ExternalStore<BackendSnapshot>
  readonly editorOptions: ExternalStore<Pick<EditorOptions, 'wordWrap' | 'whitespace' | 'lineNumbers'>>
  /** Settings read by keys of their own (`resultsWhitespaceSpaces`, `resultsWhitespaceAll`, `resultsSortTextChars`, `resultsSortTextBytes`, `resultsColumnProfile`, `resultsProfileSelectedOnly`, `resultsProfileLeft`, `resultsRowSize`, `resultsTabs`). */
  readonly settings?: ExternalStore<{ readonly values: SettingsValues }>
  readonly quickInput?: ExternalStore<{ readonly visible: boolean }>
  /** The active workspace (`activeWorkspace`, `ssisStudioEnabled`). */
  readonly workspace?: ExternalStore<WorkspaceSnapshot>
  /** SSIS Studio local workspace state (`ssisSolutionOpen`, `ssisWorkspaceTrusted`, `hasDirty`). */
  readonly ssisStudio?: ExternalStore<{ readonly solutionOpen: boolean; readonly trusted: boolean; readonly hasDirty?: boolean }>
  /** SSIS Studio open document tabs (`hasActiveDocument`, `anyDocumentDirty`, `multipleDocuments`, `documentBusy` in SSIS). */
  readonly ssisDocuments?: ExternalStore<{ readonly documents: readonly { readonly id: string; readonly dirty: boolean }[]; readonly activeId: string; readonly busy: boolean }>
  /** SSIS Studio editor groups (`multipleEditorGroups`, `activeDocumentPopout` in SSIS). */
  readonly ssisEditorGroups?: ExternalStore<EditorGroupSnapshot>
  /** SSIS Studio outer dock pane visibility (`ssisSolutionExplorerVisible`, `ssisVariablesVisible`, `ssisSearchVisible`, `ssisPropertiesVisible`, `ssisColumnLineageVisible`). */
  readonly ssisPanes?: ExternalStore<Readonly<Record<string, boolean>>>
  readonly output?: Pick<QueryOutputService, 'get' | 'subscribe' | 'getSnapshot'>
  /** The shell's layout options (`panelTabsVisible`). */
  readonly shell?: ExternalStore<ShellOptions>
  readonly explorer?: ExternalStore<ExplorerContextState>
  readonly results?: ExternalStore<Readonly<Record<string, true>>>
  /** The tabs with a result set a grid can show (`hasResultSets`). */
  readonly resultSets?: ExternalStore<Readonly<Record<string, true>>>
  /** The tabs with two or more results or comparisons (`multipleResults`). */
  readonly resultsSteppable?: ExternalStore<Readonly<Record<string, true>>>
  /** The tabs whose focused results grid is drawn transposed (`resultsGridTransposed`). */
  readonly resultsTurned?: ExternalStore<Readonly<Record<string, unknown>>>
  /** The tabs whose focused results grid is a comparison (`resultsGridComparison`, `comparisonInputsOpen`). */
  readonly resultsComparing?: ExternalStore<Readonly<Record<string, { readonly inputsOpen: boolean }>>>
  /** The state of each tab's focused comparison (`comparisonExactText`, `comparisonOneRow`, `comparisonChangesOnly`,
   *  `comparisonRowHasPartner`). */
  readonly comparisonToggles?: ExternalStore<Readonly<Record<string, { readonly exact: boolean; readonly oneRow: boolean; readonly changesOnly: boolean; readonly partner?: boolean }>>>
  /** Whether a Script As request is running (`scriptingRunning`). */
  readonly scripting?: ExternalStore<boolean>
  readonly bookmarks?: ExternalStore<BookmarkSnapshot>
  /** Insert or overtype (`editorOvertype`). */
  readonly inputMode?: ExternalStore<InputModeSnapshot>
  /** File › Recent Files (`hasRecentFiles`). */
  readonly recentFiles?: ExternalStore<readonly RecentFile[]>
  /** What AutoRecover offers (`hasRecoveryFiles`). */
  readonly recovery?: ExternalStore<RecoverySnapshot>
  /** The table designers' keys. */
  readonly designer?: ExternalStore<DesignerContextState>
  /** The Database Properties documents' keys. */
  readonly properties?: ExternalStore<PropertiesContextState>
  /** The Table Properties documents' keys. */
  readonly tableProperties?: ExternalStore<PropertiesContextState>
  readonly newDatabase?: ExternalStore<NewDatabaseContextState>
  /** The Restore Database documents' keys. */
  readonly restore?: ExternalStore<RestoreContextState>
  /** The toasts (`hasNotifications`). */
  readonly notifications?: ExternalStore<NotificationSnapshot>
  /** Help › Check for Updates (`updateBusy`, `updateAvailable`, `updateReady`). */
  readonly updates?: ExternalStore<UpdateState>
  /** The Activity Monitors' keys. */
  readonly activity?: ExternalStore<ActivityContextState>
  /** The Integration Services Operations documents' keys. */
  readonly ssis?: ExternalStore<SsisOperationsContextState>
  /** Live SSIS explorer status store, driving `ssisPackageRunning`. */
  readonly ssisExplorer?: ExternalStore<unknown>
  /** Whether the currently selected Object Explorer package has a running execution. */
  readonly ssisPackageRunning?: () => boolean
  /** The Job History documents' keys. */
  readonly jobHistory?: ExternalStore<JobHistoryContextState>
  /** Each BigQuery tab's cost-threshold prompt state (`activeTabCostPrompt`). */
  readonly tabCostPrompts?: ExternalStore<Readonly<Record<string, TabCostPrompt>>>
  /** The editor groups (`multipleEditorGroups`). */
  readonly editorGroups?: ExternalStore<EditorGroupSnapshot>
  /** Live Reconnect All availability (`hasReconnectableConnection`). */
  readonly startupReconnect?: ExternalStore<boolean>
  readonly editor?: () => FocusEditor<Element> | readonly FocusEditor<Element>[] | undefined
  readonly editors?: () => readonly FocusEditor<Element>[]
  readonly activeElement?: () => Element | null
  readonly windows?: Pick<WindowRegistry, 'main' | 'active' | 'activeElement' | 'workspaceOf' | 'onDidChangeActive' | 'hasMainWorkspace'>
}

function contextKeysEqual(a: ContextKeys, b: ContextKeys): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i] as keyof ContextKeys
    if (!(key in b) || a[key] !== b[key]) return false
  }
  return true
}

/**
 * Context keys computed on read from service snapshots (and, for `get`, from the focused element), so nothing mirrored
 * can go stale. Listeners hear state changes, never focus changes.
 */
export class ContextKeyService implements Disposable {
  private listeners = new Set<() => void>()
  /** Listeners of the computed keys, by the workspace whose keys they hear (`undefined`: the active window's). */
  private readonly keyListeners = new Map<WorkspaceId | undefined, { readonly listeners: Set<() => void>; last: ContextKeys }>()
  /** By workspace and, for keys asked for another document than the active one, that document. */
  private readonly caches = new Map<string, { readonly inputs: readonly unknown[]; readonly keys: ContextKeys }>()
  private readonly unsubscribe: (() => void)[]
  constructor(private readonly options: ContextKeyOptions) {
    const registry = options.windows ?? windows
    const activeSub = registry.onDidChangeActive(() => this.changed())
    this.unsubscribe = [
      () => activeSub.dispose(),
      ...[options.documents, options.queries, options.connections, options.backend, options.editorOptions, options.quickInput, options.workspace, options.ssisStudio, options.ssisDocuments, options.ssisEditorGroups, options.ssisPanes, options.output, options.explorer, options.results, options.resultSets, options.resultsSteppable, options.resultsTurned, options.resultsComparing, options.scripting, options.bookmarks, options.inputMode, options.recentFiles, options.recovery, options.designer, options.shell, options.properties, options.tableProperties, options.newDatabase, options.restore, options.notifications, options.updates, options.activity, options.ssis, options.ssisExplorer, options.jobHistory, options.tabCostPrompts, options.editorGroups, options.settings, options.comparisonToggles, options.startupReconnect].flatMap(store => store ? [store.subscribe(() => this.changed())] : [])
    ]
  }
  private resolveWorkspace(workspaceOverride?: WorkspaceId): WorkspaceId {
    if (workspaceOverride) return workspaceOverride
    const registry = this.options.windows ?? windows
    const active = registry.active()
    if (active && active !== registry.main) return registry.workspaceOf(active)
    return this.options.workspace?.getSnapshot().active ?? (registry.hasMainWorkspace() ? registry.workspaceOf(registry.main) : 'sql')
  }
  private inputs(focus?: FocusFacts, workspaceOverride?: WorkspaceId, documents = this.options.documents.getSnapshot()): ContextInputs {
    const { options } = this, editor = options.editorOptions.getSnapshot(), workspace = options.workspace?.getSnapshot(), ssisStudio = options.ssisStudio?.getSnapshot()
    const effectiveWorkspace = this.resolveWorkspace(workspaceOverride)
    return {
      platform: options.platform, focus, documents, queries: options.queries.getSnapshot(), connections: options.connections.getSnapshot(),
      quickInputVisible: !!options.quickInput?.getSnapshot().visible, activeWorkspace: effectiveWorkspace, ssisStudioEnabled: workspace?.ssisEnabled ?? options.settings?.getSnapshot().values['ssisStudio.enabled'] ?? true, ssisSolutionOpen: !!ssisStudio?.solutionOpen, ssisWorkspaceTrusted: !!ssisStudio?.trusted, ssisDocuments: options.ssisDocuments?.getSnapshot(), ssisEditorGroups: options.ssisEditorGroups?.getSnapshot(), ssisHasDirtyDocuments: !!ssisStudio?.hasDirty, wordWrap: editor.wordWrap, whitespace: editor.whitespace, lineNumbers: editor.lineNumbers, resultsWhitespace: options.settings?.getSnapshot().values['queryResults.grid.whitespace'], resultsSortText: options.settings?.getSnapshot().values['queryResults.grid.sortText'], resultsCellPreview: options.settings?.getSnapshot().values['queryResults.grid.cellPreview'], resultsCellPreviewPosition: options.settings?.getSnapshot().values['queryResults.grid.cellPreviewPosition'], resultsColumnProfile: options.settings?.getSnapshot().values['queryResults.grid.columnProfile'], resultsProfileSelectedOnly: options.settings?.getSnapshot().values['queryResults.grid.columnProfileSelectedOnly'], resultsProfilePosition: options.settings?.getSnapshot().values['queryResults.grid.columnProfilePosition'], resultsRowSize: options.settings?.getSnapshot().values['queryResults.grid.rowSize'], resultsLayout: options.settings?.getSnapshot().values['queryResults.grid.layout'], bookmarks: options.bookmarks?.getSnapshot().counts, backendStatus: options.backend.getSnapshot().state.status,
      output: options.output, panelTabs: options.shell?.getSnapshot().panelTabs, ssisPanes: options.ssisPanes?.getSnapshot(), explorer: options.explorer?.getSnapshot(), results: options.results?.getSnapshot(), resultSets: options.resultSets?.getSnapshot(), resultsSteppable: options.resultsSteppable?.getSnapshot(), resultsTurned: options.resultsTurned?.getSnapshot(), resultsComparing: options.resultsComparing?.getSnapshot(), comparisonToggles: options.comparisonToggles?.getSnapshot(), scriptingRunning: options.scripting?.getSnapshot(),
      overtype: options.inputMode?.getSnapshot().mode === 'overtype', recentFiles: !!options.recentFiles?.getSnapshot().length,
      recoveryFiles: !!options.recovery?.getSnapshot().entries.length, designer: options.designer?.getSnapshot(), properties: options.properties?.getSnapshot(), tableProperties: options.tableProperties?.getSnapshot(), newDatabase: options.newDatabase?.getSnapshot(), restore: options.restore?.getSnapshot(),
      notifications: !!options.notifications && options.notifications.getSnapshot().visible.length > 0, update: options.updates?.getSnapshot(), activity: options.activity?.getSnapshot(), ssis: options.ssis?.getSnapshot(), ssisPackageRunning: options.ssisPackageRunning?.() ?? false, jobHistory: options.jobHistory?.getSnapshot(), tabCostPrompts: options.tabCostPrompts?.getSnapshot(), editorGroups: options.editorGroups?.getSnapshot(), canReconnectAll: options.startupReconnect?.getSnapshot()
    }
  }
  /** Static and state keys, for enablement: focus keys are false or ''. Cached per effective workspace until a snapshot changes.
   *  With `documentId`, an open document, the keys are as if that one were active (`CommandArgs.judgedBy`). */
  getState(workspaceOverride?: WorkspaceId, documentId?: string): ContextKeys {
    const { options } = this, snapshot = options.documents.getSnapshot()
    const other = documentId !== undefined && documentId !== snapshot.activeId && snapshot.documents.some(document => document.id === documentId) ? documentId : undefined
    const effectiveWorkspace = this.resolveWorkspace(workspaceOverride)
    const inputs = [effectiveWorkspace, options.documents.getSnapshot(), options.queries.getSnapshot(), options.connections.getSnapshot(), options.backend.getSnapshot(), options.editorOptions.getSnapshot(), options.quickInput?.getSnapshot(), options.workspace?.getSnapshot(), options.ssisStudio?.getSnapshot(), options.ssisDocuments?.getSnapshot(), options.ssisEditorGroups?.getSnapshot(), options.ssisPanes?.getSnapshot(), options.output?.getSnapshot(), options.explorer?.getSnapshot(), options.results?.getSnapshot(), options.resultSets?.getSnapshot(), options.resultsSteppable?.getSnapshot(), options.resultsTurned?.getSnapshot(), options.resultsComparing?.getSnapshot(), options.scripting?.getSnapshot(), options.bookmarks?.getSnapshot(), options.inputMode?.getSnapshot(), options.recentFiles?.getSnapshot(), options.recovery?.getSnapshot(), options.designer?.getSnapshot(), options.shell?.getSnapshot(), options.properties?.getSnapshot(), options.tableProperties?.getSnapshot(), options.newDatabase?.getSnapshot(), options.restore?.getSnapshot(), options.notifications?.getSnapshot(), options.updates?.getSnapshot(), options.activity?.getSnapshot(), options.ssis?.getSnapshot(), options.ssisExplorer?.getSnapshot(), options.ssisPackageRunning?.() ?? false, options.jobHistory?.getSnapshot(), options.tabCostPrompts?.getSnapshot(), options.editorGroups?.getSnapshot(), options.settings?.getSnapshot(), options.comparisonToggles?.getSnapshot(), options.startupReconnect?.getSnapshot()]
    const cacheKey = other === undefined ? effectiveWorkspace : `${effectiveWorkspace} ${other}`
    const cached = this.caches.get(cacheKey)
    if (cached?.inputs.every((value, index) => value === inputs[index])) return cached.keys
    const keys = computeContextKeys(this.inputs(undefined, effectiveWorkspace, other === undefined ? snapshot : { ...snapshot, activeId: other }))
    const stable = cached && contextKeysEqual(cached.keys, keys) ? cached.keys : keys
    if (other !== undefined && !cached) for (const key of this.caches.keys()) {
      const [, id] = key.split(' ')
      if (id !== undefined && !snapshot.documents.some(document => document.id === id)) this.caches.delete(key)
    }
    this.caches.set(cacheKey, { inputs, keys: stable })
    return stable
  }
  /** Every key, focus included, for keybinding `when` clauses. */
  get(workspaceOverride?: WorkspaceId): ContextKeys {
    // The focused element of the window the user is in (a popout's, when one has focus).
    const element = this.options.activeElement ? this.options.activeElement() : typeof document === 'undefined' ? null : (this.options.windows ?? windows).activeElement()
    return computeContextKeys(this.inputs(focusFacts(element, this.options.editors ? this.options.editors() : this.options.editor?.()), workspaceOverride))
  }
  private changed(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
    for (const [workspace, scope] of [...this.keyListeners]) {
      const next = this.getState(workspace)
      if (contextKeysEqual(scope.last, next)) continue
      scope.last = next
      for (const listener of [...scope.listeners]) {
        try { listener() } catch (error) { onUnexpectedError(error) }
      }
    }
  }
  /** Fires on any backing store emission (used by MenuStatePublisher for non-key command availability such as Reopen Closed Query). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /** Fires only when the computed `ContextKeys` actually change, avoiding fanout across command hooks on unrelated store updates.
   *  With `workspace`, those are that workspace's keys, whichever window is active. */
  subscribeKeys(listener: () => void, workspace?: WorkspaceId): () => void {
    let scope = this.keyListeners.get(workspace)
    if (!scope) this.keyListeners.set(workspace, scope = { listeners: new Set(), last: this.getState(workspace) })
    const { listeners } = scope
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size && this.keyListeners.get(workspace)?.listeners === listeners) this.keyListeners.delete(workspace)
    }
  }
  dispose(): void { this.unsubscribe.forEach(unsubscribe => unsubscribe()); this.listeners.clear(); this.keyListeners.clear(); this.caches.clear() }
}
