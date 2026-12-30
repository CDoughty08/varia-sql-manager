import type { CopyFormat, SqlDialect } from '../../../shared/contracts'
import type { ContextKeys, TargetKeys } from '../../../shared/commands/context-keys'
import type { ContextMenuId } from '../../../shared/commands/menus'
import { folderSpecs, kindSpecs, nodeStatuses } from '../../../shared/explorer/catalog.ts'
import type { ExplorerTarget } from '../../../shared/explorer/refs.ts'
import { isBigQueryPropertyKind } from '../../../shared/bigquery/objects'
import { isPeekKind } from '../../../shared/explorer/peek.ts'
import { isDependencyKind } from '../../../shared/explorer/dependencies.ts'
import { searchHitNames, type ObjectSearchHit } from '../../../shared/explorer/search.ts'
import { paneTitles, type PaneId } from '../../../shared/layouts'
import type { SsisPaneId } from '../../../shared/ssis-studio/layouts'
import type { WorkspaceId } from '../../../shared/workspace'
import { explorerNodeProvider } from '../../../shared/providers'
import { onUnexpectedError } from '../core/errors'
import type { CommandArgs } from '../core/types'
import { gridAnchor, gridSource, gridTarget } from '../grid/anchor'
import { messagesEditorOf } from '../results/messages-editor-registry'
import { turnableKinds } from '../results/ResultsService'

/**
 * The Object Explorer node a context menu is for, captured when it opened: what the node is (`ExplorerTarget`: its status,
 * a database's runtime state and its server's engine among it), its node id in `ExplorerService`, whether it is a server
 * whose connection was lost with its backend generation, whether it is a folder with a filter, and whether it is a folder
 * with names to copy (a fully loaded Columns folder).
 */
export interface ExplorerMenuNode extends ObjectMenuNode {
  readonly id: number
  readonly filtered?: boolean
  readonly insertable?: boolean
  readonly multiSelected?: boolean
  readonly sameEngineMultiple?: boolean
  readonly packageRunning?: boolean
  readonly pinnable?: boolean
  readonly pinned?: boolean
  readonly pinnedItem?: boolean
  readonly pinKey?: string
  readonly pinnedFolder?: boolean
  readonly connectionFolder?: boolean
  readonly connectionFolderId?: string
}
/** An object a menu is for, with or without a tree row: whether its server's connection was lost with its backend generation. */
export interface ObjectMenuNode extends ExplorerTarget { readonly lost: boolean }
/**
 * A Search Objects result, captured when its menu opened: the search and the hit's index in its result, the hit, whether it is
 * Object Explorer's own search (`pane`), the object as a menu node, and the selection keys it stands in for the tree's
 * (`selectionContextOf`), so Object Explorer's commands in its menu follow the result's kind, not the tree's selection.
 */
export interface SearchHitTarget {
  readonly kind: 'searchHit'
  readonly searchId: string
  readonly index: number
  readonly hit: ObjectSearchHit
  readonly pane: boolean
  readonly node: ObjectMenuNode
  readonly state: Partial<ContextKeys>
}
/** A text field's state when its menu opened: what Cut, Copy, Paste, Delete, Select All, Undo, and Redo can do. */
export interface InputTarget {
  readonly kind: 'input'
  readonly element: HTMLElement
  readonly readOnly: boolean
  readonly secret: boolean
  readonly hasSelection: boolean
  readonly empty: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
}
/**
 * Peek's Properties pane when its menu opened: the facts to copy as `Name<TAB>Value` lines, those whose text was selected in the
 * pane or else every shown fact, read then so Copy writes what the menu was opened on.
 */
export interface PeekPropertiesTarget { readonly kind: 'peekProperties'; readonly text: string }
/** An execution plan's operator outline when its menu opened: the operator a Copy writes (`copy`, none when none is selected). */
export interface PlanOutlineTarget { readonly kind: 'planOutline'; readonly copy?: (headers: boolean) => Promise<string> }
/**
 * An execution plan's Properties pane when its menu opened: the facts to copy, read then (those whose text was selected, else
 * the one right-clicked, else every fact shown), so Copy and Copy Value write what the menu was opened on.
 */
export interface PlanPropertiesTarget { readonly kind: 'planProperties'; readonly facts: readonly (readonly [name: string, value: string])[] }
export type OutputView = 'grid' | 'messages' | 'live'
/**
 * A Query Output view: the query's results grid for one result set (its cell selection lives in the grid's view state,
 * `ResultsService`), or Messages with the text selected in them when the menu opened. A live view's grid (an Activity
 * Monitor pane) is the same results grid with a live source: view `live`, whose commands act through `live`.
 */
export interface OutputTarget {
  readonly kind: 'output'
  readonly tabId: string
  readonly view: OutputView
  /** The execution the menu opened on, including Messages which has no grid entry. */
  readonly queryId?: string
  /** The grid's result, by its entry key (ResultsService): a `grid` view always has one, Messages and a live grid none. */
  readonly entry?: string
  /** The header or cell column captured when the menu opened (zero-based, without the row-number column). */
  readonly column?: number
  /** The cell's or row number's row captured with it (zero-based, a row of the result as the grid shows it now). */
  readonly row?: number
  /** Stable key of the local row when the menu opened, across sorting or a refresh. */
  readonly rowKey?: string
  /** Refuses commands after the entry came to show another stored result than the one the menu opened on. */
  readonly result?: { readonly generation: number; readonly resultId: number }
  /** The row order drawn when the menu opened, including a sort or filter. */
  readonly drawn?: ReturnType<typeof gridSource>
  /** The grid's result kind ('rows', 'diff', 'pivot'…), for the commands only some kinds offer. */
  readonly resultKind?: string
  /** The grid is drawn bare (Peek's rows): Pivot, Compare and the close commands are off for it. */
  readonly bare?: true
  /** The grid is drawn transposed: `column` and `row` are still the result's own. */
  readonly transposed?: boolean
  /** A comparison's grid whose inputs are both still open (`comparisonInputsOpen`). */
  readonly inputsOpen?: boolean
  /** On a comparison's row (a cell or its row number, or the active cell a keyboard menu opens below): whether that row has
   *  a possible match (`comparisonRowHasPartner`), once its change marker has loaded. */
  readonly rowHasPartner?: boolean
  readonly selectedText: string
  readonly element: HTMLElement
  /** A live grid's own commands (view `live`): its table is not a result set in ResultsService. */
  readonly live?: LiveOutput
}
/** What Query Output's commands do in a grid with its own source, a live grid (LiveGridPane) or a local grid (LocalGrid):
 *  its selection, sort, funnels, widths, copy and save. */
export interface LiveOutput {
  /** Its table sorts (a snapshot table, not a log that keeps arrival order). */
  readonly sortable: boolean
  /** Its source filters some columns by value (header funnels), so the Filter items show. */
  readonly filterable: boolean
  /** The grid has rows and columns to select, copy and save. */
  hasRows(): boolean
  /** Cells are selected. */
  hasSelection(): boolean
  activeColumn(): number | undefined
  columnName(column: number): string | undefined
  /** Whether a column sorts (never the tone column) or has a funnel (its source filters it). */
  canSort(column: number): boolean
  canFilter(column: number): boolean
  sorted(): boolean
  filtered(): boolean
  copy(headers: boolean, format?: CopyFormat, options?: { dialect?: SqlDialect; tableName?: string; distinct?: boolean }): void
  hasSingleColumnSelection?(): boolean
  selectAll(): void
  /** Sorts by the column, alone or (`add`) as a further key. */
  sort(column: number, descending: boolean, add: boolean): void
  clearSort(): void
  fitColumn(column: number): void
  filterColumn(column: number): void
  clearFilters(): void
  save(): void
  /** Whether Save Results As applies (a card's local grid has none); it does without this. */
  canSave?(): boolean
  /** Find in Results: the owner's filter box, when it has one. */
  canFind(): boolean
  find(): void
  /** What the grid's rows are to their owner, with its actions on the active row (an Activity Monitor pane's sessions:
   *  Details and Kill Process); none for a grid whose rows have no actions. */
  readonly rows?: LiveRowActions
}
/** Details, Kill Process, View Live Plan and View Cached Plan on any session; Open Job and Stop Job (AG-16) on one that
 *  runs a SQL Server Agent job step; Add and Remove Reference on Project Properties' References. */
export type LiveRowAction = 'details' | 'kill' | 'openJob' | 'stopJob' | 'viewLivePlan' | 'viewCachedPlan' | 'addReference' | 'removeReference' | 'editVariableValue' | 'editVariableProperty' | 'deleteVariable'
/** An owner's actions on a live grid's active row; `can` reads what the owner knows now, so the menu and keys agree. */
export interface LiveRowActions {
  readonly kind: 'session' | 'ssisReference' | 'ssisVariable'
  key?(drawn: number): string | undefined
  can(action: LiveRowAction, key?: string): boolean
  run(action: LiveRowAction, key?: string): void
}
const liveOutputs = new WeakMap<Element, LiveOutput>()
/** A live or local grid's element (marked `data-output-view="live"`) and its commands, until the returned function runs. */
export function registerLiveOutput(element: Element, live: LiveOutput): () => void {
  liveOutputs.set(element, live)
  return () => { if (liveOutputs.get(element) === live) liveOutputs.delete(element) }
}
/** What a context menu was opened for. Renderer objects only: commands receive it as `CommandArgs.target`, and it never crosses IPC. */
export type MenuTarget =
  | { readonly kind: 'editor'; readonly tabId: string }
  /** Without a node, the empty area below the servers. */
  | { readonly kind: 'explorer'; readonly node?: ExplorerMenuNode }
  /** `popout` when the tab lives in a separate OS editor window; `workspace` scopes menu items and commands. */
  | { readonly kind: 'documentTab'; readonly tabId: string; readonly popout?: boolean; readonly workspace?: WorkspaceId }
  /** A table designer's grid; its commands act on the designer's selected columns. */
  | { readonly kind: 'tableDesigner'; readonly tabId: string }
  /** An Integration Services Operations grid; its commands act on the selected operation. */
  | { readonly kind: 'ssisOperations'; readonly tabId: string }
  /** A BigQuery Job History grid; its commands act on the selected job. */
  /** `row`: the grid row pressed, when it is not the active row (a right-click inside a multi-row selection keeps the
   *  selection) or its job is not read yet: the menu's row actions act on that row's job. `state`: what applies to that job,
   *  once it is read. */
  | { readonly kind: 'jobHistory'; readonly tabId: string; readonly row?: number; readonly state?: Partial<ContextKeys> }
  /** Job Activity Monitor's list (AG-10), or the Fleet monitor's (`fleet`); its commands act on the jobs selected there. */
  | { readonly kind: 'jobActivity'; readonly tabId: string; readonly fleet?: true }
  | OutputTarget
  /** A panel's tab or ⋯ button; `popout` when the panel is in a window of its own. */
  | { readonly kind: 'dockTab'; readonly pane: PaneId | SsisPaneId; readonly popout: boolean; readonly workspace?: WorkspaceId }
  /** Object Explorer's header ⋯ button: selected server actions, explorer tools, and panel docking actions. */
  | { readonly kind: 'explorerTools'; readonly pane: 'explorer'; readonly popout: boolean; readonly node?: ExplorerMenuNode }
  | SearchHitTarget
  | InputTarget
  /** The results toolbar's ⋯ button (More results tools): its items act on the toolbar's query, as its buttons do. */
  | { readonly kind: 'resultsTools'; readonly tabId: string; readonly bigQuery?: boolean; readonly queryId?: string; readonly entry?: CommandArgs['outputEntry']; readonly state?: CommandArgs['state'] }
  /** Peek's Properties pane: Copy writes `text`, the facts read when the menu opened (`PeekPropertiesTarget`). */
  | PeekPropertiesTarget
  | PlanOutlineTarget
  | PlanPropertiesTarget
  /** The column profile panel beside the results: Move to Left or Right, Selected Columns Only, and Close. */
  | { readonly kind: 'columnProfile'; readonly tabId: string }
  /** The cell preview panel beside the results: Move to Left or Right, and Close. */
  | { readonly kind: 'cellPreview'; readonly tabId: string }
  /** A step in a job document's Steps › Flow view (its node, or its item in the graph's accessible tree); its menu acts on that step. */
  | { readonly kind: 'agentStep'; readonly tabId: string; readonly key: string }
  /** A node in SSIS Studio's Solution Explorer tree (solution band, project row, folder, package, script, or sidecar). */
  | SsisExplorerTarget
  /** An item or background on an SSIS Studio Control Flow / Event Handlers canvas. */
  | SsisCanvasTarget

export interface SsisCanvasTarget {
  readonly kind: 'ssisCanvas'
  readonly packageId: string
  readonly scopeKey: string
  readonly targetKind: 'canvas' | 'task' | 'container' | 'constraint'
  readonly nodeId?: string
  readonly constraintId?: string
  readonly multiSelected?: boolean
  readonly disabled?: boolean
  readonly collapsed?: boolean
  readonly constraintValue?: 'Success' | 'Failure' | 'Completion'
  readonly constraintOr?: boolean
  readonly isDataFlow?: boolean
  readonly isScript?: boolean
}

export type SsisExplorerFolderKind = 'packages' | 'connections' | 'scripts' | 'layouts' | 'sharedScripts' | 'blueprints'

export interface SsisExplorerTarget {
  readonly kind: 'ssisExplorer'
  readonly nodeKind: 'solution' | 'project' | 'folder' | 'package' | 'param' | 'connection' | 'script' | 'sidecar' | 'blueprint' | 'favorite'
  readonly rootId: string
  readonly recentId?: string
  readonly folderKind?: SsisExplorerFolderKind
  readonly folderKey?: string
  readonly folderExpanded?: boolean
  readonly projectId?: string
  readonly packageId?: string
  /** Captured at menu open so Stop never follows a later run of the same package. */
  readonly packageRunId?: string
  readonly packageEntryPoint?: boolean
  readonly connectionId?: string
  readonly blueprintName?: string
  readonly relativePath?: string
  readonly projectState?: 'loaded' | 'unloaded' | 'locked' | 'error'
  readonly isStartup?: boolean
  readonly trusted?: boolean
  readonly favorite?: boolean
}

export const menuForTarget: Readonly<Record<MenuTarget['kind'], ContextMenuId>> = {
  editor: 'editor.context', explorer: 'explorer.context', explorerTools: 'explorer.tools', tableDesigner: 'tableDesigner.context', documentTab: 'documentTab.context', output: 'output.context', dockTab: 'dockTab.context', input: 'input.context',
  ssisOperations: 'ssis.operation.context', ssisExplorer: 'ssisExplorer.context', ssisCanvas: 'ssisCanvas.context', jobHistory: 'bigquery.jobs.context', searchHit: 'search.hit.context', resultsTools: 'output.tools', peekProperties: 'peek.properties.context',
  planOutline: 'plan.outline.context', planProperties: 'plan.properties.context', jobActivity: 'agent.jobs.context', agentStep: 'agent.steps.context', columnProfile: 'output.profile.context', cellPreview: 'output.preview.context'
}
/** Each context menu's accessible name. */
export const contextMenuLabels: Readonly<Record<ContextMenuId, string>> = {
  'editor.context': paneTitles.editor, 'explorer.context': paneTitles.explorer, 'explorer.tools': 'Object Explorer menu', 'tableDesigner.context': 'Table Designer', 'documentTab.context': 'Query tab', 'output.context': 'Query output',
  'dockTab.context': 'Panel tab', 'input.context': 'Text field', 'ssis.operation.context': 'Integration Services Operations', 'ssisExplorer.context': 'SSIS Solution Explorer', 'ssisCanvas.context': 'SSIS Control Flow canvas', 'bigquery.jobs.context': 'Job History',
  'search.hit.context': 'Search result', 'output.tools': 'More results tools', 'peek.properties.context': 'Peek properties',
  'plan.outline.context': 'Plan outline', 'plan.properties.context': 'Plan properties', 'agent.jobs.context': 'Job Activity Monitor', 'agent.steps.context': 'Step actions', 'output.profile.context': 'Column profile', 'output.preview.context': 'Cell preview'
}
/** Accessible name for `menu`, workspace-aware for shared document tabs. */
export function contextMenuLabel(menu: ContextMenuId, target?: MenuTarget): string {
  if (menu === 'documentTab.context' && target?.kind === 'documentTab' && target.workspace === 'ssis') return 'Document tab'
  if (target?.kind === 'jobActivity' && target.fleet) return 'Fleet Job Activity Monitor'
  return contextMenuLabels[menu]
}

/** A folder whose objects Filter Settings can narrow (Tables, Views, Databases, Logins…). */
export const filterable = (node: Pick<ExplorerTarget, 'folder'> | undefined): boolean => !!node?.folder && !!folderSpecs[node.folder].filter?.length
/** The target keys placement `when` clauses read; each describes one kind of target and is '' or false for the others. */
export function targetKeys(target: MenuTarget | undefined): TargetKeys {
  return {
    explorerNode: target?.kind === 'explorer' ? target.node?.kind ?? 'background' : '',
    explorerServerLost: target?.kind === 'explorer' && !!target.node?.lost,
    explorerMultiSelected: target?.kind === 'explorer' && !!target.node?.multiSelected,
    explorerSameEngineMultiple: target?.kind === 'explorer' && !!target.node?.sameEngineMultiple,
    explorerFolder: target?.kind === 'explorer' && target.node?.kind === 'folder' ? target.node.folder ?? '' : '',
    explorerFolderFilterable: target?.kind === 'explorer' && filterable(target.node),
    explorerFolderFiltered: target?.kind === 'explorer' && !!target.node?.filtered,
    explorerFolderInsertable: target?.kind === 'explorer' && target.node?.kind === 'folder' && !!target.node.insertable,
    explorerNodeNameless: target?.kind === 'explorer' && !!target.node && target.node.kind !== 'folder' && target.node.kind !== 'server' && Object.hasOwn(kindSpecs, target.node.kind) && kindSpecs[target.node.kind as keyof typeof kindSpecs].insert === 'none',
    explorerNodePeekable: target?.kind === 'explorer' && !!target.node && target.node.kind !== 'folder' && (isPeekKind(target.node.kind) || isBigQueryPropertyKind(target.node.kind)),
    explorerNodeDependencies: target?.kind === 'explorer' && !!target.node && target.node.kind !== 'folder' && isDependencyKind(target.node.kind),
    explorerNodeStatus: target?.kind === 'explorer' && target.node?.status && (nodeStatuses as readonly string[]).includes(target.node.status) ? target.node.status : '',
    explorerPackageRunning: target?.kind === 'explorer' && !!target.node?.packageRunning,
    explorerServerEngine: target?.kind === 'explorer' ? target.node?.engine ?? '' : '',
    explorerServerLinux: target?.kind === 'explorer' && !!target.node?.linux,
    explorerProvider: target?.kind === 'explorer' ? explorerNodeProvider(target.node) : '',
    explorerBigQueryProjectRole: target?.kind === 'explorer' && target.node?.kind === 'bqProject' ? target.node.bigQueryProjectRole ?? '' : '',
    explorerNodePinnable: target?.kind === 'explorer' && !!target.node?.pinnable,
    explorerNodePinned: target?.kind === 'explorer' && !!target.node?.pinned,
    explorerPinnedFolder: target?.kind === 'explorer' && !!target.node?.pinnedFolder,
    explorerConnectionFolder: target?.kind === 'explorer' && !!target.node?.connectionFolder,
    outputView: target?.kind === 'output' ? target.view : '',
    outputGridTransposable: target?.kind === 'output' && target.view === 'grid' && turnableKinds.has(target.resultKind ?? ''),
    outputGridBare: target?.kind === 'output' && target.view === 'grid' && !!target.bare,
    outputToolsBigQuery: target?.kind === 'resultsTools' && !!target.bigQuery,
    outputGridHeader: target?.kind === 'output' && target.view === 'grid' && !target.bare && target.column !== undefined && target.row === undefined,
    outputGridComparison: target?.kind === 'output' && target.view === 'grid' && target.resultKind === 'diff',
    outputLiveSortable: target?.kind === 'output' && !!target.live?.sortable,
    outputLiveFilterable: target?.kind === 'output' && !!target.live?.filterable,
    outputLiveRows: target?.kind !== 'output' || (target.live?.rows?.kind === 'session' && target.column !== undefined && target.row === undefined)
      || (target.live?.rows?.kind === 'ssisVariable' && target.rowKey === undefined) ? '' : target.live?.rows?.kind ?? '',
    pane: target?.kind === 'dockTab' ? target.pane : '',
    panePopout: target?.kind === 'dockTab' && target.popout,
    explorerToolsLost: target?.kind === 'explorerTools' && !!target.node?.lost,
    explorerToolsPopout: target?.kind === 'explorerTools' && target.popout,
    documentTabPopout: target?.kind === 'documentTab' && !!target.popout,
    searchHitSchema: target?.kind === 'searchHit' && searchHitNames(target.hit.object).schema !== undefined,
    searchHitQualified: target?.kind === 'searchHit' && searchHitNames(target.hit.object).qualified !== undefined,
    searchHitBracketed: target?.kind === 'searchHit' && searchHitNames(target.hit.object).bracketed !== undefined,
    searchHitBigQuery: target?.kind === 'searchHit' && target.hit.object.project !== undefined,
    ssisNodeKind: target?.kind === 'ssisExplorer' ? target.nodeKind : '',
    ssisFolderKind: target?.kind === 'ssisExplorer' && target.nodeKind === 'folder' ? target.folderKind ?? '' : '',
    ssisFolderExpanded: target?.kind === 'ssisExplorer' && target.nodeKind === 'folder' && !!target.folderExpanded,
    ssisPackageEntryPoint: target?.kind === 'ssisExplorer' && target.nodeKind === 'package' && !!target.packageEntryPoint,
    ssisPackageHasRun: target?.kind === 'ssisExplorer' && target.nodeKind === 'package' && !!target.packageId && !!target.packageRunId,
    ssisPackageHasProject: target?.kind === 'ssisExplorer' && target.nodeKind === 'package' && !!target.projectId,
    ssisProjectState: target?.kind === 'ssisExplorer' ? target.projectState ?? '' : '',
    ssisProjectStartup: target?.kind === 'ssisExplorer' && !!target.isStartup,
    ssisProjectTrusted: target?.kind === 'ssisExplorer' && !!target.trusted,
    ssisSolutionFavorite: target?.kind === 'ssisExplorer' && !!target.favorite,
    ssisCanvasTargetKind: target?.kind === 'ssisCanvas' ? target.targetKind : '',
    ssisCanvasMultiSelected: target?.kind === 'ssisCanvas' && !!target.multiSelected,
    ssisCanvasNodeDisabled: target?.kind === 'ssisCanvas' && !!target.disabled,
    ssisCanvasContainerCollapsed: target?.kind === 'ssisCanvas' && !!target.collapsed,
    ssisCanvasConstraintOr: target?.kind === 'ssisCanvas' && !!target.constraintOr,
    ssisCanvasIsDataFlow: target?.kind === 'ssisCanvas' && !!target.isDataFlow,
    ssisCanvasTargetIsScript: target?.kind === 'ssisCanvas' && !!target.isScript
  }
}
/**
 * The arguments a context menu's commands run with: the target, the tab it is about, so the File commands act on that tab, and
 * the state keys the target stands in: a Search Objects result's for the selection's, and a results grid's own orientation
 * for the focused grid's (a Peek card's grid belongs to no query tab).
 */
export function argsFor(target: MenuTarget): CommandArgs {
  if (target.kind === 'columnProfile' || target.kind === 'cellPreview') return { tabId: target.tabId }
  // The toolbar’s menu captures its focused entry and check marks when opened.
  if (target.kind === 'resultsTools') return { tabId: target.tabId, outputQueryId: target.queryId, outputEntry: target.entry, state: target.state }
  const tabId = target.kind === 'editor' || target.kind === 'documentTab' || target.kind === 'output' || target.kind === 'tableDesigner' || target.kind === 'ssisOperations' || target.kind === 'jobHistory' || target.kind === 'jobActivity' || target.kind === 'agentStep' ? target.tabId : undefined
  // A Job History row not read yet (another than the active row, or one just made active): its job is read when an action runs, so every row action is offered
  // until the job is read, and each says why when it does not apply.
  if (target.kind === 'jobHistory' && target.row !== undefined) return { target, tabId: target.tabId, state: target.state ?? pressedJobKeys }
  const state = target.kind === 'searchHit' ? target.state
    : target.kind === 'explorer' && target.node?.kind === 'ssisPackage' ? { ssisPackageRunning: !!target.node.packageRunning }
    : target.kind === 'ssisCanvas' && target.targetKind === 'constraint' ? { ssisCanvasConstraintValue: target.constraintValue ?? ('' as const) }
    : target.kind === 'output' && target.view === 'grid'
    ? { resultsGridTransposed: !!target.transposed, resultsGridComparison: target.resultKind === 'diff', comparisonInputsOpen: target.resultKind === 'diff' && !!target.inputsOpen,
      // The menu's row: a clicked cell's or row number's, or the active cell's a keyboard menu opens below; else (a header's
      // menu, or a grid that names no row) the focused grid's active row.
      ...target.resultKind === 'diff' && target.row !== undefined ? { comparisonRowHasPartner: !!target.rowHasPartner } : {} }
    : undefined
  return { target, ...(tabId ? { tabId } : {}), ...(state ? { state } : {}) }
}
const pressedJobKeys = { jobHistoryJobSelected: true, jobHistoryCanOpenResults: true, jobHistoryCanReattach: true, jobHistoryCanViewPlan: true, jobHistoryCanOpenSql: true, jobHistoryCanRerun: true, jobHistoryCanCancel: true }
/** The Job History row a menu was opened on, when it is not the active row. */
/** The job step a Steps › Flow menu was opened for. */
export const agentStepOf = (args: CommandArgs | undefined): { readonly tabId: string; readonly key: string } | undefined => args?.target?.kind === 'agentStep' ? args.target : undefined
export const ssisExplorerOf = (args: CommandArgs | undefined): SsisExplorerTarget | undefined => args?.target?.kind === 'ssisExplorer' ? args.target : undefined
export const ssisCanvasOf = (args: CommandArgs | undefined): SsisCanvasTarget | undefined => args?.target?.kind === 'ssisCanvas' ? args.target : undefined
export const jobHistoryRowOf = (args: CommandArgs | undefined): number | undefined => args?.target?.kind === 'jobHistory' ? args.target.row : undefined
export const peekPropertiesOf = (args: CommandArgs | undefined): PeekPropertiesTarget | undefined => args?.target?.kind === 'peekProperties' ? args.target : undefined
export const planOutlineOf = (args: CommandArgs | undefined): PlanOutlineTarget | undefined => args?.target?.kind === 'planOutline' ? args.target : undefined
export const planPropertiesOf = (args: CommandArgs | undefined): PlanPropertiesTarget | undefined => args?.target?.kind === 'planProperties' ? args.target : undefined
export const inputOf = (args: CommandArgs | undefined): InputTarget | undefined => args?.target?.kind === 'input' ? args.target : undefined
/** The Object Explorer node a context menu was opened for; undefined for its empty area and for other targets. */
export const explorerNodeOf = (args: CommandArgs | undefined): ExplorerMenuNode | undefined =>
  args?.target?.kind === 'explorer' || args?.target?.kind === 'explorerTools' ? args.target.node : undefined
export const outputOf = (args: CommandArgs | undefined): OutputTarget | undefined => args?.target?.kind === 'output' ? args.target : undefined
export const searchHitOf = (args: CommandArgs | undefined): SearchHitTarget | undefined => args?.target?.kind === 'searchHit' ? args.target : undefined
/** The object a menu was opened for: an Object Explorer node, or a Search Objects result's object. */
export const objectNodeOf = (args: CommandArgs | undefined): ObjectMenuNode | undefined => explorerNodeOf(args) ?? searchHitOf(args)?.node

const textTypes: ReadonlySet<string> = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password'])
/**
 * The text field `element` is or is in: a text-like input, a text area, or editable content. The query editor's own
 * input element is not one: the editor has its own menu.
 */
export function editableText(element: Element): HTMLElement | undefined {
  if (element.closest('.native-edit-context, .inputarea')) return undefined
  if (element.tagName === 'TEXTAREA') return element as HTMLElement
  if (element.tagName === 'INPUT') return textTypes.has(((element as HTMLInputElement).type || 'text').toLowerCase()) ? element as HTMLElement : undefined
  return element.closest<HTMLElement>('[contenteditable]:not([contenteditable="false"])') ?? undefined
}
export const isEditableText = (element: Element): boolean => editableText(element) !== undefined
/** Where Chromium's Select All stays with the user's text: a text field, or the failure screen, whose page is all text. Elsewhere it highlights the whole window. */
export const selectsOwnText = (element: Element | null | undefined): boolean =>
  !!element && (isEditableText(element) || !!element.ownerDocument.querySelector('.shell-failure'))

/** Surfaces with a handler of their own for Select All's key: Monaco, a grid, a list that selects many, and what sends every key elsewhere (`data-takes-keys`). A grid's buttons are not the grid. */
export const handlesSelectAll = (element: Element | null | undefined): boolean =>
  !!element && (!!element.closest('.monaco-editor, [role="listbox"][aria-multiselectable="true"], [data-takes-keys]') || !!element.closest('.results-grid') && !element.closest('button'))

/** Whether the focused field can undo or redo; `document.queryCommandEnabled` in the app, true when unknown. */
export type CommandEnabled = (command: 'undo' | 'redo') => boolean
/** A text field's facts, read when its menu opens (after it has focus, so Undo and Redo describe it). */
export function inputTarget(element: HTMLElement, commandEnabled: CommandEnabled): InputTarget {
  const field = element as Partial<HTMLInputElement>, isField = element.tagName === 'INPUT' || element.tagName === 'TEXTAREA'
  const value = isField ? String(field.value ?? '') : element.textContent ?? ''
  let hasSelection = false
  try {
    hasSelection = isField && typeof field.selectionStart === 'number' ? field.selectionStart !== field.selectionEnd : !!element.ownerDocument?.getSelection()?.toString()
  } catch (error) { onUnexpectedError(error) }
  const enabled = (command: 'undo' | 'redo') => { try { return commandEnabled(command) } catch { return true } }
  return {
    kind: 'input', element, readOnly: isField ? !!field.readOnly || !!field.disabled : !element.isContentEditable, secret: isField && String(field.type).toLowerCase() === 'password',
    hasSelection, empty: value === '', canUndo: enabled('undo'), canRedo: enabled('redo')
  }
}

/**
 * Where a context menu was asked for: the target, the element the menu is for (its rect anchors keyboard menus), the
 * element that takes focus first (as in Windows Explorer), and the element marked `data-menu-target` while it is open.
 */
export interface TargetHit {
  readonly target: MenuTarget
  readonly element: Element
  readonly focus?: HTMLElement
  /** Focus callback for targets whose focus owner is not a plain HTMLElement (e.g., a Monaco editor pane). */
  readonly onFocus?: () => void
  readonly mark?: Element
  /** What a keyboard-opened menu opens below, when not `element`: the results grid's active cell. */
  readonly anchor?: Element
}
/** `element` is the registered element; `from` the one the menu was asked for on (the pressed or focused element inside it).
 *  Null shows no menu there; undefined leaves the menu to what is around it, or to the grid inside it. */
export type TargetProvider = (element: Element, from: Element) => MenuTarget | null | undefined
interface TargetRegistration {
  readonly provider: TargetProvider
  /** A composite widget keeps keyboard focus on its owner rather than an inner action button. */
  readonly focus?: () => HTMLElement | undefined
}
export interface MenuTargetOptions {
  /** The query editor containing `element` (or the bound editor), its container, query id, and optional focus callback. */
  readonly editor?: (element?: Element | null) => { readonly container: Element; readonly tabId: string; readonly focus?: () => void } | undefined
  readonly commandEnabled?: CommandEnabled
}

const focusable = 'button, [tabindex], input, textarea, [contenteditable]'
/** Parts of the query editor whose right-click shows no menu: scroll bars, the overview ruler, hovers, suggestions, and the find widget around its inputs. */
const editorChrome = '.scrollbar, .decorationsOverviewRuler, .contentWidgets, .overflowingContentWidgets, .overlayWidgets'
const commandEnabledFor = (element: Element): CommandEnabled => command => {
  const owner = element.ownerDocument
  return owner ? owner.queryCommandEnabled(command) : (typeof document === 'undefined' || document.queryCommandEnabled(command))
}
const outputViews: ReadonlySet<string> = new Set<OutputView>(['grid', 'messages', 'live'])

/** The text selected inside `element`, or '' when the selection is elsewhere or crosses its edge. */
export function selectedTextIn(element: Element): string {
  const selection = element.ownerDocument?.getSelection()
  if (!selection?.anchorNode || !selection.focusNode || !element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) return ''
  return selection.toString()
}
/** The result's row and column under `element`, as the grid there answers (grid/anchor.ts): a cell's both, a header's
 *  column, a row number's row. Where no GridView is registered, the column by ARIA index. */
function outputCell(element: Element, view: HTMLElement): { readonly row?: number; readonly column?: number; readonly partner?: boolean } {
  const grid = gridTarget(view, element)
  if (grid.registered) return grid.target ?? {}
  const column = outputColumn(element, view)
  return column === undefined ? {} : { column }
}
/** Grid columns count past the row-number column, which has ARIA index 1. */
function outputColumn(element: Element, view: HTMLElement): number | undefined {
  const cell = element.closest('[aria-colindex]'), value = cell?.getAttribute('aria-colindex')
  const column = value && /^\d+$/.test(value) ? Number(value) - 2 : -1
  return cell && view.contains(cell) && Number.isSafeInteger(column) && column >= 0 ? column : undefined
}
/** The Query Output view `element` is in: OutputPane marks each with its query, view, and result set. */
export function outputTarget(element: Element): OutputTarget | undefined {
  const view = element.closest<HTMLElement>('[data-output-view]')
  const kind = view?.getAttribute('data-output-view') ?? '', tabId = view?.getAttribute('data-tab-id') ?? '', entry = view?.getAttribute('data-result-entry') ?? ''
  if (view && kind === 'live') {
    // A live grid belongs to no query: its commands come with it.
    const live = liveOutputs.get(view), { row, column } = outputCell(element, view)
    return live ? { kind: 'output', tabId: '', view: 'live', selectedText: '', element: view, live, ...(column !== undefined ? { column } : {}), ...(row !== undefined ? { row } : {}) } : undefined
  }
  // A grid that does not say which entry it shows is no target: nothing could act on it.
  if (!view || !outputViews.has(kind) || !tabId || (kind === 'grid' && !entry)) return undefined
  const { row, column, partner }: { readonly row?: number; readonly column?: number; readonly partner?: boolean } = kind === 'grid' ? outputCell(element, view) : {}
  const generation = Number(view.getAttribute('data-result-generation')), resultId = Number(view.getAttribute('data-result-id'))
  const result = kind === 'grid' && Number.isSafeInteger(generation) && generation > 0 && Number.isSafeInteger(resultId) && resultId > 0 ? { generation, resultId } : undefined
  const resultKind = kind === 'grid' ? view.getAttribute('data-result-kind') ?? undefined : undefined
  const bare = kind === 'grid' && view.hasAttribute('data-result-bare')
  const transposed = kind === 'grid' && view.getAttribute('data-orientation') === 'transposed'
  const inputsOpen = kind === 'grid' && view.getAttribute('data-comparison-inputs') === 'open'
  const inMessagesEditor = kind === 'messages' && !!element.closest('[data-messages-editor]')
  const messagesSelected = inMessagesEditor ? messagesEditorOf(view)?.selectedText() : undefined
  const queryId = view.closest('[data-output-panel]')?.getAttribute('data-query-id')
  return { kind: 'output', tabId, view: kind as OutputView, ...queryId ? { queryId } : {}, ...(kind === 'grid' ? { entry, drawn: gridSource(view) } : {}), selectedText: kind === 'grid' ? '' : (messagesSelected ?? selectedTextIn(view)), element: view,
    ...(column !== undefined ? { column } : {}), ...(row !== undefined ? { row } : {}), ...(result ? { result } : {}), ...(resultKind ? { resultKind } : {}), ...(transposed ? { transposed } : {}), ...(inputsOpen ? { inputsOpen } : {}), ...(partner ? { rowHasPartner: true } : {}), ...(bare ? { bare: true as const } : {}) }
}

/** Whether `element` is a column's header in a live grid: a menu there is about the column (Sort, Fit), whatever menu its rows have. */
export function onGridHeader(element: Element): boolean {
  const target = outputTarget(element)
  return target?.view === 'live' && target.column !== undefined && target.row === undefined
}

/**
 * Finds what a context menu is for. Components register elements with a provider (`useMenuTarget`); the query editor,
 * Dockview's tab elements, and Query Output's views are resolved here. `targetFor` returns a hit to open its menu, null
 * to show no menu even where an outer element has one (the palette's input, the editor's scroll bars), and undefined
 * where nothing has a menu. Providers run at event time, so a target is never stale.
 */
export class MenuTargetService {
  private readonly providers = new WeakMap<Element, TargetRegistration>()
  private readonly revealers = new WeakMap<Element, (item: Element) => void>()
  constructor(private readonly options: MenuTargetOptions = {}) {}

  register(element: Element, provider: TargetProvider, focus?: () => HTMLElement | undefined): void { this.providers.set(element, { provider, ...focus ? { focus } : {} }) }
  /** A widget with its own layout reveals its active descendant before the menu measures it. */
  registerReveal(widget: Element, reveal: (item: Element) => void): () => void {
    this.revealers.set(widget, reveal)
    return () => { this.revealers.delete(widget) }
  }
  reveal(widget: Element, item: Element): boolean {
    const reveal = this.revealers.get(widget)
    if (!reveal) return false
    reveal(item)
    return true
  }
  /** Reads a text field's facts again, once it has focus. */
  refresh(target: MenuTarget): MenuTarget { return target.kind === 'input' ? inputTarget(target.element, this.options.commandEnabled ?? commandEnabledFor(target.element)) : target }

  targetFor(element: Element | null): TargetHit | null | undefined {
    // A keyboard event's target can be the document itself, which has no menu.
    if (typeof element?.closest !== 'function') return undefined
    try {
      if (element.closest('.quick-input')) return null
      const field = editableText(element)
      // Outlined while its menu is open: focus is in the menu, and Chromium hides an unfocused field's selection.
      if (field) return { target: inputTarget(field, this.options.commandEnabled ?? commandEnabledFor(field)), element: field, focus: field, mark: field }
      for (let node: Element | null = element; node; node = node.parentElement) {
        const registration = this.providers.get(node)
        const hit = registration && this.hit(registration, node, element)
        if (hit !== undefined) return hit
      }
      const editor = this.options.editor?.(element)
      if (editor?.container.contains(element)) return element.closest(editorChrome) || !editor.tabId ? null : { target: { kind: 'editor', tabId: editor.tabId }, element: editor.container, ...editor.focus ? { onFocus: editor.focus } : {} }
      // Dockview's focusable tab element wraps the panel's own tab content (a workspace pane's, or a document's), which
      // registers the target.
      const tab = element.closest('.dv-tab')?.querySelector('[data-pane-tab], [data-tab-id]')
      const registration = tab && this.providers.get(tab)
      if (registration) return this.hit(registration, tab, element)
      return this.outputHit(element)
    } catch (error) { onUnexpectedError(error); return undefined }
  }
  /**
   * The Query Output view `element` is in, whatever an outer element's menu: an owner's own menu around a grid (Job Activity
   * Monitor's row menu) replaces Query Output's menu, not its keys, which find their grid here.
   */
  outputFor(element: Element | null): OutputTarget | undefined {
    if (typeof element?.closest !== 'function') return undefined
    try {
      const target = this.outputHit(element)?.target
      return target?.kind === 'output' ? target : undefined
    } catch (error) { onUnexpectedError(error); return undefined }
  }

  private outputHit(element: Element): TargetHit | null | undefined {
    const output = outputTarget(element)
    if (!output) return undefined
    if (output.view === 'messages' && element.closest(editorChrome)) return null
    const jobDock = output.view === 'messages' ? element.closest('.messages-job-dock') : null
    const messagesEditor = output.view === 'messages' && element.closest('[data-messages-editor]') ? messagesEditorOf(output.element) : undefined
    // Keyboard menus open below the grid's active cell, else its first cell.
    const anchor = output.view !== 'messages' ? gridAnchor(output.element) ?? output.element.querySelector('.rg-c.is-act') ?? output.element.querySelector('.rg-c') ?? undefined : undefined
    // Without a clicked column the menu is for the anchor's cell: its column, and its row with whether that row has a
    // possible match, unless a row number was clicked (which keeps its own row and match).
    const cell = output.column === undefined && anchor ? outputCell(anchor, output.element) : undefined
    const column = cell?.column, row = output.row === undefined ? cell?.row : undefined
    const target = column === undefined && row === undefined ? output
      : { ...output, ...(column !== undefined ? { column } : {}), ...(row !== undefined ? { row, ...(cell?.partner ? { rowHasPartner: true } : {}) } : {}) }
    const dockFocus = jobDock ? element.closest<HTMLElement>(focusable) ?? undefined : undefined
    const focusTarget = messagesEditor
      ? { onFocus: () => messagesEditor.focus() }
      : jobDock
        ? (dockFocus && jobDock.contains(dockFocus) ? { focus: dockFocus } : {})
        : { focus: output.element }
    // Only the grid itself needs the keyboard anchor. The corner and blank space are not variable rows.
    const drawn = element === output.element ? target.row : output.row
    const rowKey = drawn === undefined ? undefined : target.live?.rows?.key?.(drawn)
    return { target: rowKey === undefined ? target : { ...target, rowKey }, element: output.element, ...focusTarget, ...(anchor ? { anchor } : {}) }
  }

  private hit({ provider, focus: registeredFocus }: TargetRegistration, registered: Element, from: Element): TargetHit | null | undefined {
    const target = provider(registered, from)
    if (!target) return target
    const tab = registered.closest<HTMLElement>('.dv-tab') ?? undefined
    // The focusable part that was clicked (a tab's button), else the registered element or the Dockview tab around it.
    const inner = from.closest<HTMLElement>(focusable)
    const focus = registeredFocus?.() ?? (inner && registered.contains(inner) ? inner : registered.matches(focusable) ? registered as HTMLElement : tab)
    // An owner's menu around a grid (a job list's) opens from the keyboard where the grid's own would, not below the whole list.
    const grid = from.closest('[role="grid"]'), anchor = grid && registered.contains(grid) ? gridAnchor(grid) : undefined
    return { target, element: tab ?? registered, mark: tab ?? registered, ...(focus ? { focus } : {}), ...(anchor ? { anchor } : {}) }
  }
}
