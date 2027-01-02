import type { ExplorerNode as WireNode, VariaApi } from '../../../shared/contracts'
import { cloudEngineEditions, explorerLimits, filterProperties, folderFilterFor, folderSpecs, kindSpecs, nodeStatuses, parentKinds, serverEngineOf, systemFolderIds, type FolderId, type FilterProperty, type NodeKind, type NodeStatus, type ServerEngine } from '../../../shared/explorer/catalog.ts'
import { displayText, insertTextFor, refKey, renamedDatabaseKey, type DateFilter, type ExplorerFilter, type ExplorerNodeRef, type ExplorerTarget, type ObjectRef, type ParentRef } from '../../../shared/explorer/refs.ts'
import { bigQueryDefaultDatasetFor, isBigQueryPropertyKind } from '../../../shared/bigquery/objects'
import { bigQueryProjectSchema } from '../../../shared/connections'
import { connectionFolderMemberKey, groupConnectionsByFolder, type ConnectionFoldersState, type GroupedConnections } from '../../../shared/connection-folders.ts'
import { isPinnableObjectRef, pinObjectPathKey, serverTargetKey, type PinnedExplorerObject, type PinObjectInput } from '../../../shared/explorer/pins.ts'
import { isPeekKind } from '../../../shared/explorer/peek.ts'
import { explorerNodeProvider, type ProviderContext, type ProviderId } from '../../../shared/providers.ts'
import { isDependencyKind } from '../../../shared/explorer/dependencies.ts'
import { explorerFilterSchema } from '../../../shared/explorer/schema.ts'
import { currentDatabaseRuntime, liveJobStatus, type DatabaseRuntime, type DatabaseStatusRow } from '../../../shared/explorer/status.ts'
import { actionContextValues, actionMenuState, isAgentServiceAction, type ActionContextValues, type AgentServiceTarget } from '../../../shared/actions/catalog.ts'
import { scriptContextValues, scriptMenuState, type ScriptContextValues } from '../../../shared/scripting/catalog.ts'
import { ssisVerbContextValues, ssisVerbMenuState, type SsisVerbContextValues } from '../../../shared/ssis/catalog.ts'
import { onUnexpectedError } from '../core/errors'
import type { EventBus } from '../core/events'
import { requestFrame } from '../core/windows'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable, ExternalStore } from '../core/types'
import type { ExplorerMenuNode, ObjectMenuNode } from '../menus/targets'
import { serverNameParts, type ServerNameParts } from '../../../shared/server-name.ts'
import type { LiveConnection } from '../services/connections'
import { connectionLabels, type ConnectionLabel } from '../connection-labels'
import { ExplorerLoader, type ExplorerLimitValues, type LoaderLimits, type LoadOutcome, type LoadPriority, type LoadTask } from './loader'
import { emptyRows, flatten, rowIndex, rowKindOf, rowOwner, RowKind, siblingPlan, type NodeError, type NodeNote, type NodeTable, type TreeNode, type VisibleRows } from './tree-model'

export type { NodeNote, TreeNode } from './tree-model'
/** A sentence for the tree's live region; `id` changes with every announcement, so a repeated sentence is heard again. */
export interface Announcement { readonly text: string; readonly id: number; readonly immediate?: boolean }
/** A connected top-level server in the active multi-server selection, ordered by selection order. */
export interface MultiSelectedServerTarget {
  readonly rowId: number
  readonly connectionId: string
  readonly targetId?: string
  readonly provider: ProviderId
  readonly label: string
  readonly database: string
  readonly environment?: string
}
export interface ToggleMultiSelectResult {
  readonly changed: boolean
  readonly multiSelected: readonly number[]
  readonly notice?: string
}
export interface ExplorerSnapshot {
  readonly version: number
  readonly rows: VisibleRows
  /** A node id, or a synthetic row's (negative) id. */
  readonly selected?: number
  /** Connected top-level server row ids in multi-selection order; index 0 defines the locked engine. */
  readonly multiSelected: readonly number[]
  /** Locked engine of `multiSelected` (captured atomically with the snapshot to avoid tearing with deferred flushes). */
  readonly multiSelectProvider?: ProviderId
  /** True when at least two connected top-level servers share an engine and can be multi-selected. */
  readonly canMultiSelect: boolean
  /** Calm status notice when multi-select rejects an incompatible-engine server. */
  readonly multiSelectNotice?: string
  readonly announcement?: Announcement
  /** Changes when a selection made outside the tree asks it to scroll the selected row into view. */
  readonly reveal?: number
}
/** How fresh the listing that shows a row is: the node it is a child of (or itself, expanded), for the pane's footer. */
export interface ListingFreshness { readonly label: string; readonly updatedAt: number; readonly staleSince?: number; readonly serverName?: TreeNode['serverName'] }
/**
 * The Object Explorer context keys (state scope), from the selected node; the Script As keys come from `scriptMenuState`
 * the object action keys from `actionMenuState`, and the SSIS verb keys from `ssisVerbMenuState`.
 */
export interface ExplorerContextState extends ScriptContextValues, ActionContextValues, SsisVerbContextValues {
  readonly explorerHasSelection: boolean
  readonly explorerSelectionProvider: ProviderContext
  readonly explorerSelectionKind: '' | 'folder' | NodeKind
  readonly explorerSelectionFolder: '' | FolderId
  readonly explorerSelectionFilterable: boolean
  readonly explorerSelectionFiltered: boolean
  readonly explorerSelectionInsertable: boolean
  readonly explorerSelectionStatus: '' | NodeStatus
  readonly explorerSelectionServerEngine: '' | ServerEngine
  readonly explorerSelectionServerLinux: boolean
  readonly explorerSelectionPeekable: boolean
  readonly explorerSelectionDependencies: boolean
  readonly explorerLoading: boolean
  /** Group by Schema is on (`objectExplorer.groupBySchema`). */
  readonly explorerGroupBySchema: boolean
  /** Group Connections by Folder is on (`objectExplorer.groupConnectionsByFolder`). */
  readonly explorerGroupConnectionsByFolder: boolean
}
export const noExplorerContext: ExplorerContextState = {
  explorerHasSelection: false, explorerSelectionProvider: '', explorerSelectionKind: '', explorerSelectionFolder: '', explorerSelectionFilterable: false, explorerSelectionFiltered: false,
  explorerSelectionInsertable: false, explorerSelectionStatus: '', explorerSelectionServerEngine: '', explorerSelectionServerLinux: false, explorerSelectionPeekable: false, explorerSelectionDependencies: false, ...scriptContextValues(scriptMenuState(undefined)), ...actionContextValues(actionMenuState(undefined)), ...ssisVerbContextValues(ssisVerbMenuState(undefined)),
  explorerLoading: false, explorerGroupBySchema: false, explorerGroupConnectionsByFolder: false
}
/** The selection's keys, without the pane's own (loading, Group by Schema, Group Connections by Folder). */
export type SelectionContext = Omit<ExplorerContextState, 'explorerLoading' | 'explorerGroupBySchema' | 'explorerGroupConnectionsByFolder'>
/**
 * The selection keys for `target` as if it were selected: the tree's selection publishes them, and a Search Objects result's
 * menu stands them in for the selection's (`argsFor`), so its Select Top N Rows, Modify and Script as follow the result's kind.
 * What only a loaded row knows (a folder's filter, a Columns folder's loaded names) comes in `row`.
 */
export function selectionContextOf(target: ExplorerTarget | undefined, row: { readonly filtered?: boolean; readonly insertable?: boolean } = {}): SelectionContext {
  const folder = target?.folder ? folderSpecs[target.folder] : undefined
  return {
    explorerHasSelection: !!target,
    explorerSelectionProvider: explorerNodeProvider(target),
    explorerSelectionKind: target?.kind ?? '',
    explorerSelectionFolder: target?.folder ?? '',
    explorerSelectionFilterable: !!target && !!folder?.filter?.length,
    explorerSelectionFiltered: !!row.filtered,
    explorerSelectionInsertable: !!row.insertable,
    explorerSelectionStatus: target?.status && (nodeStatuses as readonly string[]).includes(target.status) ? target.status : '',
    explorerSelectionServerEngine: target?.engine ?? '',
    explorerSelectionServerLinux: !!target?.linux,
    explorerSelectionPeekable: !!target && target.kind !== 'folder' && (isPeekKind(target.kind) || isBigQueryPropertyKind(target.kind)),
    explorerSelectionDependencies: !!target && target.kind !== 'folder' && isDependencyKind(target.kind),
    ...scriptContextValues(scriptMenuState(target && { kind: target.kind, subtype: target.subtype, parentKind: target.ref.type === 'object' ? target.ref.object.parent?.kind : undefined })),
    ...actionContextValues(actionMenuState(target)),
    ...ssisVerbContextValues(ssisVerbMenuState(target?.kind))
  }
}
/** Structural equality for two folder filters, independent of property insertion order. */
function sameExplorerFilter(a: ExplorerFilter | undefined, b: ExplorerFilter | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  for (const property of filterProperties) {
    const left = a[property], right = b[property]
    if (left === right) continue
    if (!left || !right) return false
    if (left.op !== right.op || left.value !== right.value) return false
    if (property === 'created' && (left as DateFilter).value2 !== (right as DateFilter).value2) return false
  }
  return true
}
export type RefreshScope = 'server' | 'databases' | 'other'
export type ExplorerServiceLimits = LoaderLimits & ExplorerLimitValues<'pageSize' | 'folderCap' | 'nodeBudget' | 'siblingLoads' | 'filters' | 'loadingRowDelayMs' | 'deleteSlice'>
export interface ExplorerServiceOptions {
  readonly api: Pick<VariaApi, 'explorerChildren' | 'explorerCancel'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly events: Pick<EventBus, 'emit'>
  readonly timers?: Timers
  /** Runs once per tick: requestAnimationFrame in the app, synchronous in tests. */
  readonly schedule?: (callback: () => void) => void
  readonly newId?: () => string
  readonly limits?: Partial<ExplorerServiceLimits>
  /** The wall clock (epoch ms) a listing's freshness is stamped with. */
  readonly now?: () => number
  /** Whether Group by Schema is on (the `objectExplorer.groupBySchema` setting), and a signal when it may have changed. */
  readonly groupBySchema?: GroupBySchemaSource
  /** Varia runs on Windows: only there can the SQL Server Agent node's Start, Stop and Restart reach a Service Control Manager (AG-2). */
  readonly windowsClient?: boolean
  /** The connection workspace: the servers' saved order and expansion (`ConnectionTargetService`). */
  readonly targets?: ExplorerTargets
  /** Per-principal BigQuery Starred Projects (`BigQueryStarredService`), shown below each BigQuery server's billing project. */
  readonly bigQueryStarred?: BigQueryStarredSource
  /** Per-server pinned objects (`ExplorerPinsService`), rendered under each connected server as Pinned. */
  readonly pins?: ExplorerPinsSource
  /** User-named Connection Folders (`ConnectionFoldersService`), used when `groupConnectionsByFolder` is enabled. */
  readonly connectionFolders?: ConnectionFoldersSource
  /** Whether Group Connections by Folder is on (`objectExplorer.groupConnectionsByFolder`). */
  readonly groupConnectionsByFolder?: GroupBySchemaSource
  /** Optional callback invoked when multi-select rejects an incompatible-engine server. */
  readonly onMultiSelectNotice?: (message: string) => void
  /** Optional callback invoked when expanding a pinned object returns NOT_FOUND (kept non-destructively in the tree). */
  readonly onMissingPin?: (info: { readonly label: string; readonly serverKey: string; readonly pinKey: string }) => void
}
export interface ExplorerPinsSource {
  pinsFor(serverKey: string | undefined): readonly PinnedExplorerObject[]
  isPinned(serverKey: string | undefined, refOrKey: ObjectRef | string): boolean
  isCollapsed(serverKey: string | undefined): boolean
  setCollapsed?(serverKey: string, collapsed: boolean): void
  setCollapsedMany?(serverKeys: readonly string[], collapsed: boolean): void
  unpin?(serverKey: string, pinKey: string): boolean
  pruneDeletedObject?(serverKey: string, target: ObjectRef): number
  renameObject?(serverKey: string, oldRef: ObjectRef, newName: string): number
  subscribe(listener: () => void): () => void
}
export interface ConnectionFoldersSource {
  getSnapshot(): ConnectionFoldersState
  setCollapsed?(folderId: string, collapsed: boolean): void
  reorderConnection?(folderId: string, memberKey: string, toIndex: number, currentKeys?: readonly string[]): boolean
  /** The folder's saved connections by member key, open or not (`ConnectionFoldersService.savedMembers`). */
  savedMembers?(folderId: string): readonly string[]
  seekSaved?(closed: readonly string[], open: Iterable<string>): Promise<void>
  subscribe(listener: () => void): () => void
}
/** A BigQuery project row's role in Object Explorer. */
export type BigQueryProjectRole = 'billing' | 'starred' | 'session'
/** Tooltip/cue shown for unstarred session-only BigQuery projects. */
export const sessionProjectDetail = 'Shown for this session — star to keep in Object Explorer'
/** Maximum ephemeral session-only projects kept per BigQuery connection. */
const maxSessionProjectsPerConnection = 50
/** Project ids by name, then ordinally so the order is total. */
const compareProjectIds = (a: string, b: string): number => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0)
/** Per-principal starred BigQuery projects source (`BigQueryStarredService`). */
export interface BigQueryStarredSource {
  readonly loaded?: boolean
  isLoadedFor?(principalId: string | undefined): boolean
  starredFor(principalId: string | undefined): readonly string[]
  isStarred(principalId: string | undefined, project: string): boolean
  isConfirmedStarred?(principalId: string | undefined, project: string): boolean
  subscribe(listener: () => void): () => void
}
/** What the tree asks of the connection workspace, by target id. */
export interface ExplorerTargets {
  /** The last close's expanded nodes for a server the start restored (`[]`: all collapsed); undefined for one this run added. */
  savedExplorerExpansion(targetId: string): readonly string[] | undefined
  /** Puts the servers in this order; true when it changed. */
  reorder(targetIds: readonly string[]): boolean
}
/** A node's identity without its connection, as the workspace keeps expanded nodes across runs. */
export const expansionKey = (ref: ExplorerNodeRef): string => refKey('', ref)
/**
 * An expansion still being restored below a server or a regrouped database: the keys not yet found, the expanded rows whose
 * children may hold them, and the key of the row to select again (`found` once a page brought it).
 */
interface Restoring { readonly keys: Set<string>; readonly parents: Set<number>; select?: string; found?: number }
/** What a database showed under one arrangement (Group by Schema on or off) when the other took over. */
interface Place { readonly keys: readonly string[]; readonly select?: string }
export interface GroupBySchemaSource { get(): boolean; subscribe(listener: () => void): () => void }
/** Where a database's live runtime state comes from (ExplorerStatusService): a peek at its last sample, and a signal when
 *  the samples change. */
export interface DatabaseRuntimeSource {
  databaseRuntime(connectionId: string, database: string): { readonly at: number; readonly row: DatabaseStatusRow | undefined; readonly complete: boolean } | undefined
  /** The SQL Server Agent service's last sampled state and startup type (`explorer.agentService`), for the Agent node's verbs. */
  agentServiceOf?(connectionId: string): { readonly state?: number; readonly startup?: number; readonly clustered?: boolean } | undefined
  subscribe(listener: () => void): () => void
}
/** The long-run registry (LongRunService), for the Agent node's `busy` rule: a start, stop or restart of SQL Server Agent that runs in
 *  this window greys the other service verbs on its server, even after its dialog closes. */
export interface AgentLongRunSource {
  getSnapshot(): { readonly runs: readonly { readonly kind: string; readonly connectionId: string }[] }
  subscribe(listener: () => void): () => void
}

/** Each job row's live enabled state (AgentTreeLive, AG-12), for a job's Enable Job or Disable Job. */
export interface JobStatusSource {
  job(connectionId: string, jobId: string | undefined): { readonly enabled?: boolean; readonly enabledAt?: number } | undefined
  subscribe(listener: () => void): () => void
}

/**
 * How a first page replaces the children: `keep` reuses static folders (and their state); `reconcile` keeps every child
 * that is still there, by refKey, with its own children, expansion and selection.
 */
type PageMode = 'keep' | 'reconcile' | 'more'
type FirstMode = Exclude<PageMode, 'more'>
/** `deep`: a reconcile that reloads the expanded nodes below the node as well. */
interface Running { readonly task: LoadTask; readonly mode: PageMode; readonly deep: boolean }
/**
 * A reconcile whose folder pages on: its children are the rows this reconcile's pages brought, then the old rows no page
 * has brought back yet, which stay until the last page (or the folder cap) shows they are gone.
 */
interface Reconciling {
  /** The children before the reconcile, in order. Pages usually list them in the same order, so they are matched in turn. */
  readonly old: readonly TreeNode[]
  /** `old[next]` is the row the next page row is compared with first. */
  next: number
  /** Old rows before `old[next]` that no page row matched yet: they still wait. */
  readonly skipped: Set<TreeNode>
  /** Old rows from `old[next]` on that the index matched out of turn. */
  readonly takenAhead: Set<TreeNode>
  /** Built at the first row that is not a few rows on: the waiting rows by name (folders by folder id), matched by refKey. */
  index?: { readonly objects: Map<string, TreeNode | TreeNode[]>; readonly folders: Map<string, TreeNode> }
  /** This reconcile's rows so far: the children start with them, and the waiting old rows follow. */
  readonly rows: TreeNode[]
  added: number
  readonly deep: boolean
}
/** How far a folder's rows had got when a refresh began: put back if the refresh stops or fails. */
/** A reconcile still paging is held too: continuing its cursor must go on matching the rows it left waiting. */
interface HeldPaging { readonly cursor: string | undefined; readonly capped: boolean; readonly total: number | undefined; readonly reconciling: Reconciling | undefined }
/** What the service remembers about a node beyond what rows show; `listing` is a database's: how its rows are arranged, and the place left in the other arrangement. */
interface NodeState { pendingMode?: FirstMode; retryMode?: FirstMode; deep?: boolean; budgetExempt?: boolean; loadingTimer?: unknown; held?: HeldPaging; reconciling?: Reconciling; listing?: { grouped: boolean; readonly places: Map<boolean, Place> } }
/** What `reconcile` does besides reloading the node. */
/** A path from the server down to a node: each ref a child of the one before (the server itself is not a step). */
export type RevealPath = readonly ExplorerNodeRef[]
/** How a seek ended: the node it selected, or why it could not (`cancelled` when Stop, another seek, a collapse on its path or a reset ended it). */
export type SeekOutcome = { readonly ok: true; readonly nodeId: number } | { readonly ok: false; readonly message: string; readonly cancelled?: boolean }
interface Seeking { readonly connectionId: string; readonly paths: readonly { readonly steps: RevealPath; readonly keys: readonly string[] }[]; at: number; reason?: string; readonly resolve: (outcome: SeekOutcome) => void }

export interface ReconcileOptions {
  /** Selects (and reveals) the child with this identity once a page brings it; the node itself if none does. */
  readonly select?: ExplorerNodeRef
  /** Reloads the expanded nodes below too, and has collapsed ones reload when next expanded (Refresh does). */
  readonly deep?: boolean
  /**
   * A reconcile nobody asked for (a probe saw a change): it loads behind the user's own loads and emits no
   * `explorer.refreshed`, so the query bars' database lists are not reloaded for it.
   */
  readonly background?: boolean
}

const serverRef: ExplorerNodeRef = { type: 'object', object: { kind: 'server' } }
const numbers = new Intl.NumberFormat('en-US')
const count = (value: number) => numbers.format(value)
/** How many old rows past the next one a page row is looked for before the name index: a few dropped objects stay cheap. */
const reconcileLookahead = 16
const databaseFolders: ReadonlySet<string> = new Set<FolderId>(['databases', 'systemDatabases', 'databaseSnapshots'])
/** The object a node is, or the object a folder hangs below. */
const objectOf = (ref: ExplorerNodeRef): ObjectRef => ref.type === 'object' ? ref.object : ref.owner
/** Requests that say whether Group by Schema is on: a database's, and its own folders' (its Programmability folder lists
 *  only the subfolders of database-scoped objects while grouped). */
const groupable = (node: TreeNode): boolean => node.ref.type === 'object' ? node.ref.object.kind === 'database' : node.ref.owner.kind === 'database' && !!node.folder && folderSpecs[node.folder].owner === 'database'
const isParentKind = (kind: string): kind is ParentRef['kind'] => (parentKinds as readonly string[]).includes(kind)
const sameParent = (a: ParentRef, b: ObjectRef) => a.kind === b.kind && a.schema === b.schema && a.name === b.name

/** What a node is, and the server it is on: the engine and platform its connection's profile reported at connect. A database's
 *  runtime state is the one it has now (`runtime`: the listing's, or a newer live sample's). */
const targetOf = (node: TreeNode, connection: Pick<LiveConnection, 'engineEdition' | 'linux' | 'options'> | undefined, runtime: DatabaseRuntime | undefined, agent?: AgentServiceTarget): ExplorerTarget => ({
  connectionId: node.connectionId, ref: node.ref, kind: node.kind, ...(node.folder ? { folder: node.folder } : {}), ...(node.subtype ? { subtype: node.subtype } : {}), label: node.label,
  ...(node.status ? { status: node.status } : {}), ...(runtime ? { database: runtime } : {}), ...(node.listedAt !== undefined && node.database ? { listedAt: node.listedAt } : {}),
  engine: serverEngineOf(connection?.engineEdition), linux: !!connection?.linux, ...(connection?.options.provider === 'bigquery' ? { provider: 'bigquery' as const } : {}),
  ...(node.bigQueryProjectRole ? { bigQueryProjectRole: node.bigQueryProjectRole } : {}),
  ...(node.jobId !== undefined ? { jobId: node.jobId } : {}),
  ...(node.created !== undefined ? { created: node.created } : {}), ...(agent ? { agent } : {})
})
const bigQueryBillingOf = (connection: Pick<LiveConnection, 'options'> | undefined): string | undefined =>
  connection?.options.provider === 'bigquery' ? connection.options.project : undefined
const bigQueryPrincipalOf = (connection: Pick<LiveConnection, 'options' | 'principalId' | 'authentication'> | undefined): string | undefined => {
  if (!connection || connection.options.provider !== 'bigquery') return undefined
  if (connection.authentication?.principal.provider === 'bigquery') return connection.authentication.principal.principal
  return connection.principalId?.startsWith('bigquery:') ? connection.principalId : undefined
}

/** The server row's "(SQL Server 16.0.4135.4 - sa)", from the profile probed at connect, else the reported version. */
export function serverSublabel(connection: Pick<LiveConnection, 'serverVersion' | 'productVersion' | 'login'> & { readonly options?: { readonly provider?: string } }): string {
  if (connection.options?.provider === 'bigquery') return `(BigQuery${connection.login ? ' - ' + connection.login : ''})`
  return connection.productVersion ? `(SQL Server ${connection.productVersion}${connection.login ? ' - ' + connection.login : ''})` : connection.serverVersion ? `(SQL Server ${connection.serverVersion})` : '(SQL Server)'
}
const connectionAvailable = (connection: LiveConnection): boolean => !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected')
/** The name of a server without a custom name, in the parts its row shows apart; undefined for a custom name, which shows as given. */
const ownServerName = (connection: { readonly displayName?: string; readonly server?: string; readonly options?: { readonly provider?: string } }): ServerNameParts | undefined =>
  !connection.server || (connection.displayName && connection.displayName !== connection.server) ? undefined
    : connection.options?.provider === 'bigquery' ? { name: connection.server } : serverNameParts(connection.server)
/**
 * What the server band's second line shows: host (when an alias is set, else the domain the first line leaves out), major.minor
 * version, and login ("prod-sql-01 · 16.0 · sa", "corp.contoso.com · 16.0 · sa" or "16.0 · sa"). A Windows login loses its domain or machine ("CONTOSO\dba" shows as "dba"), which would otherwise fill
 * the narrow pane and look the same on every server; the name and tooltip keep it.
 */
export function serverBrief(connection: Pick<LiveConnection, 'serverVersion' | 'productVersion' | 'login'> & { readonly displayName?: string; readonly server?: string; readonly options?: { readonly provider?: string } }): string {
  const own = ownServerName(connection), host = own ? own.domain : connection.server
  if (connection.options?.provider === 'bigquery') return [host, 'BigQuery', connection.login].filter(Boolean).join(' · ')
  // "16.0.4135.4" from the profile, or "16.00.4135" as SqlClient reports it.
  const [major, minor] = (connection.productVersion || connection.serverVersion).split('.').map(part => /^\d+$/.test(part) ? String(Number(part)) : part)
  const version = minor === undefined ? major : `${major}.${minor}`
  const login = connection.productVersion ? connection.login?.slice(connection.login.lastIndexOf('\\') + 1) : undefined
  return [host, version, login].filter(Boolean).join(' · ')
}

/**
 * Object Explorer's model: a table of numbered nodes loaded page by page from `explorer.children`, flattened into rows
 * once per tick. Servers come from the connections; nothing loads until a node is expanded. Folders keep loading their
 * remaining pages in the background while expanded, up to 100,000 children; above 250,000 nodes the children of
 * collapsed nodes are evicted, least recently used first. A response for a node that was refreshed, filtered, evicted
 * or removed meanwhile is dropped by its generation.
 */
/** The System folders listed first in Databases, Tables, Views and Stored Procedures, which an auto-expand never walks into. */
const systemFolders: ReadonlySet<FolderId> = new Set<FolderId>(systemFolderIds)

export class ExplorerService extends SnapshotStore<ExplorerSnapshot> implements Disposable {
  private readonly connections: ExplorerServiceOptions['connections']
  private readonly events: ExplorerServiceOptions['events']
  private readonly timers: Timers
  private readonly schedule: (callback: () => void) => void
  private readonly limits: ExplorerServiceLimits
  private readonly loader: ExplorerLoader
  private readonly nodes = new Map<number, TreeNode>()
  /** Each connection's attached SQL Server Agent node, maintained on create/detach/remove so hits and misses are O(1). */
  private readonly agentNodes = new Map<string, number>()
  private readonly states = new Map<number, NodeState>()
  private roots: number[] = []
  private topRoots: number[] = []
  private readonly rootByConnection = new Map<string, number>()
  private readonly pinnedFolderByServer = new Map<number, number>()
  /** Attached pinned item nodes indexed by `${connectionId}\0${pinKey}` for O(1) canonical-to-pinned live metadata sync. */
  private readonly pinnedItemsByKey = new Map<string, TreeNode>()
  /** Attached canonical object nodes indexed by `${connectionId}\0${pinObjectPathKey}` for O(1) pinned-to-canonical lookup. */
  private readonly canonicalNodesByKey = new Map<string, TreeNode>()
  /** Last synced pin list and server key per server root so collapsed-only or other-server pin updates skip rebuilding. */
  private readonly lastSyncedPinsByServer = new Map<number, readonly PinnedExplorerObject[]>()
  private readonly lastSyncedServerKey = new Map<number, string | undefined>()
  private readonly connectionFolderNodes = new Map<string, number>()
  private readonly running = new Map<number, Running>()
  /**
   * Expanded nodes whose load an ancestor's collapse, refresh or filter change stopped: they resume when visible again
   * and no ancestor is loading its first page, and Stop marks them stopped.
   */
  private readonly stalled = new Set<number>()
  /** Per connection, by the folder's refKey. */
  private readonly filters = new Map<string, Map<string, ExplorerFilter>>()
  private filterCount = 0
  private readonly parentRefs = new WeakMap<ObjectRef, ParentRef>()
  /** Detached nodes to delete, as lists walked in place, so a 100,000-row folder is not copied first. */
  private graveyard: { readonly list: readonly TreeNode[]; next: number }[] = []
  private sweeping = false
  /** False once an eviction scan could not get below the budget, until a collapse or a new selection frees a node. */
  private evictable = true
  private nextId = 1
  private clock = 0
  private selected?: number
  private multiSelected: readonly number[] = []
  private multiSelectNotice?: string
  private readonly onMultiSelectNotice?: (message: string) => void
  private readonly onMissingPin?: ExplorerServiceOptions['onMissingPin']
  private announcement?: Announcement
  private announcements = 0
  private reveals = 0
  private version = 0
  private dirty = false
  private scheduled = false
  private disposed = false
  private readonly contextStore = new (class extends SnapshotStore<ExplorerContextState> { set(value: ExplorerContextState) { this.publish(value) } clear() { this.clearListeners() } })(noExplorerContext)
  private readonly dialogStore = new (class extends SnapshotStore<number | undefined> { set(value: number | undefined) { if (value !== this.getSnapshot()) this.publish(value) } clear() { this.clearListeners() } })(undefined)
  private readonly renameStore = new (class extends SnapshotStore<number | undefined> { set(value: number | undefined) { if (value !== this.getSnapshot()) this.publish(value) } clear() { this.clearListeners() } })(undefined)
  // Published at once, not with the next tick's rows, so the box shows each key as it is typed.
  /** The filter the rows were last flattened with, so a change of filter is announced once. */
  private readonly now: () => number
  private status?: DatabaseRuntimeSource
  private longRuns?: AgentLongRunSource
  private jobs?: JobStatusSource
  /** The row the selection fell back to when the one the user chose left the tree; the user's next choice, even of this same row, clears it. */
  private fellBackTo?: number
  /** The child `reconcile` selects when a page of its folder brings it. */
  private pendingSelect?: { readonly folder: number; readonly key: string; readonly name: string | undefined }
  /** The node `seek` walks towards, re-tried as each page arrives. */
  private seeking?: Seeking
  /**
   * The user's last expand (`open`): the node whose children the tree scrolls into view and, with `chain`, the node an
   * auto-expand has reached, walking on through only children as their pages arrive. `selected` is the row it last
   * selected (or the selection it started from): another selection, a collapse, Stop or a refresh ends it. `held` once
   * the user scrolls or clicks: the tree stops following it, and the walk's end is selected without scrolling to it.
   */
  private opened?: { id: number; readonly chain: boolean; readonly start: number; selected: number | undefined; held?: boolean }
  private readonly unsubscribe: () => void
  private readonly grouping?: GroupBySchemaSource
  private readonly unsubscribeGrouping?: () => void
  private bigQueryStarred?: BigQueryStarredSource
  private unsubscribeBigQueryStarred?: () => void
  private readonly pins?: ExplorerPinsSource
  private readonly unsubscribePins?: () => void
  private readonly connectionFolders?: ConnectionFoldersSource
  private readonly unsubscribeConnectionFolders?: () => void
  private readonly folderGrouping?: GroupBySchemaSource
  private readonly unsubscribeFolderGrouping?: () => void
  /** Ephemeral per-connection BigQuery projects shown for this session (never persisted across restarts). */
  private readonly sessionProjects = new Map<string, Set<string>>()
  private grouped = false
  private groupedByFolder = false
  private readonly windowsClient: boolean
  private readonly targets?: ExplorerTargets
  /** Per server row, what its saved expansion still has to restore as pages arrive; per database row, what a regrouping has. */
  private readonly restoring = new Map<number, Restoring>()
  /** Rows a page brought that the restore expands once the page is in. */
  private restoreQueue: TreeNode[] = []
  /** Targets whose server was removed from Explorer this run (bounded by the workspace's targets). */
  private readonly removedTargets = new Set<string>()
  /** Targets whose saved expansion was taken this run: a later connect follows `remembered`, or opens to the first level. */
  private readonly consumed = new Set<string>()
  /** A server's expanded nodes when it disconnected, for its reconnect. */
  private readonly remembered = new Map<string, readonly string[]>()
  /** The selected node's context keys; it publishes only when one changes, and synchronously on `select`. */
  readonly context: ExternalStore<ExplorerContextState> = this.contextStore

  constructor(options: ExplorerServiceOptions) {
    super({ version: 0, rows: emptyRows, multiSelected: [], canMultiSelect: false })
    this.connections = options.connections
    this.events = options.events
    this.timers = options.timers ?? browserTimers
    this.schedule = options.schedule ?? (callback => requestFrame(callback))
    this.limits = { ...explorerLimits, ...options.limits }
    this.now = options.now ?? Date.now
    this.onMultiSelectNotice = options.onMultiSelectNotice
    this.onMissingPin = options.onMissingPin
    this.loader = new ExplorerLoader({ api: options.api, timers: this.timers, newId: options.newId, limits: this.limits, onPendingChange: () => this.updateContext() })
    this.unsubscribe = this.connections.subscribe(() => this.guard(() => this.syncConnections()))
    this.grouping = options.groupBySchema
    this.windowsClient = options.windowsClient ?? false
    this.targets = options.targets
    this.grouped = !!this.grouping?.get()
    this.unsubscribeGrouping = this.grouping?.subscribe(() => this.guard(() => this.groupingChanged()))
    if (options.bigQueryStarred) {
      this.bigQueryStarred = options.bigQueryStarred
      this.unsubscribeBigQueryStarred = options.bigQueryStarred.subscribe(() => this.guard(() => this.starredChanged()))
    }
    this.pins = options.pins
    this.unsubscribePins = options.pins?.subscribe(() => this.guard(() => this.pinsChanged()))
    this.connectionFolders = options.connectionFolders
    this.unsubscribeConnectionFolders = options.connectionFolders?.subscribe(() => this.guard(() => this.connectionFoldersChanged()))
    this.folderGrouping = options.groupConnectionsByFolder
    this.groupedByFolder = !!this.folderGrouping?.get()
    this.unsubscribeFolderGrouping = this.folderGrouping?.subscribe(() => this.guard(() => this.folderGroupingChanged()))
    this.syncConnections()
  }
  /** Whether Group by Schema is on: databases list their schemas, with the schema-scoped folders below each. */
  get groupBySchema(): boolean { return this.grouped }
  /** Whether Group Connections by Folder is on: servers appear under their Connection Folders. */
  get groupConnectionsByFolder(): boolean { return this.groupedByFolder }

  /** The node table, for the tree's `*` plan. */
  get table(): NodeTable { return this.nodes }
  get rootIds(): readonly number[] { return this.roots }
  /** Top-level displayed rows: Connection Folder headers + ungrouped servers when grouped, else `rootIds`. */
  get displayRootIds(): readonly number[] { return this.topRoots }
  node(id: number): TreeNode | undefined { return this.nodes.get(id) }
  /** Nodes in the tree (evicted and removed ones excluded). */
  get size(): number { return this.topRoots.reduce((sum, id) => sum + 1 + (this.nodes.get(id)?.descendants ?? 0), 0) }
  /** The refKey of a node: its identity, which survives refresh. */
  keyOf(id: number): string | undefined { const node = this.nodes.get(id); return node && refKey(node.connectionId, node.ref) }

  expand(id: number, priority: LoadPriority = 'user'): void {
    const node = this.nodes.get(id)
    if (!node || !node.hasChildren || node.lost || !this.attached(node)) return
    node.lastUsed = ++this.clock
    if (!node.expanded) {
      node.expanded = true
      node.rev++
      if (node.syntheticKind === 'pinnedFolder') {
        const key = this.serverKeyFor(node.connectionId)
        if (key) this.pins?.setCollapsed?.(key, false)
      } else if (node.syntheticKind === 'connectionFolder' && node.connectionFolderId) {
        this.connectionFolders?.setCollapsed?.(node.connectionFolderId, false)
      }
    }
    this.ensureLoading(node, priority)
    this.resumeStalled()
    this.invalidate()
  }
  /** Collapses a node and stops its loads and its descendants'; loaded pages and cursors stay, so expanding resumes. */
  collapse(id: number): void {
    const node = this.nodes.get(id)
    if (!node?.expanded) return
    node.expanded = false
    node.rev++
    if (node.syntheticKind === 'pinnedFolder') {
      const key = this.serverKeyFor(node.connectionId)
      if (key) this.pins?.setCollapsed?.(key, true)
    } else if (node.syntheticKind === 'connectionFolder' && node.connectionFolderId) {
      this.connectionFolders?.setCollapsed?.(node.connectionFolderId, true)
    }
    this.evictable = true
    this.abortWithin(new Set([node.id]), 'collapse')
    // The user's collapse also ends a restore still expanding this server: its pending keys would never be met, yet be saved
    // again at every close.
    const root = this.rootOf(node)
    if (root) this.endRestore(root.id)
    // A reveal walking through this node would expand it again when its next page lands: the user's collapse ends it.
    if (this.seekWalk().includes(node.id)) this.endSeek({ ok: false, message: 'Collapsed.', cancelled: true })
    // So does an expand walking through it, whose aborted load never settles to end it.
    if (this.opened && this.within(this.opened.id, id)) this.opened = undefined
    if (this.selected !== undefined && this.selected !== id && this.within(rowOwner(this.selected), id)) this.selected = id
    this.invalidate()
  }
  toggle(id: number): void { if (this.nodes.get(id)?.expanded) this.collapse(id); else this.expand(id) }
  /**
   * The user's expand (a click, Right, Enter or Numpad +): expands the node and, with `chain` (Auto-expand single
   * children), every only child below it that can expand, down to the first node with more than one child, loading each
   * level as it goes. That node is then selected, as if the user had walked down to it. The tree keeps the children of
   * the node reached in view (`opening`).
   */
  open(id: number, chain = false): void {
    const node = this.nodes.get(id)
    if (!node || !node.hasChildren || node.lost || !this.attached(node)) return
    this.opened = { id, chain, start: id, selected: this.selected }
    this.expand(id)
    this.advanceOpen()
  }
  /** Toggles as the user's own click does: an expand is `open`. */
  toggleOpen(id: number, chain = false): void { if (this.nodes.get(id)?.expanded) this.close(id); else this.open(id, chain) }
  /** The user's collapse (a chevron, Enter, Left or Numpad -): it ends the user's expand wherever that was walking. */
  close(id: number): void { this.opened = undefined; this.collapse(id) }
  /**
   * The node whose children the tree keeps in view after the user's expand, while its first page is still to come or an
   * auto-expand still walks (`settled` false). Undefined once the user does anything else.
   */
  get opening(): { readonly id: number; readonly settled: boolean } | undefined {
    const opened = this.opened, node = opened && this.nodes.get(opened.id)
    if (!opened || opened.held || !node || !node.expanded || !this.attached(node) || this.selected !== opened.selected) return undefined
    return { id: opened.id, settled: !opened.chain && node.load !== 'none' && node.load !== 'loading' }
  }
  /** The tree has shown the opened node's children: it stops following them. */
  endOpening(): void { if (this.opened && !this.opened.chain) this.opened = undefined }
  /** The user scrolled or clicked: the tree stops following the expand; an auto-expand still walking selects its end without scrolling there. */
  holdOpening(): void { if (this.opened) this.opened.held = true }
  /** The user clicked a row: the expand ends, even when the row was selected already (a chevron's click selects nothing). */
  endOpen(): void { this.opened = undefined }
  /** Auto-expand single children was turned off: a walk still waiting for a level stops where it is. */
  stopChain(): void { if (this.opened?.chain) this.opened = { ...this.opened, chain: false } }

  /** `*`: expands every collapsed sibling; at most 50 of those that need a query are loaded, the rest are skipped. */
  expandSiblings(id: number): { expanded: number; queued: number; skipped: number } {
    const plan = siblingPlan(this.nodes, this.topRoots, id, this.limits.siblingLoads)
    for (const sibling of plan.expand) this.expand(sibling, 'user')
    for (const sibling of plan.load) this.expand(sibling, 'background')
    const expanded = plan.expand.length + plan.load.length
    if (expanded || plan.skipped) this.announce(`Expanded ${count(expanded)} of ${count(expanded + plan.skipped)} items`)
    this.invalidate()
    return { expanded: plan.expand.length, queued: plan.load.length, skipped: plan.skipped }
  }
  /** Collapses everything below the servers. */
  collapseAll(): void {
    const roots = new Set(this.roots)
    const keepExpanded = new Set<number>([...this.roots, ...this.topRoots])
    // A reveal past its server node walks through a node this collapses (see collapse).
    if (this.seekWalk().some(id => !roots.has(id))) this.endSeek({ ok: false, message: 'Collapsed.', cancelled: true })
    this.abortWithin(undefined, 'collapse', task => !roots.has(task.nodeId))
    this.opened = undefined
    // A root page still loading would otherwise restore below the servers again (see collapse).
    for (const id of roots) this.endRestore(id)
    const collapsedPinnedServers: string[] = []
    for (const node of this.nodes.values()) if (!node.detached && node.expanded && !keepExpanded.has(node.id)) {
      node.expanded = false
      node.rev++
      if (node.syntheticKind === 'pinnedFolder') {
        const key = this.serverKeyFor(node.connectionId)
        if (key) collapsedPinnedServers.push(key)
      }
    }
    if (collapsedPinnedServers.length) {
      if (this.pins?.setCollapsedMany) this.pins.setCollapsedMany(collapsedPinnedServers, true)
      else for (const key of collapsedPinnedServers) this.pins?.setCollapsed?.(key, true)
    }
    this.stalled.clear()
    this.evictable = true
    if (this.selected !== undefined) {
      let node = this.nodes.get(rowOwner(this.selected))
      while (node && !keepExpanded.has(node.id) && !roots.has(node.parent)) node = this.nodes.get(node.parent)
      this.selected = node?.id
    }
    this.invalidate()
  }

  /**
   * Refresh: reconciles a row's node (a leaf's parent), or every server without one, deeply. Old rows stay until the first
   * page arrives; rows that are still there keep their node, expansion and selection, and expanded nodes below reload too.
   */
  refresh(id?: number): void {
    this.opened = undefined
    if (id === undefined) { for (const root of [...this.roots]) this.reconcileNode(this.nodes.get(root), { deep: true }); this.invalidate(); return }
    let node = this.nodes.get(rowOwner(id))
    if (node && node.kind !== 'folder' && !node.hasChildren && node.parent) node = this.nodes.get(node.parent)
    this.reconcileNode(node, { deep: true })
    this.invalidate()
  }
  /**
   * Reloads a node's children in place and diffs them by refKey: a child that is still there keeps its node (with its
   * children, expansion, selection and Rename box) and takes the new label and state; new children are inserted, and
   * those that are gone are removed once the folder's last page has arrived. The changes are announced ("Tables: 1 added,
   * 1 removed"). A collapsed node reconciles when it is next expanded. Used after Varia's own DDL and by Refresh.
   */
  reconcile(nodeId: number, options: ReconcileOptions = {}): void {
    const node = this.nodes.get(nodeId)
    if (!node || node.lost || !this.attached(node)) return
    if (options.select) {
      const object = options.select.type === 'object' ? options.select.object : undefined
      this.pendingSelect = { folder: node.id, key: refKey(node.connectionId, options.select), name: object?.name }
    }
    this.reconcileNode(node, options, options.background ? 'background' : 'user')
    this.invalidate()
  }
  /** Sets or clears another service's note on a node (shown after its sublabel and in its tooltip); reconciles keep it. */
  setNote(nodeId: number, note: NodeNote | undefined): void {
    const node = this.nodes.get(nodeId)
    if (!node || (node.note?.label === note?.label && node.note?.sentence === note?.sentence)) return
    node.note = note
    node.rev++
    this.invalidate()
  }
  /** Stops every load. Partly loaded folders show a Stopped row, and first pages that never arrived collapse. */
  stop(): void {
    this.pendingSelect = undefined
    this.opened = undefined
    this.endSeek({ ok: false, message: 'Stopped.', cancelled: true })
    for (const [id, running] of [...this.running]) { this.running.delete(id); this.loader.abort(running.task); this.reverted(id, running, 'stop') }
    for (const id of this.stalled) {
      const node = this.nodes.get(id)
      if (!node || !this.attached(node)) continue
      if (node.more === 'auto' && node.cursor) node.more = 'stopped'
      else if (node.load === 'none') {
        this.state(node).pendingMode = undefined
        if (node.children?.length) { node.load = 'loaded'; this.restorePaging(node) }
        else node.expanded = false
      }
      node.rev++
    }
    this.stalled.clear()
    // Stop ends every restore too: what it had yet to find is neither expanded later nor saved again.
    for (const id of this.roots) this.endRestore(id)
    this.invalidate()
  }
  /** Enter on an error row: reloads the page that failed, or refreshes the parent of an object that no longer exists. */
  retry(rowId: number): void {
    const node = this.nodes.get(rowOwner(rowId))
    if (!node || !this.attached(node)) return
    const kind = rowKindOf(rowId)
    if (node.more === 'error' && (kind === RowKind.MoreError || kind === RowKind.Node)) {
      node.more = 'auto'
      node.error = undefined
      node.rev++
      if (node.expanded) this.loadMore(node, 'user')
    } else if (node.load === 'error' && (kind === RowKind.Error || kind === RowKind.Node)) {
      if (node.error?.action === 'removePin' && kind === RowKind.Error) {
        const pinnedOwner = this.missingPinnedOwner(node)
        const serverKey = pinnedOwner ? this.serverKeyFor(pinnedOwner.connectionId) : undefined
        if (pinnedOwner?.pinKey && serverKey) this.pins?.unpin?.(serverKey, pinnedOwner.pinKey)
        return
      }
      if (node.error?.action === 'refreshParent') { this.refresh(this.missingParent(node).id); return }
      const state = this.state(node), mode = state.retryMode ?? 'keep'
      node.error = undefined
      const pinnedOwner = this.missingPinnedOwner(node)
      if (pinnedOwner && pinnedOwner.note?.label === '(missing)') { pinnedOwner.note = undefined; pinnedOwner.rev++ }
      node.load = 'none'
      if (mode === 'reconcile') this.holdPaging(node)
      node.rev++
      this.loadFirst(node, mode, 'user', !!state.deep)
    }
    this.invalidate()
  }
  /** Enter on a stopped or paused row: loads the rest of the folder (a paused one regardless of the node budget). */
  continueLoading(id: number): void {
    const node = this.nodes.get(rowOwner(id))
    if (!node || !node.cursor || (node.more !== 'stopped' && node.more !== 'paused' && node.more !== 'error')) return
    if (node.more === 'paused') this.state(node).budgetExempt = true
    node.more = 'auto'
    node.error = undefined
    node.rev++
    if (node.expanded) this.loadMore(node, 'user')
    this.invalidate()
  }

  /**
   * Selects a row and publishes the selection and context keys at once, so a menu opened next reads them. `reveal` asks
   * the tree to scroll the row into view, as it does for rows its keys select. Clears multi-server selection unless
   * `preserveMultiSelect` is set (keyboard navigation moving focus while building a multi-selection).
   */
  select(id: number, options?: { readonly reveal?: boolean; readonly preserveMultiSelect?: boolean }): void {
    const node = this.nodes.get(rowOwner(id))
    if (!node || !this.attached(node)) return
    node.lastUsed = ++this.clock
    this.fellBackTo = undefined
    const reveal = !!options?.reveal
    const clearMulti = !options?.preserveMultiSelect && (this.multiSelected.length > 0 || this.multiSelectNotice !== undefined)
    if (this.selected === id && !reveal && !clearMulti) return
    // A selection the user made wins over one a reconcile still waits to make.
    this.pendingSelect = undefined
    // It also ends the user's expand: coming back to the row later does not start it again.
    if (this.opened && this.opened.selected !== id) this.opened = undefined
    if (clearMulti) {
      const hadMulti = this.multiSelected.length > 0
      this.multiSelected = []
      this.multiSelectNotice = undefined
      if (hadMulti) this.announce('Multi-server selection cleared', true)
    }
    this.selected = id
    if (reveal && node.parent) {
      const parent = this.nodes.get(node.parent)
      if (parent?.syntheticKind === 'connectionFolder' && !parent.expanded) {
        parent.expanded = true
        parent.rev++
        if (parent.connectionFolderId) this.connectionFolders?.setCollapsed?.(parent.connectionFolderId, false)
        this.dirty = true
      }
    }
    if (reveal) this.reveals++
    this.evictable = true
    this.publishNow()
  }
  /** Engine of a server row (top-level or grouped inside a Connection Folder), or undefined for other rows. */
  serverProvider(id: number | undefined): ProviderId | undefined {
    if (id === undefined || id <= 0) return undefined
    const node = this.nodes.get(id)
    if (!node || node.kind !== 'server' || !this.attached(node)) return undefined
    const provider = explorerNodeProvider(this.targetOf(node))
    return provider || undefined
  }
  /** Locked engine of the active multi-server selection (defined by index 0), or undefined when empty. */
  get multiSelectProvider(): ProviderId | undefined {
    return this.multiSelected.length ? this.serverProvider(this.multiSelected[0]) : undefined
  }
  /** True when at least two connected top-level servers share an engine and can be multi-selected. */
  get canMultiSelect(): boolean {
    let sql = 0, bq = 0
    for (const rootId of this.roots) {
      if (!this.isEligibleMultiSelectServer(rootId)) continue
      const provider = this.serverProvider(rootId)
      if (provider === 'sqlserver' && ++sql >= 2) return true
      if (provider === 'bigquery' && ++bq >= 2) return true
    }
    return false
  }
  private static readonly maxMultiSelectTargets = 32
  /**
   * Toggles a connected top-level server row in `multiSelected` (defaults to the focused row). Index 0 defines the
   * engine-homogeneity lock; attempting to add an incompatible-engine server keeps the selection unchanged and raises a
   * calm status notice pointing to New Cross-Engine SELECT….
   */
  toggleMultiSelect(id?: number, options?: { readonly silentNotice?: boolean }): ToggleMultiSelectResult {
    const targetId = id ?? this.selected
    if (!this.isEligibleMultiSelectServer(targetId)) return { changed: false, multiSelected: this.multiSelected }
    const node = this.nodes.get(targetId!)!
    const targetProvider = this.serverProvider(node.id)
    if (!targetProvider) return { changed: false, multiSelected: this.multiSelected }
    const existingIndex = this.multiSelected.indexOf(node.id)
    if (existingIndex >= 0) {
      node.lastUsed = ++this.clock
      this.pendingSelect = undefined
      this.opened = undefined
      const remaining = this.multiSelected.filter(member => member !== node.id)
      // Exiting below 2 clears multi-select cleanly (matching pruneMultiSelected and plan §2.1) and keeps the remaining server selected.
      this.multiSelected = remaining.length < 2 ? [] : remaining
      this.multiSelectNotice = undefined
      if (remaining.length === 1 && remaining[0] !== node.id) {
        this.selected = remaining[0]
        this.reveals++
      } else {
        this.selected = node.id
      }
      this.evictable = true
      this.announce(this.multiSelected.length
        ? `${node.label} removed from selection, ${this.multiSelectSummary(this.multiSelectProvider, this.multiSelected.length)}`
        : `${node.label} removed from selection, multi-selection cleared`, true)
      this.publishNow()
      return { changed: true, multiSelected: this.multiSelected }
    }
    let nextSelected: readonly number[]
    if (this.multiSelected.length === 0) {
      if (this.selected !== undefined && this.selected !== node.id && this.isEligibleMultiSelectServer(this.selected)) {
        const anchor = this.nodes.get(this.selected)!
        const anchorProvider = this.serverProvider(anchor.id)
        if (anchorProvider && anchorProvider !== targetProvider) {
          const notice = this.engineLockNotice(anchorProvider)
          this.multiSelectNotice = notice
          if (!options?.silentNotice) this.announce(notice, true)
          this.publishNow()
          if (!options?.silentNotice) this.onMultiSelectNotice?.(notice)
          return { changed: false, multiSelected: this.multiSelected, notice }
        }
        nextSelected = [anchor.id, node.id]
      } else {
        if (this.connectedServerCountByProvider(targetProvider) < 2) {
          return { changed: false, multiSelected: this.multiSelected }
        }
        nextSelected = [node.id]
      }
    } else {
      const lockedProvider = this.multiSelectProvider
      if (lockedProvider && lockedProvider !== targetProvider) {
        const notice = this.engineLockNotice(lockedProvider)
        this.multiSelectNotice = notice
        if (!options?.silentNotice) this.announce(notice, true)
        this.publishNow()
        if (!options?.silentNotice) this.onMultiSelectNotice?.(notice)
        return { changed: false, multiSelected: this.multiSelected, notice }
      }
      if (this.multiSelected.length >= ExplorerService.maxMultiSelectTargets) {
        const notice = `At most ${ExplorerService.maxMultiSelectTargets} servers can be selected for a multi-server query.`
        this.multiSelectNotice = notice
        if (!options?.silentNotice) this.announce(notice, true)
        this.publishNow()
        if (!options?.silentNotice) this.onMultiSelectNotice?.(notice)
        return { changed: false, multiSelected: this.multiSelected, notice }
      }
      nextSelected = [...this.multiSelected, node.id]
    }
    node.lastUsed = ++this.clock
    this.pendingSelect = undefined
    this.opened = undefined
    this.multiSelected = nextSelected
    this.multiSelectNotice = undefined
    this.selected = node.id
    this.evictable = true
    this.announce(`${node.label} added to selection, ${this.multiSelectSummary(this.multiSelectProvider, this.multiSelected.length)}`, true)
    this.publishNow()
    return { changed: true, multiSelected: this.multiSelected }
  }
  /** Exits multi-server selection while keeping focus on the currently focused row. */
  clearMultiSelect(): void {
    if (!this.multiSelected.length && this.multiSelectNotice === undefined) return
    const hadMulti = this.multiSelected.length > 0
    this.multiSelected = []
    this.multiSelectNotice = undefined
    if (hadMulti) this.announce('Multi-server selection cleared', true)
    this.publishNow()
  }
  /** Clears the current incompatible-engine status notice without changing selection. */
  dismissMultiSelectNotice(): void {
    if (this.multiSelectNotice === undefined) return
    this.multiSelectNotice = undefined
    this.publishNow()
  }
  /** Multi-selects every connected top-level server of `provider` in Explorer order (up to 32) when at least two exist. */
  selectAllServersByProvider(provider: ProviderId, options?: { readonly silentNotice?: boolean }): readonly number[] {
    const matching = this.roots.filter(rootId => this.isEligibleMultiSelectServer(rootId) && this.serverProvider(rootId) === provider)
    if (matching.length < 2) return []
    const capped = matching.length > ExplorerService.maxMultiSelectTargets
      ? matching.slice(0, ExplorerService.maxMultiSelectTargets)
      : matching
    this.pendingSelect = undefined
    this.opened = undefined
    this.multiSelected = capped
    const unit = provider === 'bigquery' ? 'BigQuery projects' : 'SQL Servers'
    const notice = matching.length > capped.length
      ? `Selected the first ${capped.length} of ${matching.length} ${unit} (maximum ${ExplorerService.maxMultiSelectTargets}).`
      : undefined
    this.multiSelectNotice = notice
    if (this.selected === undefined || !capped.includes(this.selected)) {
      this.selected = capped[0]
      this.reveals++
    }
    this.evictable = true
    if (notice) {
      if (!options?.silentNotice) this.announce(notice, true)
    } else {
      this.announce(`Selected all ${capped.length} ${unit}`, true)
    }
    this.publishNow()
    if (notice && !options?.silentNotice) this.onMultiSelectNotice?.(notice)
    return this.multiSelected
  }
  /** Ordered target descriptors for the active multi-server selection (for New Multi-Server Query, Refresh Selected, Disconnect Selected). */
  multiSelectedTargets(): readonly MultiSelectedServerTarget[] {
    const targets: MultiSelectedServerTarget[] = []
    for (const rowId of this.multiSelected) {
      if (!this.isEligibleMultiSelectServer(rowId)) continue
      const node = this.nodes.get(rowId)!
      const connection = this.connectionOf(node.connectionId)
      const provider = this.serverProvider(rowId)
      if (!connection || !provider) continue
      targets.push({
        rowId,
        connectionId: connection.id,
        ...(connection.targetId ? { targetId: connection.targetId } : {}),
        provider,
        label: connection.displayName || connection.server,
        database: connection.database,
        ...(connection.options.environment ? { environment: connection.options.environment } : {})
      })
    }
    return targets
  }
  /**
   * The snapshot, with rows a change left for the next frame published now. The tree's keys read it, so a key that
   * arrives before that frame (typed fast, or queued behind a long task) acts on what the key before it did.
   */
  settle(): ExplorerSnapshot {
    if (this.dirty) this.guard(() => this.flush())
    return this.getSnapshot()
  }
  /** The selected node as a command target; synthetic rows have none. */
  target(): ExplorerTarget | undefined {
    const node = this.selectedNode()
    return node && this.targetOf(node)
  }
  /** Feeds the Agent node's `busy` rule from the long-run registry (AG-10); the context keys follow its runs. */
  useLongRuns(source: AgentLongRunSource): Disposable {
    this.longRuns = source
    const stop = source.subscribe(() => this.guard(() => this.updateContext()))
    this.updateContext()
    return { dispose: () => { stop(); if (this.longRuns === source) { this.longRuns = undefined; this.updateContext() } } }
  }
  /**
   * Narrows database menus by the live status samples too (D3a): a database a sample newer than its listing shows offline
   * greys Take Offline at once, before any listing. The context keys follow the samples; nothing subscribes for them but this.
   */
  useStatus(source: DatabaseRuntimeSource): Disposable {
    this.status = source
    const stop = source.subscribe(() => this.guard(() => this.updateContext()))
    this.updateContext()
    return { dispose: () => { stop(); if (this.status === source) { this.status = undefined; this.updateContext() } } }
  }
  /** Offers a job's Enable Job or Disable Job by the live read too, as its row shows it (AG-12). */
  useJobStatus(source: JobStatusSource): Disposable {
    this.jobs = source
    const stop = source.subscribe(() => this.guard(() => this.updateContext()))
    this.updateContext()
    return { dispose: () => { stop(); if (this.jobs === source) { this.jobs = undefined; this.updateContext() } } }
  }
  /** Connects per-principal BigQuery Starred Projects after construction; reconciles all loaded BigQuery servers on change. */
  useBigQueryStarred(source: BigQueryStarredSource): Disposable {
    this.unsubscribeBigQueryStarred?.()
    this.bigQueryStarred = source
    const stop = source.subscribe(() => this.guard(() => this.starredChanged()))
    this.unsubscribeBigQueryStarred = stop
    this.starredChanged()
    return {
      dispose: () => {
        stop()
        if (this.bigQueryStarred === source) {
          this.bigQueryStarred = undefined
          this.unsubscribeBigQueryStarred = undefined
          this.starredChanged()
        }
      }
    }
  }
  /** Whether `project` is the billing project of `connectionId`. */
  isBigQueryProjectBilling(connectionId: string, project: string): boolean {
    return bigQueryBillingOf(this.connectionOf(connectionId)) === project
  }
  /** Whether `project` is starred for `connectionId`'s verified BigQuery principal. */
  isBigQueryProjectStarred(connectionId: string, project: string): boolean {
    const principal = bigQueryPrincipalOf(this.connectionOf(connectionId))
    return !!principal && !!this.bigQueryStarred?.isStarred(principal, project)
  }
  /** Whether `project` is confirmed persisted as starred for `connectionId`'s verified BigQuery principal (false while a star write is still optimistic/unconfirmed). */
  private isBigQueryProjectConfirmedStarred(connectionId: string, project: string): boolean {
    const principal = bigQueryPrincipalOf(this.connectionOf(connectionId))
    if (!principal || !this.bigQueryStarred) return false
    return this.bigQueryStarred.isConfirmedStarred
      ? this.bigQueryStarred.isConfirmedStarred(principal, project)
      : this.bigQueryStarred.isStarred(principal, project)
  }
  /** Whether starred projects for `connectionId`'s verified BigQuery principal have settled. */
  private isBigQueryStarredLoaded(connectionId: string): boolean {
    if (!this.bigQueryStarred) return true
    const principal = bigQueryPrincipalOf(this.connectionOf(connectionId))
    return this.bigQueryStarred.isLoadedFor ? this.bigQueryStarred.isLoadedFor(principal) : this.bigQueryStarred.loaded !== false
  }
  /** Drops session-only projects that are now the connection's billing project or confirmed starred, reclaiming slots only after persistence succeeds. */
  private pruneBigQuerySessionProjects(connectionId: string): void {
    const set = this.sessionProjects.get(connectionId)
    if (!set) return
    const connection = this.connectionOf(connectionId)
    const billing = connection?.options.provider === 'bigquery' ? connection.options.project : undefined
    for (const project of [...set]) {
      if (project === billing || this.isBigQueryProjectConfirmedStarred(connectionId, project)) set.delete(project)
    }
    if (!set.size) this.sessionProjects.delete(connectionId)
  }
  /**
   * Ensures `project` appears under a BigQuery server node for this session (e.g. before `seek` / Reveal in Object Explorer):
   * adds it to `sessionProjects` when it is neither the billing project nor already starred, and reconciles the server node's
   * children immediately so `seek` can walk right into it.
   */
  ensureBigQueryProject(connectionId: string, project: string): boolean {
    const connection = this.connectionOf(connectionId)
    if (!connection || connection.options.provider !== 'bigquery' || !bigQueryProjectSchema.safeParse(project).success) return true
    this.pruneBigQuerySessionProjects(connectionId)
    if (project === connection.options.project || this.isBigQueryProjectStarred(connectionId, project)) return true
    let set = this.sessionProjects.get(connectionId)
    if (set?.has(project)) { this.reconcileBigQueryProjects(connectionId); return true }
    if (!set) { set = new Set(); this.sessionProjects.set(connectionId, set) }
    if (set.size >= maxSessionProjectsPerConnection) return false
    set.add(project)
    this.reconcileBigQueryProjects(connectionId)
    return true
  }
  /** Removes an ephemeral session-only project from a BigQuery server node immediately. */
  removeBigQuerySessionProject(connectionId: string, project: string): void {
    const set = this.sessionProjects.get(connectionId)
    if (!set?.delete(project)) return
    if (!set.size) this.sessionProjects.delete(connectionId)
    this.reconcileBigQueryProjects(connectionId)
  }
  /** Adds valid projects explicitly referenced in open BigQuery query tabs to `connectionId`'s session projects. */
  syncBigQueryReferencedProjects(connectionId: string, projects: readonly string[]): void {
    const connection = this.connectionOf(connectionId)
    if (!connection || connection.options.provider !== 'bigquery' || !projects.length) return
    this.pruneBigQuerySessionProjects(connectionId)
    let set = this.sessionProjects.get(connectionId), changed = false
    for (const project of projects) {
      if (!bigQueryProjectSchema.safeParse(project).success) continue
      if (project === connection.options.project || this.isBigQueryProjectStarred(connectionId, project)) continue
      if (set?.has(project)) continue
      if (!set) { set = new Set(); this.sessionProjects.set(connectionId, set) }
      if (set.size >= maxSessionProjectsPerConnection) break
      set.add(project)
      changed = true
    }
    if (changed) this.reconcileBigQueryProjects(connectionId)
  }
  private targetOf(node: TreeNode): ExplorerTarget {
    const name = node.kind === 'database' && node.ref.type === 'object' ? node.ref.object.name : undefined
    const runtime = name === undefined ? node.database : currentDatabaseRuntime(node.database, node.listedAt, this.status?.databaseRuntime(node.connectionId, name))
    const status = node.kind === 'agentJob' ? liveJobStatus(node.status, node.listedAt, this.jobs?.job(node.connectionId, node.jobId)) : node.status
    return targetOf(status === node.status ? node : { ...node, status }, this.connectionOf(node.connectionId), runtime, node.kind === 'agent' ? this.agentFacts(node.connectionId) : undefined)
  }
  /** The Agent node's service facts (actions catalogue, agentServiceRules): its service's sampled state, whether the server is a failover
   *  cluster instance, and whether a start, stop or restart of it runs in this window (AG-10). */
  private agentFacts(connectionId: string): AgentServiceTarget {
    const service = this.status?.agentServiceOf?.(connectionId)
    const busy = !!this.longRuns?.getSnapshot().runs.some(run => run.connectionId === connectionId && isAgentServiceAction(run.kind))
    return {
      windowsClient: this.windowsClient, ...(service?.state !== undefined ? { state: service.state } : {}), ...(service?.startup !== undefined ? { startup: service.startup } : {}),
      ...(service?.clustered ? { clustered: true } : {}), ...(busy ? { busy: true } : {})
    }
  }
  /**
   * A connection's SQL Server Agent node as a menu target for its service verbs from elsewhere (AG-10, Job Activity Monitor's Start Agent):
   * the tree's own row when it is loaded, else the object with the same facts and no row (id 0, so nothing is reloaded after the run). A
   * `sample` (the monitor's own service probe, which draws its banner) wins over the tree's state and startup type, so the two never
   * disagree; a cluster fact from either counts.
   */
  private liveAgentNode(connectionId: string): TreeNode | undefined {
    const id = this.agentNodes.get(connectionId)
    if (id === undefined) return undefined
    const node = this.nodes.get(id)
    if (node && node.kind === 'agent' && node.connectionId === connectionId && this.attached(node)) return node
    this.agentNodes.delete(connectionId)
    return undefined
  }
  agentMenuNode(connectionId: string, sample?: { readonly state?: number; readonly startup?: number; readonly clustered?: boolean }): ExplorerMenuNode | undefined {
    if (!this.connectionOf(connectionId)) return undefined
    const known = this.liveAgentNode(connectionId)
    const found = known ? this.menuNode(known.id) : undefined
    const menu = found ?? { ...this.objectNode(connectionId, { kind: 'agent' }, 'SQL Server Agent'), id: 0, agent: this.agentFacts(connectionId) }
    const facts = menu.agent ?? this.agentFacts(connectionId)
    return { ...menu, agent: { ...facts, ...(sample?.state !== undefined ? { state: sample.state } : {}), ...(sample?.startup !== undefined ? { startup: sample.startup } : {}), ...(!facts.clustered && sample?.clustered ? { clustered: true } : {}) } }
  }
  /** The SQL Server Agent job a job row stands for (Change Category…), with the identity and category its listing read; undefined for any other row. */
  listedJob(nodeId: number | undefined): { readonly id: string; readonly name: string; readonly category?: string } | undefined {
    const node = nodeId === undefined ? undefined : this.nodes.get(rowOwner(nodeId))
    if (!node || !this.attached(node) || node.kind !== 'agentJob' || node.ref.type !== 'object' || node.ref.object.name === undefined || !node.jobId) return undefined
    return { id: node.jobId.toLowerCase(), name: node.ref.object.name, ...node.jobCategory !== undefined ? { category: node.jobCategory } : {} }
  }
  /** Durable server-target key for `connectionId`, independent of the ephemeral backend connection handle. */
  serverKeyFor(connectionId: string): string | undefined {
    if (!connectionId) return undefined
    const connection = this.connectionOf(connectionId)
    if (connection) {
      const key = serverTargetKey({ options: connection.options, targetId: connection.targetId })
      if (key) return key
    }
    const rootId = this.rootByConnection.get(connectionId)
    const root = rootId === undefined ? undefined : this.nodes.get(rootId)
    if (root?.targetId) return serverTargetKey({ targetId: root.targetId })
    return undefined
  }
  /** Durable server-target key for a tree row. */
  serverKeyOf(rowId: number | undefined): string | undefined {
    const node = rowId === undefined ? undefined : this.nodes.get(rowOwner(rowId))
    if (!node || !this.attached(node) || node.syntheticKind === 'connectionFolder') return undefined
    return this.serverKeyFor(node.connectionId)
  }
  /** Durable per-profile Connection Folder member key for `connectionId`. */
  folderMemberKeyFor(connectionId: string): string | undefined {
    if (!connectionId) return undefined
    const connection = this.connectionOf(connectionId)
    if (connection) {
      const key = connectionFolderMemberKey({ options: connection.options, targetId: connection.targetId })
      if (key) return key
    }
    const rootId = this.rootByConnection.get(connectionId)
    const root = rootId === undefined ? undefined : this.nodes.get(rootId)
    if (root?.targetId) return connectionFolderMemberKey({ targetId: root.targetId })
    return undefined
  }
  /** Durable per-profile Connection Folder member key for a tree row. */
  folderMemberKeyOf(rowId: number | undefined): string | undefined {
    const node = rowId === undefined ? undefined : this.nodes.get(rowOwner(rowId))
    if (!node || !this.attached(node) || node.syntheticKind === 'connectionFolder') return undefined
    return this.folderMemberKeyFor(node.connectionId)
  }
  /** All Explorer server nodes currently grouped under `folderId`, in the order the folder shows them. */
  folderServerNodes(folderId: string): readonly TreeNode[] {
    const state = this.connectionFolders?.getSnapshot()
    if (!state) return []
    return this.groupedServers(state).groups.find(group => group.folder.id === folderId)?.items ?? []
  }
  private groupedServers(state: ConnectionFoldersState): GroupedConnections<TreeNode> {
    const servers = this.roots.map(id => this.nodes.get(id)).filter((node): node is TreeNode => !!node)
    return groupConnectionsByFolder(state, servers, node => this.folderMemberKeyFor(node.connectionId) ?? '')
  }
  /** Metadata required to pin/unpin a live pinnable object row. */
  pinNodeInfo(rowId: number | undefined): { readonly serverKey: string; readonly input: PinObjectInput; readonly pinKey: string } | undefined {
    const node = rowId === undefined ? undefined : this.nodes.get(rowOwner(rowId))
    if (!node || !this.attached(node) || node.lost || node.syntheticKind || !isPinnableObjectRef(node.ref)) return undefined
    const serverKey = this.serverKeyFor(node.connectionId)
    if (!serverKey) return undefined
    const pinKey = node.pinKey ?? pinObjectPathKey(node.ref.object)
    const sublabel = node.ref.object.database && node.ref.object.kind !== 'database'
      ? `(${node.ref.object.database})`
      : node.ref.object.project && node.ref.object.kind !== 'bqProject'
        ? `(${node.ref.object.dataset ? `${node.ref.object.project}.${node.ref.object.dataset}` : node.ref.object.project})`
        : undefined
    return {
      serverKey,
      pinKey,
      input: {
        ref: node.ref.object,
        label: node.label,
        icon: node.icon,
        ...(node.subtype ? { subtype: node.subtype } : {}),
        ...(sublabel ? { sublabel } : {})
      }
    }
  }
  /** A row's node (a synthetic row's owner) as a context menu's target, with its id; undefined for a removed node. */
  menuNode(rowId: number | undefined): ExplorerMenuNode | undefined {
    const node = rowId === undefined ? undefined : this.nodes.get(rowOwner(rowId))
    if (!node || !this.attached(node)) return undefined
    if (node.syntheticKind === 'connectionFolder') {
      return {
        connectionId: '', ref: node.ref, kind: 'folder', label: node.label,
        id: node.id, lost: false, connectionFolder: true,
        ...(node.connectionFolderId ? { connectionFolderId: node.connectionFolderId } : {})
      }
    }
    const target = this.targetOf(node)
    if (node.syntheticKind === 'pinnedFolder') {
      return { ...target, id: node.id, lost: node.lost, pinnedFolder: true }
    }
    const isLiveServer = node.kind === 'server' && !node.lost
    const multiSelected = isLiveServer && this.multiSelected.length >= 2 && this.multiSelected.includes(node.id)
    const sameEngineMultiple = isLiveServer && this.connectedServerCountByProvider(explorerNodeProvider(target)) >= 2
    const pinnableObj = !node.lost && isPinnableObjectRef(node.ref) ? node.ref.object : undefined
    const serverKey = pinnableObj ? this.serverKeyFor(node.connectionId) : undefined
    const pinnable = !!serverKey && !!this.pins
    const pinned = pinnable && !!pinnableObj && this.pins!.isPinned(serverKey, node.pinKey ?? pinnableObj)
    return {
      ...target,
      id: node.id,
      lost: node.lost,
      ...(node.filtered ? { filtered: true } : {}),
      ...(node.kind === 'folder' && this.insertable(node) ? { insertable: true } : {}),
      ...(multiSelected ? { multiSelected: true } : {}),
      ...(sameEngineMultiple ? { sameEngineMultiple: true } : {}),
      ...(pinnable ? { pinnable: true } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(node.pinnedItem ? { pinnedItem: true } : {}),
      ...(node.pinKey ? { pinKey: node.pinKey } : {})
    }
  }
  /** A connection's loaded SQL Server Agent node as a menu target (the Agent overview's Properties and Start fixes, AG-15); undefined until the
   *  server's node lists it. */
  agentNodeOf(connectionId: string): ExplorerMenuNode | undefined {
    const known = this.liveAgentNode(connectionId)
    return known ? this.menuNode(known.id) : undefined
  }
  /**
   * An object Object Explorer has not necessarily loaded (a Search Objects result) as a context menu's node: what it is, and the
   * server it is on as the connection's profile reports it. It has no row, so commands that need one (Refresh, Rename,
   * Properties) are not offered on it.
   */
  objectNode(connectionId: string, object: ObjectRef, label: string, subtype?: ExplorerTarget['subtype'], status?: ExplorerTarget['status']): ObjectMenuNode {
    const connection = this.connectionOf(connectionId)
    return {
      connectionId, ref: { type: 'object', object }, kind: object.kind, label, ...(subtype ? { subtype } : {}), ...(status ? { status } : {}),
      engine: serverEngineOf(connection?.engineEdition), linux: !!connection?.linux, ...(connection?.options.provider === 'bigquery' ? { provider: 'bigquery' as const } : {}),
      lost: !connection || !connectionAvailable(connection)
    }
  }
  private connectionOf(connectionId: string): LiveConnection | undefined {
    return this.connections.getSnapshot().find(connection => connection.id === connectionId)
  }
  /** The server and database a new query for the row should use (the database is the node's, if it has one). */
  queryTarget(id: number | undefined = this.selected): { connectionId: string; database?: string } | undefined {
    const node = id === undefined ? undefined : this.nodes.get(rowOwner(id))
    if (!node) return undefined
    const connection = this.connectionOf(node.connectionId)
    if (!connection || !connectionAvailable(connection)) return undefined
    const object = objectOf(node.ref)
    const database = connection.options.provider === 'bigquery' ? bigQueryDefaultDatasetFor(object, connection.server)
      : object.kind === 'database' ? object.name : object.database
    return database === undefined ? { connectionId: node.connectionId } : { connectionId: node.connectionId, database }
  }
  /**
   * What dragging the node into a query inserts: its quoted name, or for a Columns folder, once fully loaded, its
   * columns joined with ", ". Servers, other folders and synthetic rows insert nothing.
   */
  insertText(id: number): string | undefined {
    const node = id > 0 ? this.nodes.get(id) : undefined
    if (!node) return undefined
    if (node.kind !== 'folder') return insertTextFor(node.ref)
    if (node.folder !== 'columns' || !this.columnsLoaded(node)) return undefined
    const text = node.children!.map(column => insertTextFor(column.ref)).filter(value => value !== undefined).join(', ')
    return text && text.length <= 1_000_000 ? text : undefined
  }
  /** Whether a row can be dragged into a query: objects with a name to insert, and a Columns folder once fully loaded. */
  canInsert(id: number): boolean {
    const node = id > 0 ? this.nodes.get(id) : undefined
    return !!node && this.insertable(node)
  }
  /** What Copy Name copies: the insert text, or a server's name as connected to. */
  copyText(id: number): string | undefined {
    const node = id > 0 ? this.nodes.get(id) : undefined
    if (node?.kind === 'server') return this.connections.getSnapshot().find(connection => connection.id === node.connectionId)?.server
    return this.insertText(id)
  }

  /** The folder whose Filter Settings dialog is open. */
  get filterDialog(): ExternalStore<number | undefined> { return this.dialogStore }
  /** Opens Filter Settings for a folder that can be filtered. */
  openFilter(folderNodeId: number): void {
    const node = this.nodes.get(folderNodeId)
    if (!node?.folder || !this.filterProperties(node).length || !this.attached(node)) throw new Error('Select a folder that can be filtered.')
    this.dialogStore.set(folderNodeId)
  }
  closeFilter(): void { this.dialogStore.set(undefined) }

  /**
   * The listing a row belongs to, for the footer's "Updated 4 s ago": an expanded node that has loaded its children, else
   * the node it is listed under. Undefined before that listing's first page arrived.
   */
  listingFreshness(rowId: number | undefined): ListingFreshness | undefined {
    let node = rowId === undefined ? undefined : this.nodes.get(rowOwner(rowId))
    if (node && rowId! > 0 && !(node.expanded && node.updatedAt !== undefined) && node.parent) node = this.nodes.get(node.parent)
    if (!node || node.updatedAt === undefined || !this.attached(node)) return undefined
    return {
      label: node.label,
      updatedAt: node.updatedAt,
      ...(node.staleSince !== undefined ? { staleSince: node.staleSince } : {}),
      ...(node.kind === 'server' && node.serverName ? { serverName: node.serverName } : {})
    }
  }

  /** The node whose label is an inline Rename box. */
  get renaming(): ExternalStore<number | undefined> { return this.renameStore }
  /**
   * Turns a node's label into the Rename box (F2, or Rename in its menu), selected and scrolled into view. Only an
   * object on a live server whose kind and subtype offer Rename enabled; false otherwise.
   */
  beginRename(nodeId: number): boolean {
    const node = this.nodes.get(nodeId)
    if (!node || node.kind === 'folder' || node.lost || !this.attached(node) || actionMenuState({ kind: node.kind, subtype: node.subtype }).rename !== 'enabled') return false
    if (!this.connections.getSnapshot().some(connection => connection.id === node.connectionId && connectionAvailable(connection))) return false
    this.select(nodeId, { reveal: true })
    this.renameStore.set(nodeId)
    return true
  }
  /** Ends the Rename box, whether it committed or not; the label shows the node's name again. */
  endRename(): void { this.renameStore.set(undefined) }
  /** The folder a node is listed in (a table's Tables folder, a database's Databases folder), which a rename or delete reloads. */
  listingFolderOf(nodeId: number): number | undefined {
    const node = this.nodes.get(nodeId), parent = node?.parent ? this.nodes.get(node.parent) : undefined
    if (parent?.kind === 'folder' && !parent.syntheticKind && this.attached(parent)) return parent.id
    if (node?.pinnedItem && node.ref.type === 'object' && this.attached(node)) {
      const canonical = this.findCanonicalNode(node.connectionId, node.ref.object)
      const canonicalParent = canonical?.parent ? this.nodes.get(canonical.parent) : undefined
      if (canonicalParent?.kind === 'folder' && !canonicalParent.syntheticKind && this.attached(canonicalParent)) return canonicalParent.id
      return this.canonicalFolderFor(node.connectionId, node.ref.object)
    }
    return undefined
  }
  /** The tree's node for an owner's folder (a server's Logins folder), once it has been listed; undefined otherwise. A dialog that
   *  made an object reloads it to show and select the object. */
  folderNode(connectionId: string, owner: ObjectRef, folder: FolderId): number | undefined {
    const key = refKey(connectionId, { type: 'folder', owner, folder })
    for (const node of this.nodes.values()) {
      if (node.kind === 'folder' && !node.syntheticKind && node.connectionId === connectionId && !node.lost && refKey(node.connectionId, node.ref) === key && this.attached(node) && !this.isUnderPinnedFolder(node)) return node.id
    }
    return undefined
  }
  /** Notifies Explorer that an object was deleted (or detached) so matching pins are pruned immediately. */
  objectDeleted(connectionId: string, target: ObjectRef): void {
    const serverKey = this.serverKeyFor(connectionId)
    if (serverKey) this.pins?.pruneDeletedObject?.(serverKey, target)
  }
  /** Notifies Explorer that an object was renamed so matching pins (and descendants) update their ref & label. */
  objectRenamed(connectionId: string, oldRef: ObjectRef, newName: string): void {
    const serverKey = this.serverKeyFor(connectionId)
    if (serverKey && newName) this.pins?.renameObject?.(serverKey, oldRef, newName)
  }
  /** The new database row arrives through the ordinary folder reconcile. Restore its expansion as its pages arrive. */
  databaseRenamed(connections: ReadonlySet<string>, database: string, newName: string): void {
    const move = (key: string) => renamedDatabaseKey(key, database, newName)
    for (const id of connections) {
      const filters = this.filters.get(id)
      if (!filters) continue
      for (const [key, filter] of [...filters]) {
        const next = move(key)
        if (next === key) continue
        filters.delete(key)
        if (filters.has(next)) this.filterCount--
        filters.set(next, filter)
      }
    }
    for (const rootId of this.roots) {
      const root = this.nodes.get(rootId)
      if (!root?.targetId || !connections.has(root.connectionId)) continue
      const keys = this.remembered.get(root.targetId)
      if (keys) this.remembered.set(root.targetId, keys.map(move))
    }
    for (const [id, restore] of this.restoring) {
      const top = this.nodes.get(id)
      if (!top || !connections.has(top.connectionId)) continue
      this.restoring.set(id, { ...restore, keys: new Set([...restore.keys].map(move)), select: restore.select && move(restore.select) })
    }
    for (const node of this.nodes.values()) {
      if (node.kind !== 'database' || !connections.has(node.connectionId) || node.ref.type !== 'object'
        || node.ref.object.name !== database || this.isUnderPinnedFolder(node) || !this.attached(node)) continue
      if (node.expanded) {
        const restore = this.restoring.get(node.parent) ?? { keys: new Set<string>(), parents: new Set<number>() }
        restore.parents.add(node.parent)
        for (const key of this.expandedKeys(node)) restore.keys.add(move(key))
        this.restoring.set(node.parent, restore)
      }
      // The initiating folder is already reconciling with the new name selected. Other logins need their own refresh.
      if (this.pendingSelect?.folder !== node.parent) this.reconcile(node.parent, { background: true })
    }
  }
  /**
   * Shows a node that may not be loaded yet (Search Objects' Reveal): walks the first path down from the server, expanding
   * each node on it and loading a folder's later pages (at the user's priority, past the node budget) until the next step
   * arrives, then selects the node and scrolls it into view. A path whose step a fully listed node lacks gives way to the
   * next path (a database under System Databases); when none is left the seek ends with why: the listing failed, a filter
   * hides the row, the folder stopped at its cap, or the object is no longer there. Stop, a reset, a lost server, another
   * seek or collapsing a node on its path ends it.
   */
  seek(connectionId: string, paths: readonly RevealPath[]): Promise<SeekOutcome> {
    this.endSeek({ ok: false, message: 'Another reveal started.', cancelled: true })
    if (!paths.length || paths.some(path => !path.length)) return Promise.resolve({ ok: false, message: 'There is nothing to reveal.' })
    return new Promise(resolve => {
      this.seeking = { connectionId, paths: paths.map(steps => ({ steps, keys: steps.map(step => refKey(connectionId, step)) })), at: 0, resolve }
      this.advanceSeek()
    })
  }
  /** The server's Databases folder above a node: a database under System Databases or Database Snapshots too, whose own
   *  listing folder is not where a new database appears (New Database reloads this one). */
  databasesFolderOf(nodeId: number): number | undefined {
    for (let node = this.nodes.get(nodeId); node; node = node.parent ? this.nodes.get(node.parent) : undefined) {
      if (node.kind === 'folder' && node.folder === 'databases') return this.attached(node) ? node.id : undefined
    }
    return undefined
  }
  /** The properties Filter Settings offers for a folder node: the folder's, but not Schema below a schema row (Group by Schema). */
  filterProperties(node: TreeNode): readonly FilterProperty[] {
    return node.kind === 'folder' && node.folder ? folderFilterFor(node.folder, objectOf(node.ref).kind) : []
  }
  /** The folder's filter; filters are kept per connection until it disconnects. */
  filter(folderNodeId: number): ExplorerFilter | undefined {
    const node = this.nodes.get(folderNodeId)
    return node?.kind === 'folder' ? this.filters.get(node.connectionId)?.get(refKey(node.connectionId, node.ref)) : undefined
  }
  /** Sets or clears a folder's filter, then reloads the folder (expanded): its static subfolders stay as they are. */
  setFilter(folderNodeId: number, filter: ExplorerFilter | undefined): void {
    const node = this.nodes.get(folderNodeId)
    const allowed = node ? this.filterProperties(node) : []
    if (!node || !allowed.length || !this.attached(node)) throw new Error('Select a folder that can be filtered.')
    if (filter) {
      const parsed = explorerFilterSchema.safeParse(filter)
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'The filter is not valid.')
      if (filterProperties.some(property => filter[property] !== undefined && !allowed.includes(property))) throw new Error('This folder cannot be filtered by that property.')
    }
    const key = refKey(node.connectionId, node.ref)
    let map = this.filters.get(node.connectionId)
    if (sameExplorerFilter(map?.get(key), filter)) return
    if (filter) {
      if (!map?.has(key) && this.filterCount >= this.limits.filters) throw new Error(`Object Explorer keeps at most ${this.limits.filters} filters. Remove one first.`)
      if (!map) { map = new Map(); this.filters.set(node.connectionId, map) }
      if (!map.has(key)) this.filterCount++
      map.set(key, filter)
    } else {
      if (!map?.delete(key)) return
      this.filterCount--
    }
    node.filtered = !!filter
    node.generation++
    this.abortWithin(new Set([node.id]), 'detach')
    this.detach(node, node.children?.filter(child => child.kind !== 'folder') ?? [])
    // The listing the footer dated is gone; the filtered one is dated when its first page arrives.
    Object.assign(node, { total: undefined, cursor: undefined, more: 'none', error: undefined, load: 'none', hasChildren: true, expanded: true, updatedAt: undefined, staleSince: undefined })
    const state = this.state(node)
    state.held = state.reconciling = state.pendingMode = state.deep = undefined
    // The filtered list is not the one a reconcile was to select a child from.
    if (this.pendingSelect?.folder === node.id) this.pendingSelect = undefined
    node.lastUsed = ++this.clock
    node.rev++
    this.loadFirst(node, 'keep', 'user')
    this.announce(filter ? `Filter applied to ${node.label}` : `Filter removed from ${node.label}`)
    this.invalidate()
  }

  /**
   * Shows a loaded node: expands its collapsed ancestors, outermost first, as clicks on them would (so a folder whose
   * loading a collapse interrupted carries on loading), then selects it and scrolls it into view.
   */
  private reveal(id: number): boolean {
    const node = this.nodes.get(id)
    if (!node || !this.attached(node)) return false
    const ancestors: TreeNode[] = []
    for (let parent = node.parent ? this.nodes.get(node.parent) : undefined; parent; parent = parent.parent ? this.nodes.get(parent.parent) : undefined) ancestors.unshift(parent)
    for (const parent of ancestors) if (!parent.expanded) this.expand(parent.id)
    this.select(id, { reveal: true })
    return true
  }

  /** The text of a synthetic row, as shown: names and server messages in it get `displayText`'s markers. */
  rowText(rowId: number): string { return displayText(this.syntheticText(rowId)) }
  private syntheticText(rowId: number): string {
    const node = this.nodes.get(rowOwner(rowId))
    if (!node) return ''
    const loaded = this.loadedCount(node), total = Math.max(node.total ?? 0, loaded)
    const message = node.error?.message ?? ''
    switch (rowKindOf(rowId)) {
      case RowKind.Loading: return 'Loading…'
      case RowKind.More: return `Loading… ${count(loaded)} of ${count(total)}`
      case RowKind.Stopped: return `Stopped after ${count(loaded)} of ${count(total)} items. Press Enter to continue loading.`
      case RowKind.Capped: return `Showing the first ${count(loaded)} of ${count(total)} items in ${node.label}. Use Filter Settings to narrow the list.`
      case RowKind.Paused: return `Loading paused: Object Explorer holds ${count(this.limits.nodeBudget)} items. Collapse other folders or filter this one. Press Enter to continue.`
      case RowKind.MoreError: return `Could not load more: ${message} Press Enter to retry.`
      case RowKind.Error: {
        const prefix = this.states.get(node.id)?.retryMode === 'reconcile' ? 'Refresh failed: ' : ''
        if (node.error?.action === 'removePin') return `${prefix}${message} Press Enter to remove missing pin.`
        if (node.error?.action === 'refreshParent') return `${prefix}${message} Press Enter to refresh ${this.missingParent(node).label}.`
        return `${prefix}${message}${node.error?.retryable ? ' Press Enter to retry.' : ''}`
      }
      default: return node.label
    }
  }

  /** Cancels everything and rebuilds the servers from the connections (the error boundary's Reload). Filters stay. */
  reset(): void {
    this.endSeek({ ok: false, message: 'Object Explorer was reloaded.', cancelled: true })
    this.loader.abortWhere(() => true)
    this.running.clear()
    this.stalled.clear()
    for (const root of this.roots) this.bury(root)
    for (const folderNodeId of this.connectionFolderNodes.values()) {
      const folderNode = this.nodes.get(folderNodeId)
      if (folderNode) {
        folderNode.children = undefined
        folderNode.descendants = 0
        this.bury(folderNodeId)
      }
    }
    this.roots = []
    this.topRoots = []
    this.rootByConnection.clear()
    this.pinnedFolderByServer.clear()
    this.pinnedItemsByKey.clear()
    this.canonicalNodesByKey.clear()
    this.lastSyncedPinsByServer.clear()
    this.lastSyncedServerKey.clear()
    this.connectionFolderNodes.clear()
    this.agentNodes.clear()
    this.selected = undefined
    this.multiSelected = []
    this.multiSelectNotice = undefined
    this.pendingSelect = undefined
    this.dialogStore.set(undefined)
    this.renameStore.set(undefined)
    this.syncConnections()
    // At once rather than next frame: the tree remounts right after this and must not show the old rows meanwhile.
    this.dirty = true
    this.flush()
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.endSeek({ ok: false, message: 'Object Explorer closed.', cancelled: true })
    this.unsubscribe()
    this.unsubscribeGrouping?.()
    this.unsubscribeBigQueryStarred?.()
    this.unsubscribePins?.()
    this.unsubscribeConnectionFolders?.()
    this.unsubscribeFolderGrouping?.()
    this.pinnedFolderByServer.clear()
    this.pinnedItemsByKey.clear()
    this.canonicalNodesByKey.clear()
    this.lastSyncedPinsByServer.clear()
    this.lastSyncedServerKey.clear()
    this.connectionFolderNodes.clear()
    this.sessionProjects.clear()
    this.agentNodes.clear()
    this.loader.dispose()
    for (const state of this.states.values()) this.timers.clearTimeout(state.loadingTimer)
    this.running.clear()
    this.clearListeners()
    this.contextStore.clear()
    this.dialogStore.clear()
    this.renameStore.clear()
  }

  // Connections

  private syncConnections(): void {
    if (this.disposed) return
    const list = this.connections.getSnapshot().filter(connection => connection.inExplorer !== false), ids = new Set(list.map(connection => connection.id))
    const labels = connectionLabels(list)
    const targets = new Set(list.flatMap(connection => connection.targetId ? [connection.targetId] : []))
    const retained = new Map(this.roots.flatMap(id => { const root = this.nodes.get(id); return root?.targetId ? [[root.targetId, id] as const] : [] }))
    const selectedRoot = this.selected === undefined ? undefined : this.rootOf(this.nodes.get(rowOwner(this.selected)))
    let removedAt = -1
    let topologyChanged = false
    for (const [connectionId, rootId] of [...this.rootByConnection]) {
      const root = this.nodes.get(rootId)
      if (ids.has(connectionId) || (root?.targetId && targets.has(root.targetId))) continue
      if (selectedRoot?.id === rootId) removedAt = this.roots.indexOf(rootId)
      this.removeRoot(connectionId, rootId)
      topologyChanged = true
    }
    const roots: number[] = [], added: number[] = []
    for (const connection of list) {
      const available = connectionAvailable(connection)
      const existing = this.rootByConnection.get(connection.id) ?? (connection.targetId ? retained.get(connection.targetId) : undefined)
      if (existing === undefined) {
        const id = this.addRoot(connection, labels.get(connection.id)!)
        roots.push(id)
        if (available) added.push(id)
        topologyChanged = true
        continue
      }
      const root = this.nodes.get(existing)!
      const changedHandle = root.connectionId !== connection.id
      if (changedHandle) {
        this.markLost(root)
        topologyChanged = true
        const previousId = root.connectionId, filters = this.filters.get(previousId)
        if (filters) { this.filterCount -= filters.size; this.filters.delete(previousId) }
        const session = this.sessionProjects.get(previousId)
        if (session) { this.sessionProjects.delete(previousId); this.sessionProjects.set(connection.id, session) }
        this.rootByConnection.delete(previousId)
        this.agentNodes.delete(previousId)
        root.connectionId = connection.id
        this.rootByConnection.set(connection.id, root.id)
      }
      if (!available && !root.lost) { this.markLost(root); topologyChanged = true }
      else if (available && root.lost) {
        root.lost = false
        root.hasChildren = true
        root.generation++
        added.push(root.id)
        topologyChanged = true
      }
      this.updateRoot(root, connection, labels.get(connection.id)!)
      roots.push(existing)
    }
    this.roots = roots
    this.syncFolderGrouping()
    if (removedAt >= 0) this.selected = roots[Math.min(removedAt, roots.length - 1)]
    if (this.selected === undefined && roots.length) this.selected = added[0] ?? roots[0]
    if (topologyChanged && !this.multiSelected.length) this.multiSelectNotice = undefined
    this.pruneMultiSelected()
    this.pruneFilterDialog()
    for (const id of added) if (this.nodes.get(id)?.hasChildren) this.openRoot(id)
    this.invalidate()
    // A seek on a server that went away ends now, not when a load that will never come settles.
    if (this.seeking) this.advanceSeek()
  }
  private updateSubtreeLevels(node: TreeNode, level: number): void {
    if (node.level === level) return
    node.level = level
    node.rev++
    if (!node.children) return
    for (const child of node.children) this.updateSubtreeLevels(child, level + 1)
  }
  /** Rebuilds top-level Connection Folder grouping (`this.topRoots`) without disturbing loaded server subtrees. */
  private syncFolderGrouping(): void {
    const state = this.connectionFolders?.getSnapshot()
    const active = this.groupedByFolder && !!state && state.folders.length > 0
    if (!active) {
      if (this.connectionFolderNodes.size) {
        const selectedNode = this.selected === undefined ? undefined : this.nodes.get(rowOwner(this.selected))
        for (const folderId of this.connectionFolderNodes.values()) {
          const folderNode = this.nodes.get(folderId)
          if (folderNode) {
            folderNode.children = undefined
            folderNode.descendants = 0
            this.bury(folderId)
          }
        }
        this.connectionFolderNodes.clear()
        if (selectedNode?.syntheticKind === 'connectionFolder') this.selected = this.roots[0]
      }
      for (const rootId of this.roots) {
        const server = this.nodes.get(rootId)
        if (!server) continue
        server.parent = 0
        this.updateSubtreeLevels(server, 1)
      }
      this.topRoots = [...this.roots]
      return
    }
    const grouped = this.groupedServers(state)
    const keptFolderIds = new Set<string>()
    const nextTopRoots: number[] = [], opened = new Set<string>()
    for (const { folder, items } of grouped.groups) {
      keptFolderIds.add(folder.id)
      let folderNodeId = this.connectionFolderNodes.get(folder.id)
      let folderNode = folderNodeId === undefined ? undefined : this.nodes.get(folderNodeId)
      if (!folderNode || folderNode.detached) {
        folderNode = this.createNode(0, '', serverRef, 'folder', undefined, 0, folder.name, 'folder')
        folderNode.syntheticKind = 'connectionFolder'
        folderNode.connectionFolderId = folder.id
        folderNode.load = 'loaded'
        this.connectionFolderNodes.set(folder.id, folderNode.id)
        folderNodeId = folderNode.id
      }
      folderNode.parent = 0
      folderNode.level = 1
      folderNode.label = folder.name
      folderNode.lower = folder.name.toLocaleLowerCase()
      folderNode.expanded = !folder.collapsed
      folderNode.hasChildren = items.length > 0
      folderNode.children = [...items]
      folderNode.total = items.length
      folderNode.connectionFolderLiveCount = items.filter(server => !server.lost).length
      // The total Connect shows: the saved connections that have no server in the tree belong to the folder too.
      for (const server of items) { const key = this.folderMemberKeyFor(server.connectionId); if (key) opened.add(key) }
      folderNode.connectionFolderTotal = items.length + (this.connectionFolders?.savedMembers?.(folder.id).filter(key => !opened.has(key)).length ?? 0)
      let descendants = 0
      for (const server of items) {
        server.parent = folderNode.id
        this.updateSubtreeLevels(server, 2)
        descendants += 1 + server.descendants
      }
      folderNode.descendants = descendants
      folderNode.rev++
      nextTopRoots.push(folderNode.id)
    }
    for (const [folderId, nodeId] of [...this.connectionFolderNodes]) {
      if (keptFolderIds.has(folderId)) continue
      this.connectionFolderNodes.delete(folderId)
      const stale = this.nodes.get(nodeId)
      if (stale) {
        stale.children = undefined
        stale.descendants = 0
        this.bury(nodeId)
      }
      if (this.selected !== undefined && rowOwner(this.selected) === nodeId) this.selected = this.roots[0]
    }
    for (const server of grouped.ungrouped) {
      server.parent = 0
      this.updateSubtreeLevels(server, 1)
      nextTopRoots.push(server.id)
    }
    this.topRoots = nextTopRoots
    // Those not known to be saved too: one connected since the library was read may be.
    void this.connectionFolders?.seekSaved?.(Object.keys(state.assignments).filter(key => !opened.has(key) && keptFolderIds.has(state.assignments[key])), opened)
  }
  private pinnedObjectHasChildren(kind: NodeKind, subtype?: TreeNode['subtype']): boolean {
    const spec = kindSpecs[kind]
    if (!spec) return false
    const folders = (subtype && spec.subtypeFolders?.[subtype]) ?? spec.folders
    return folders.length > 0 || !!spec.list || !!(spec.singletons && spec.singletons.length > 0)
  }
  private isUnderPinnedFolder(node: TreeNode): boolean {
    return node.syntheticKind === 'pinnedFolder' || !!node.pinnedItem || !!node.underPinned
  }
  private canonicalKeyOf(node: TreeNode): string | undefined {
    if (node.syntheticKind !== undefined || node.pinnedItem || node.underPinned) return undefined
    if (node.ref.type !== 'object' || node.ref.object.kind === 'server') return undefined
    return `${node.connectionId}\0${pinObjectPathKey(node.ref.object)}`
  }
  private clearPinnedItemsForConnection(connectionId: string): void {
    const prefix = `${connectionId}\0`
    for (const key of [...this.pinnedItemsByKey.keys()]) {
      if (key.startsWith(prefix)) this.pinnedItemsByKey.delete(key)
    }
  }
  private findCanonicalNode(connectionId: string, object: ObjectRef): TreeNode | undefined {
    const key = `${connectionId}\0${pinObjectPathKey(object)}`
    const node = this.canonicalNodesByKey.get(key)
    if (!node) return undefined
    if (node.detached || !this.attached(node)) {
      this.canonicalNodesByKey.delete(key)
      return undefined
    }
    return node
  }
  private canonicalFolderFor(connectionId: string, object: ObjectRef): number | undefined {
    const dbOwner: ObjectRef | undefined = object.database ? { kind: 'database', name: object.database } : undefined
    switch (object.kind) {
      case 'database': return this.folderNode(connectionId, { kind: 'server' }, 'databases')
      case 'login': return this.folderNode(connectionId, { kind: 'server' }, 'logins')
      case 'credential': return this.folderNode(connectionId, { kind: 'server' }, 'credentials')
      case 'serverTrigger': return this.folderNode(connectionId, { kind: 'server' }, 'serverTriggers')
      case 'agentJob': return this.folderNode(connectionId, { kind: 'agent' }, 'agentJobs')
      case 'agentAlert': return this.folderNode(connectionId, { kind: 'agent' }, 'agentAlerts')
      case 'agentOperator': return this.folderNode(connectionId, { kind: 'agent' }, 'agentOperators')
      case 'agentProxy': return this.folderNode(connectionId, { kind: 'agent' }, 'agentProxies')
      case 'table': return dbOwner ? this.folderNode(connectionId, dbOwner, 'tables') : undefined
      case 'view': return dbOwner ? this.folderNode(connectionId, dbOwner, 'views') : undefined
      case 'procedure': return dbOwner ? this.folderNode(connectionId, dbOwner, 'storedProcedures') : undefined
      case 'function': return dbOwner ? this.folderNode(connectionId, dbOwner, 'functions') : undefined
      case 'synonym': return dbOwner ? this.folderNode(connectionId, dbOwner, 'synonyms') : undefined
      case 'sequence': return dbOwner ? this.folderNode(connectionId, dbOwner, 'sequences') : undefined
      case 'user': return dbOwner ? this.folderNode(connectionId, dbOwner, 'users') : undefined
      default: return undefined
    }
  }
  private copyLiveMetadataToPinned(pinned: TreeNode, canonical: TreeNode): boolean {
    let changed = false
    if (pinned.status !== canonical.status) { pinned.status = canonical.status; changed = true }
    if (pinned.connectDenied !== canonical.connectDenied) { pinned.connectDenied = canonical.connectDenied; changed = true }
    if (pinned.jobId !== canonical.jobId) { pinned.jobId = canonical.jobId; changed = true }
    if (pinned.jobCategory !== canonical.jobCategory) { pinned.jobCategory = canonical.jobCategory; changed = true }
    if (pinned.created !== canonical.created) { pinned.created = canonical.created; changed = true }
    if (pinned.database !== canonical.database) { pinned.database = canonical.database; changed = true }
    if (pinned.listedAt !== canonical.listedAt) { pinned.listedAt = canonical.listedAt; changed = true }
    if (pinned.bigQueryProjectRole !== canonical.bigQueryProjectRole) { pinned.bigQueryProjectRole = canonical.bigQueryProjectRole; changed = true }
    if (changed) pinned.rev++
    return changed
  }
  private syncPinnedMetadataFromCanonical(canonical: TreeNode): void {
    if (!this.pinnedItemsByKey.size || canonical.ref.type !== 'object' || canonical.syntheticKind !== undefined || canonical.pinnedItem) return
    if (this.isUnderPinnedFolder(canonical)) return
    const pinned = this.pinnedItemsByKey.get(`${canonical.connectionId}\0${pinObjectPathKey(canonical.ref.object)}`)
    if (pinned && !pinned.detached) this.copyLiveMetadataToPinned(pinned, canonical)
  }
  /** Reconciles the synthetic Pinned folder at index 0 of a connected server's children. */
  private syncPinnedFolder(root: TreeNode): void {
    const existingId = this.pinnedFolderByServer.get(root.id)
    const existing = existingId === undefined ? undefined : this.nodes.get(existingId)
    if (root.lost || !this.attached(root) || root.children === undefined) {
      if (existing && !existing.detached && root.children?.includes(existing)) {
        this.detach(root, [existing])
        root.rev++
      }
      this.clearPinnedItemsForConnection(root.connectionId)
      this.pinnedFolderByServer.delete(root.id)
      this.lastSyncedPinsByServer.delete(root.id)
      this.lastSyncedServerKey.delete(root.id)
      return
    }
    const serverKey = this.serverKeyFor(root.connectionId)
    const pins = this.pins?.pinsFor(serverKey) ?? []
    if (!pins.length) {
      if (existing && !existing.detached) {
        this.detach(root, [existing])
        root.rev++
      }
      this.clearPinnedItemsForConnection(root.connectionId)
      this.pinnedFolderByServer.delete(root.id)
      this.lastSyncedPinsByServer.set(root.id, pins)
      this.lastSyncedServerKey.set(root.id, serverKey)
      return
    }
    let folder = existing && !existing.detached ? existing : undefined
    let folderCreated = false
    if (!folder) {
      folder = this.createNode(root.id, root.connectionId, serverRef, 'folder', undefined, root.level, 'Pinned', 'folder')
      folder.syntheticKind = 'pinnedFolder'
      folder.hasChildren = true
      folder.expanded = !(this.pins?.isCollapsed(serverKey) ?? false)
      folder.load = 'loaded'
      folder.children = []
      this.pinnedFolderByServer.set(root.id, folder.id)
      folderCreated = true
    } else {
      folder.parent = root.id
      folder.connectionId = root.connectionId
      folder.level = root.level + 1
      folder.expanded = !(this.pins?.isCollapsed(serverKey) ?? false)
      folder.hasChildren = true
      folder.load = 'loaded'
    }
    const previousChildren = folder.children ?? []
    const byKey = new Map<string, TreeNode>()
    for (const child of previousChildren) if (child.pinKey) byKey.set(child.pinKey, child)
    this.clearPinnedItemsForConnection(root.connectionId)
    const nextChildren: TreeNode[] = []
    let addedChildren = 0
    for (const pin of pins) {
      const reused = byKey.get(pin.key)
      let child: TreeNode
      if (reused) {
        byKey.delete(pin.key)
        reused.connectionId = root.connectionId
        reused.label = pin.label
        reused.lower = pin.label.toLocaleLowerCase()
        reused.icon = pin.icon
        reused.subtype = pin.subtype
        reused.sublabel = pin.sublabel
        this.updateSubtreeLevels(reused, folder.level + 1)
        reused.rev++
        child = reused
      } else {
        child = this.createNode(folder.id, root.connectionId, { type: 'object', object: pin.ref }, pin.ref.kind, undefined, folder.level, pin.label, pin.icon, true)
        child.subtype = pin.subtype
        child.sublabel = pin.sublabel
        child.pinnedItem = true
        child.pinKey = pin.key
        child.hasChildren = this.pinnedObjectHasChildren(pin.ref.kind, pin.subtype)
        addedChildren++
      }
      if (child.kind === 'bqProject' && pin.ref.name) {
        child.bigQueryProjectRole = this.bigQueryProjectRoleOf(root.connectionId, pin.ref.name)
      }
      const canonical = this.findCanonicalNode(root.connectionId, pin.ref)
      if (canonical) this.copyLiveMetadataToPinned(child, canonical)
      this.pinnedItemsByKey.set(`${root.connectionId}\0${pin.key}`, child)
      nextChildren.push(child)
    }
    const removedChildren = [...byKey.values()]
    folder.children = nextChildren
    folder.total = nextChildren.length
    if (addedChildren) this.addDescendants(folder, addedChildren)
    if (removedChildren.length) this.detach(folder, removedChildren, false)
    folder.rev++
    // Place Pinned first under the server root.
    const rest = root.children.filter(child => child !== folder && child.syntheticKind !== 'pinnedFolder')
    root.children = [folder, ...rest]
    if (folderCreated) this.addDescendants(root, 1)
    root.rev++
    this.lastSyncedPinsByServer.set(root.id, pins)
    this.lastSyncedServerKey.set(root.id, serverKey)
  }
  private samePinList(a: readonly PinnedExplorerObject[] | undefined, b: readonly PinnedExplorerObject[]): boolean {
    if (a === b) return true
    if (!a || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      const left = a[i], right = b[i]
      if (left === right) continue
      if (left.key !== right.key || left.label !== right.label || left.icon !== right.icon || left.subtype !== right.subtype || left.sublabel !== right.sublabel) return false
    }
    return true
  }
  private pinsChanged(): void {
    let visualChanged = false
    for (const rootId of this.roots) {
      const root = this.nodes.get(rootId)
      if (!root || root.lost || root.children === undefined) continue
      const serverKey = this.serverKeyFor(root.connectionId)
      const pins = this.pins?.pinsFor(serverKey) ?? []
      const existingId = this.pinnedFolderByServer.get(root.id)
      const folder = existingId === undefined ? undefined : this.nodes.get(existingId)
      const sameServer = this.lastSyncedServerKey.has(root.id) && this.lastSyncedServerKey.get(root.id) === serverKey
      if (sameServer && this.samePinList(this.lastSyncedPinsByServer.get(root.id), pins)) {
        if (!pins.length && (!folder || folder.detached)) continue
        if (folder && !folder.detached && root.children[0] === folder) {
          const wantExpanded = !(this.pins?.isCollapsed(serverKey) ?? false)
          if (folder.expanded !== wantExpanded) {
            folder.expanded = wantExpanded
            folder.rev++
            visualChanged = true
          }
          continue
        }
      }
      this.syncPinnedFolder(root)
      visualChanged = true
    }
    if (visualChanged) this.invalidate()
    this.updateContext()
  }
  private connectionFoldersChanged(): void {
    this.syncFolderGrouping()
    this.invalidate()
    this.updateContext()
  }
  private folderGroupingChanged(): void {
    const grouped = !!this.folderGrouping?.get()
    if (grouped === this.groupedByFolder) return
    this.groupedByFolder = grouped
    this.syncFolderGrouping()
    this.announce(grouped ? 'Connections grouped by folder' : 'Connections no longer grouped by folder')
    this.updateContext()
    this.invalidate()
  }
  /**
   * A server that just became available restores the expansion its last close or disconnect left, as far as the nodes
   * are still there; a server connected for the first time opens to its first level.
   */
  private openRoot(id: number): void {
    const root = this.nodes.get(id)
    if (!root) return
    const saved = this.takeExpansion(root)
    if (saved === undefined) { this.expand(id, 'user'); return }
    const keys = new Set(saved)
    // A collapsed server restores nothing below it: only what was showing was kept.
    if (!keys.delete(expansionKey(root.ref))) return
    if (keys.size) this.restoring.set(id, { keys, parents: new Set([id]) })
    this.expand(id, 'user')
  }
  private takeExpansion(root: TreeNode): readonly string[] | undefined {
    const targetId = root.targetId
    if (!targetId) return undefined
    const remembered = this.remembered.get(targetId)
    this.remembered.delete(targetId)
    if (remembered) { this.consumed.add(targetId); return remembered }
    if (this.consumed.has(targetId)) return undefined
    this.consumed.add(targetId)
    return this.targets?.savedExplorerExpansion(targetId)
  }
  /** The server's expanded nodes that show (every ancestor expanded), outermost first, then those a restore has yet to find. */
  private expandedKeys(root: TreeNode): string[] {
    return root.expanded ? [expansionKey(root.ref), ...this.expandedBelow(root)] : [...this.restoring.get(root.id)?.keys ?? []]
  }
  /** The expanded nodes below `top` that show while it is expanded, outermost first, then those a restore there has yet to find. */
  private expandedBelow(top: TreeNode): string[] {
    const keys: string[] = [], queue = [top]
    for (let at = 0; at < queue.length; at++) {
      for (const child of queue[at].children ?? []) if (child.expanded && !child.syntheticKind) { keys.push(expansionKey(child.ref)); queue.push(child) }
    }
    for (const [id, restoring] of this.restoring) if (this.within(id, top.id)) keys.push(...restoring.keys)
    return keys
  }
  /**
   * Each server's expanded nodes by target id, for the workspace the session keeps (`withExplorerExpansion`): a connected
   * server's as they show, a disconnected one's as it was left, and one not connected this run what the start restored.
   */
  savedExpansion(): ReadonlyMap<string, readonly string[] | null> {
    const saved = new Map<string, readonly string[] | null>()
    // Removed from Explorer and not back: nothing is kept (null), so a later return opens it as a new connection does.
    for (const targetId of this.removedTargets) saved.set(targetId, null)
    for (const id of this.roots) {
      const root = this.nodes.get(id), targetId = root?.targetId
      if (!root || !targetId) continue
      saved.delete(targetId)
      if (!root.lost) saved.set(targetId, this.expandedKeys(root))
      else if (this.remembered.has(targetId)) saved.set(targetId, this.remembered.get(targetId)!)
      else if (!this.consumed.has(targetId)) {
        // Not connected this run: it keeps what the start restored for it (an older file's servers stay collapsed).
        const kept = this.targets?.savedExplorerExpansion(targetId)
        if (kept) saved.set(targetId, kept)
      }
    }
    return saved
  }
  /** The user took over a server's expansion: its restore expands nothing more, and its pending keys are not saved. */
  private endRestore(rootId: number): void {
    if (!this.restoring.size && !this.restoreQueue.length) return
    for (const id of [...this.restoring.keys()]) if (id === rootId || this.rootOf(this.nodes.get(id))?.id === rootId) this.restoring.delete(id)
    this.restoreQueue = this.restoreQueue.filter(node => this.rootOf(node)?.id !== rootId)
  }
  /** A row a page brought: the restore expands it after the page when the saved expansion names it. */
  private restoreChild(parent: TreeNode, node: TreeNode): void {
    let key: string | undefined
    for (const [topId, restoring] of this.restoring) {
      if (!restoring.parents.has(parent.id)) continue
      key ??= expansionKey(node.ref)
      if (restoring.select === key) { restoring.select = undefined; restoring.found = node.id }
      if (restoring.keys.delete(key) && node.hasChildren) { restoring.parents.add(node.id); this.restoreQueue.push(node) }
      if (!restoring.keys.size && restoring.select === undefined && restoring.found === undefined) this.restoring.delete(topId)
    }
  }
  /**
   * Selects again the row a regrouping took away, once its page is in. Only while the selection is where losing a row left
   * it, on a row above: one that is still there, or that the user has made since (the database itself included), stays.
   */
  private reselectRestored(): void {
    for (const [topId, restoring] of this.restoring) {
      const { found } = restoring
      // While a database's later pages are due, the row selected now may be one they are about to remove.
      if (found === undefined || this.states.get(topId)?.reconciling) continue
      restoring.found = undefined
      const node = this.nodes.get(found)
      if (node && this.attached(node) && this.selected !== undefined && this.selected === this.fellBackTo && this.selected !== found && this.within(found, rowOwner(this.selected)) && this.within(rowOwner(this.selected), topId)) {
        this.selected = found
        this.fellBackTo = undefined
        this.reveals++
      }
      if (!restoring.keys.size || !restoring.parents.size) this.restoring.delete(topId)
    }
  }
  private flushRestore(): void {
    while (this.restoreQueue.length) {
      const queue = this.restoreQueue
      this.restoreQueue = []
      for (const node of queue) {
        if (!node.expanded) this.expand(node.id, 'background')
        // Rows it already held (no page to wait for) are matched now.
        if (this.running.has(node.id) || !node.children) continue
        for (const child of node.children) this.restoreChild(node, child)
        this.restoreLoaded(node)
      }
    }
    this.reselectRestored()
  }
  /**
   * Forgets nodes a restore waits on that can no longer bring rows: gone from the tree (Group by Schema moved its folders, a
   * refresh dropped it) or collapsed with nothing loading or queued. A restore left waiting on none of its nodes ends.
   */
  private pruneRestores(): void {
    for (const [topId, restoring] of this.restoring) {
      for (const id of restoring.parents) {
        const node = this.nodes.get(id)
        if (!node || !this.attached(node) || (!node.expanded && !this.running.has(id) && !this.restoreQueue.includes(node))) restoring.parents.delete(id)
      }
      if (!restoring.parents.size && restoring.found === undefined) this.restoring.delete(topId)
    }
  }
  /**
   * A node the restore expanded has all its rows (or failed): no key below it can still arrive. Once every such node has,
   * the keys left name nodes that are gone (a dropped database, Group by Schema changed), so the restore ends without
   * saving them again or expanding a same-named object a later refresh brings.
   */
  private restoreLoaded(node: TreeNode): void {
    for (const [topId, restoring] of this.restoring) {
      if (!restoring.parents.delete(node.id) || restoring.parents.size) continue
      // A row to select again that has arrived is selected when this page's rows are all in.
      if (restoring.found === undefined) this.restoring.delete(topId)
      else restoring.keys.clear()
    }
  }

  private isFolderGroupingActive(): boolean {
    return this.groupedByFolder && (this.connectionFolders?.getSnapshot().folders.length ?? 0) > 0
  }
  /** Where a server row stands among its visible siblings (its Connection Folder or ungrouped list when grouped, else all servers); undefined for any other row. */
  serverPlace(rowId: number): { readonly index: number; readonly count: number } | undefined {
    const node = this.nodes.get(rowId)
    if (!node || node.kind !== 'server' || !this.attached(node)) return undefined
    if (this.isFolderGroupingActive()) {
      const parent = node.parent ? this.nodes.get(node.parent) : undefined
      if (parent?.syntheticKind === 'connectionFolder') {
        const siblings = parent.children ?? []
        const index = siblings.indexOf(node)
        return index < 0 ? undefined : { index, count: siblings.length }
      }
      if (!this.targets) return undefined
      const ungrouped = this.topRoots.filter(id => this.nodes.get(id)?.kind === 'server')
      const index = ungrouped.indexOf(rowId)
      return index < 0 ? undefined : { index, count: ungrouped.length }
    }
    const index = this.targets ? this.roots.indexOf(rowId) : -1
    return index < 0 ? undefined : { index, count: this.roots.length }
  }
  /** Moves a server row to `to` among its siblings (Move Up, Move Down, a drag); keeps folder order when grouped, else workspace order. */
  moveServer(rowId: number, to: number): boolean {
    const place = this.serverPlace(rowId), node = this.nodes.get(rowId)
    if (!place || !node || !Number.isFinite(to)) return false
    const at = Math.max(0, Math.min(place.count - 1, Math.trunc(to)))
    if (at === place.index) return false
    if (this.isFolderGroupingActive()) {
      const parent = node.parent ? this.nodes.get(node.parent) : undefined
      if (parent?.syntheticKind === 'connectionFolder' && parent.connectionFolderId) {
        const serverKey = this.folderMemberKeyFor(node.connectionId)
        if (!serverKey || !this.connectionFolders?.reorderConnection) return false
        const siblingKeys = (parent.children ?? []).map(child => this.folderMemberKeyFor(child.connectionId)).filter((key): key is string => !!key)
        if (!this.connectionFolders.reorderConnection(parent.connectionFolderId, serverKey, at, siblingKeys)) return false
        this.announce(`Moved ${node.label} to position ${at + 1} of ${place.count}`)
        if (this.selected === rowId) this.reveals++
        this.invalidate()
        return true
      }
      if (!this.targets) return false
      const ungrouped = this.topRoots.filter(id => id !== rowId && this.nodes.get(id)?.kind === 'server')
      ungrouped.splice(at, 0, rowId)
      const ids = ungrouped.map(id => this.nodes.get(id)?.targetId)
      if (ids.some(id => !id) || !this.targets.reorder(ids as string[])) return false
      this.announce(`Moved ${node.label} to position ${at + 1} of ${place.count}`)
      if (this.selected === rowId) this.reveals++
      this.invalidate()
      return true
    }
    const order = this.roots.filter(id => id !== rowId)
    order.splice(at, 0, rowId)
    const ids = order.map(id => this.nodes.get(id)?.targetId)
    if (ids.some(id => !id) || !this.targets!.reorder(ids as string[])) return false
    this.announce(`Moved ${node.label} to position ${at + 1} of ${place.count}`)
    // Alt+Up/Down can carry the selected server past the rows on screen: the tree scrolls it back into view.
    if (this.selected === rowId) this.reveals++
    this.invalidate()
    return true
  }

  private addRoot(connection: LiveConnection, name: ConnectionLabel): number {
    const node = this.createNode(0, connection.id, serverRef, 'server', undefined, 0, name.shortLabel, 'server')
    node.targetId = connection.targetId
    this.updateRoot(node, connection, name)
    node.hasChildren = connectionAvailable(connection)
    node.lost = !connectionAvailable(connection)
    node.lastUsed = ++this.clock
    this.rootByConnection.set(connection.id, node.id)
    return node.id
  }
  private updateRoot(node: TreeNode, connection: LiveConnection, name: ConnectionLabel): void {
    node.targetId = connection.targetId ?? node.targetId
    node.connectionLifecycle = connection.lifecycle
    const label = name.shortLabel
    node.label = label
    node.lower = label.toLocaleLowerCase()
    node.sublabel = serverSublabel(connection)
    node.sqlIdentity = name.sqlIdentity
    const own = name.sharedAlias ? serverNameParts(connection.server) : ownServerName(connection)
    node.brief = name.sqlIdentity
      ? [name.sqlIdentity, own ? own.domain : connection.server, name.sharedAlias && connection.displayName].filter(Boolean).join(' · ')
      : serverBrief(connection)
    node.serverName = name.sqlIdentity ? own ?? { name: connection.displayName || connection.server }
      : label === (connection.displayName || connection.server) ? own : { name: label }
    const facts = [name.detail, connection.displayName ? connection.server : '', connection.engineEdition !== undefined && (cloudEngineEditions as readonly number[]).includes(connection.engineEdition) ? 'Only databases can be browsed on this edition.' : '']
    node.detail = facts.filter(Boolean).join(' · ') || undefined
    node.rev++
  }
  private pruneFilterDialog(): void {
    const filtering = this.dialogStore.getSnapshot()
    if (filtering === undefined) return
    const target = this.nodes.get(filtering)
    if (!target || target.lost || !this.attached(target) || this.rootOf(target)?.lost) this.dialogStore.set(undefined)
  }

  private removeRoot(connectionId: string, rootId: number): void {
    this.abortWhere(task => task.connectionId === connectionId)
    this.endRestore(rootId)
    const targetId = this.nodes.get(rootId)?.targetId
    if (targetId) { this.remembered.delete(targetId); this.removedTargets.add(targetId) }
    const filters = this.filters.get(connectionId)
    if (filters) { this.filterCount -= filters.size; this.filters.delete(connectionId) }
    this.sessionProjects.delete(connectionId)
    this.agentNodes.delete(connectionId)
    this.clearPinnedItemsForConnection(connectionId)
    this.pinnedFolderByServer.delete(rootId)
    this.lastSyncedPinsByServer.delete(rootId)
    this.lastSyncedServerKey.delete(rootId)
    this.rootByConnection.delete(connectionId)
    this.roots = this.roots.filter(id => id !== rootId)
    this.bury(rootId)
  }
  /** Disconnect retains the server row, discarding metadata and every load owned by its former handle. */
  private markLost(root: TreeNode): void {
    // A row lost already (a reconnect under a new handle) has nothing showing: what it showed before stays remembered.
    if (root.targetId && !root.lost) this.remembered.set(root.targetId, this.expandedKeys(root))
    this.endRestore(root.id)
    // An expand on this server ends: its aborted load never settles, and the reconnect's own expand is not the user's.
    if (this.opened && this.within(this.opened.id, root.id)) this.opened = undefined
    this.abortWhere(task => task.connectionId === root.connectionId)
    this.agentNodes.delete(root.connectionId)
    this.clearPinnedItemsForConnection(root.connectionId)
    this.pinnedFolderByServer.delete(root.id)
    this.lastSyncedPinsByServer.delete(root.id)
    this.lastSyncedServerKey.delete(root.id)
    this.detach(root, root.children ?? [])
    Object.assign(root, { lost: true, hasChildren: false, expanded: false, children: undefined, load: 'none', more: 'none', cursor: undefined, total: undefined, error: undefined, connectionError: undefined, staticCount: 0, updatedAt: undefined, staleSince: undefined, note: undefined })
    root.generation++
    // A reconnect starts from fresh metadata, including rows a previous reconcile held.
    const state = this.state(root)
    state.pendingMode = state.retryMode = state.deep = state.held = state.reconciling = undefined
    root.rev++
    if (this.selected !== undefined && this.within(rowOwner(this.selected), root.id)) this.selected = root.id
  }

  private endSeek(outcome: SeekOutcome): void {
    const seeking = this.seeking
    if (!seeking) return
    this.seeking = undefined
    seeking.resolve(outcome)
  }
  /** Takes the seek as far as the loaded tree goes, then waits for the load it needs, or ends it. */
  private advanceSeek(): void {
    const seeking = this.seeking
    if (!seeking || this.disposed) return
    const rootId = this.rootByConnection.get(seeking.connectionId), root = rootId === undefined ? undefined : this.nodes.get(rootId)
    if (!root || root.lost) return this.endSeek({ ok: false, message: 'Object Explorer is not connected to this server.' })
    const { steps, keys } = seeking.paths[seeking.at]
    let node = root
    for (let at = 0; at < steps.length; at++) {
      const step = steps[at], key = keys[at]
      const child = node.children?.find(candidate => this.isStep(candidate, step, key))
      if (child) { node = child; continue }
      const reason = this.seekBelow(node, step)
      if (reason === undefined) return
      seeking.reason ??= reason
      if (++seeking.at < seeking.paths.length) return this.advanceSeek()
      return this.endSeek({ ok: false, message: seeking.reason })
    }
    this.seeking = undefined
    this.reveal(node.id)
    seeking.resolve({ ok: true, nodeId: node.id })
  }
  /** The nodes a running reveal has walked down so far on its current path, from the server to the node it waits on. */
  private seekWalk(): number[] {
    const seeking = this.seeking
    const rootId = seeking && this.rootByConnection.get(seeking.connectionId), root = rootId === undefined ? undefined : this.nodes.get(rootId)
    if (!seeking || !root) return []
    const { steps, keys } = seeking.paths[seeking.at]
    const walk = [root.id]
    let node = root
    for (let at = 0; at < steps.length; at++) {
      const child = node.children?.find(candidate => this.isStep(candidate, steps[at], keys[at]))
      if (!child) break
      walk.push(child.id)
      node = child
    }
    return walk
  }
  private isStep(candidate: TreeNode, step: ExplorerNodeRef, key: string): boolean {
    if (candidate.syntheticKind !== undefined || candidate.pinnedItem) return false
    if (candidate.ref.type !== step.type) return false
    if (step.type === 'folder' ? candidate.folder !== step.folder : candidate.ref.type === 'object' && candidate.ref.object.name !== step.object.name) return false
    return refKey(candidate.connectionId, candidate.ref) === key
  }
  /** Starts the load that may bring `step` below `node`, and answers undefined to wait for it; else why it cannot arrive. */
  private seekBelow(node: TreeNode, step: ExplorerNodeRef): string | undefined {
    const what = step.type === 'folder' ? folderSpecs[step.folder].label : step.object.schema !== undefined && step.object.parent === undefined ? `${step.object.schema}.${step.object.name}` : step.object.name ?? 'the object'
    if (node.lost || !this.attached(node)) return 'Object Explorer is not connected to this server.'
    if (node.load === 'error') return `Object Explorer could not list ${node.label}: ${node.error?.message ?? 'the listing failed.'}`
    if (node.more === 'error') return `Object Explorer could not load more of ${node.label}: ${node.error?.message ?? 'the listing failed.'}`
    if (!node.hasChildren) return `${displayText(what)} is not in ${node.label}. Refresh Object Explorer, then try again.`
    if (this.running.has(node.id)) return undefined
    if (!node.expanded || node.load === 'none' || node.load === 'loading') {
      this.expand(node.id, 'user')
      return this.running.has(node.id) || node.load === 'loaded' ? undefined : `Object Explorer could not list ${node.label}.`
    }
    if (node.cursor) {
      this.state(node).budgetExempt = true
      node.more = 'auto'
      node.rev++
      this.loadMore(node, 'user')
      this.invalidate()
      return undefined
    }
    const filtered = node.kind === 'folder' && this.filters.get(node.connectionId)?.has(refKey(node.connectionId, node.ref))
    if (filtered) return `A filter on ${node.label} hides ${displayText(what)}. Remove it, then try again.`
    if (node.more === 'capped') return `${node.label} stopped at ${count(this.limits.folderCap)} items (its cap). Filter it by name to find ${displayText(what)}.`
    return `${displayText(what)} is not in ${node.label}. Refresh Object Explorer, then try again.`
  }

  // Loading

  /** A node whose listing came back empty and closed: nothing to follow, and a reconcile that opens it again later (Varia's own DDL) is not the user's expand. */
  private forgetOpened(node: TreeNode): void { if (this.opened?.id === node.id && !this.opened.chain) this.opened = undefined }
  /** Walks an auto-expand on from the node it has reached once that node's children are in. */
  private advanceOpen(): void {
    const opened = this.opened
    if (!opened?.chain) return
    for (;;) {
      const node = this.nodes.get(opened.id)
      if (!node || !this.attached(node) || this.selected !== opened.selected) { this.opened = undefined; return }
      // A level the walk expanded that came back empty collapses (`firstPage`): it is where the walk ends.
      if (!node.expanded) { if (node.hasChildren || node.id === opened.start) { this.opened = undefined; return } break }
      // Wait for the first page; a folder with more pages to come has more than one child.
      if (node.load === 'none' || node.load === 'loading') return
      const children = node.children ?? [], only = children.length === 1 && !node.cursor ? children[0] : undefined
      // A folder listing only its System folder (Views in a database without views) ends there: system objects are not what the user came for.
      if (!only || node.load === 'error' || !only.hasChildren || only.lost || (only.folder !== undefined && systemFolders.has(only.folder))) break
      opened.id = only.id
      this.expand(only.id)
    }
    // The walk ends here: the node reached is selected if the walk went below the node the user expanded.
    const end = opened.id
    this.opened = { ...opened, chain: false }
    if (end !== opened.start) {
      // The walk's own selection, recorded first: any other one ends the walk (select).
      this.opened.selected = end
      this.select(end, { reveal: !opened.held, preserveMultiSelect: true })
    }
    // Nothing is left to follow below a level that came back empty, or once the user scrolled away.
    if (opened.held || !this.nodes.get(end)?.expanded) this.opened = undefined
    this.invalidate()
  }
  private ensureLoading(node: TreeNode, priority: LoadPriority): void {
    if (node.syntheticKind !== undefined) return
    if (!node.expanded || this.running.has(node.id)) return
    if (node.load === 'none' || node.load === 'loading') { const state = this.state(node); this.loadFirst(node, state.pendingMode ?? 'keep', priority, !!state.deep) }
    else if (node.more === 'auto' && node.cursor) this.capOrContinue(node)
  }
  private resumeStalled(): void {
    for (const id of [...this.stalled]) {
      const node = this.nodes.get(id)
      if (!node || !node.expanded || !this.attached(node)) { this.stalled.delete(id); continue }
      if (!this.visible(node) || this.reloadingAbove(node)) continue
      this.stalled.delete(id)
      this.ensureLoading(node, 'background')
    }
  }
  private params(node: TreeNode, cursor?: string): LoadTask['params'] {
    const filter = node.kind === 'folder' ? this.filters.get(node.connectionId)?.get(refKey(node.connectionId, node.ref)) : undefined
    return {
      node: node.ref, ...(node.ref.type === 'object' && node.subtype ? { subtype: node.subtype } : {}), ...(cursor ? { cursor } : {}), ...(filter ? { filter } : {}),
      ...(this.grouped && groupable(node) ? { groupBySchema: true as const } : {})
    }
  }
  /**
   * Group by Schema turned on or off: every database that has listed its children lists them again, deeply, behind the
   * user's own loads, so its folders and schema rows follow the setting; a collapsed one does when next expanded. A folder
   * that moved is a different node, so its children and expansion go; its filter stays with its ref, for when it is back,
   * and what was open and selected is kept for the setting's return (`regrouped`).
   */
  private groupingChanged(): void {
    const grouped = !!this.grouping?.get()
    if (grouped === this.grouped) return
    this.grouped = grouped
    for (const node of [...this.nodes.values()]) {
      if (node.kind !== 'database' || node.children === undefined || node.lost || !this.attached(node)) continue
      const listing = this.states.get(node.id)?.listing
      // Rows a switch back overtook are still the other arrangement's: they say nothing about the one being left.
      if (listing && listing.grouped !== grouped) {
        const selected = this.selected === undefined ? undefined : this.nodes.get(rowOwner(this.selected))
        listing.places.set(listing.grouped, { keys: this.expandedBelow(node), ...(selected && selected !== node && this.within(selected.id, node.id) ? { select: expansionKey(selected.ref) } : {}) })
      }
      // A collapsed database lists when the user next expands it, too late to move the selection.
      const place = node.expanded ? undefined : listing?.places.get(grouped)
      if (place?.select !== undefined) listing!.places.set(grouped, { keys: place.keys })
      this.reconcileNode(node, { deep: true }, 'background')
    }
    this.announce(grouped ? 'Objects grouped by schema' : 'Objects no longer grouped by schema')
    this.updateContext()
    this.invalidate()
  }
  /**
   * A database's first page is in: when it lists the other arrangement than before, the place left there is restored as a
   * reconnect restores a server's, row by row as the pages below arrive.
   */
  private regrouped(node: TreeNode, grouped: boolean): void {
    const state = this.state(node), before = state.listing
    if (!before) { state.listing = { grouped, places: new Map() }; return }
    const place = before.places.get(grouped)
    before.places.delete(grouped)
    if (before.grouped === grouped) return
    before.grouped = grouped
    if (place && (place.keys.length || place.select !== undefined)) this.restoring.set(node.id, { keys: new Set(place.keys), parents: new Set([node.id]), ...(place.select !== undefined ? { select: place.select } : {}) })
  }
  private loadFirst(node: TreeNode, mode: FirstMode, priority: LoadPriority, deep = false): void {
    const previous = this.running.get(node.id)
    if (previous) { this.running.delete(node.id); this.loader.abort(previous.task) }
    const state = this.state(node)
    state.pendingMode = mode
    state.deep = deep || undefined
    const running: Running = {
      mode, deep, task: this.loader.enqueue({ connectionId: node.connectionId, nodeId: node.id, generation: node.generation, params: this.params(node) }, priority, outcome => this.guard(() => this.settled(node.id, running, outcome)))
    }
    this.running.set(node.id, running)
    if (node.load !== 'loading') { node.load = 'loading'; node.rev++ }
    // Only the badge shows on a refreshed folder: its rows stay, so nothing moves. A refresh in the background stays silent.
    if ((!node.children?.length || priority === 'user') && state.loadingTimer === undefined) {
      state.loadingTimer = this.timers.setTimeout(() => {
        state.loadingTimer = undefined
        if (node.load !== 'loading' || node.showLoading) return
        node.showLoading = true
        node.rev++
        this.invalidate()
      }, this.limits.loadingRowDelayMs)
    }
  }
  private loadMore(node: TreeNode, priority: LoadPriority): void {
    if (!node.cursor || this.running.has(node.id)) return
    const running: Running = {
      mode: 'more', deep: false, task: this.loader.enqueue({ connectionId: node.connectionId, nodeId: node.id, generation: node.generation, params: this.params(node, node.cursor) }, priority, outcome => this.guard(() => this.settled(node.id, running, outcome)))
    }
    this.running.set(node.id, running)
  }
  /** Continues a folder in the background while it is expanded, below the folder cap and within the node budget. */
  private capOrContinue(node: TreeNode): void {
    if (!node.cursor) { node.more = 'none'; return }
    if (this.loadedCount(node) >= this.limits.folderCap) { node.cursor = undefined; node.more = 'capped'; return }
    node.more = 'auto'
    if (!node.expanded || this.running.has(node.id)) return
    if (!this.state(node).budgetExempt && this.size >= this.limits.nodeBudget && !this.evict()) {
      node.more = 'paused'
      this.announce(`Loading paused: Object Explorer holds ${count(this.limits.nodeBudget)} items`)
      return
    }
    this.loadMore(node, 'background')
  }

  private settled(nodeId: number, running: Running, outcome: LoadOutcome): void {
    if (this.running.get(nodeId) !== running) return
    this.running.delete(nodeId)
    if (this.restoring.size) this.pruneRestores()
    const node = this.nodes.get(nodeId)
    if (!node || node.generation !== running.task.generation || !this.attached(node)) return
    this.stopLoadingRow(node)
    const root = this.rootOf(node)
    if (outcome.ok && !outcome.result.error) {
      if (root?.connectionError) { root.connectionError = undefined; root.rev++ }
      const { nodes, total } = outcome.result
      if (node.kind === 'database' && running.mode !== 'more') this.regrouped(node, running.task.params.groupBySchema === true)
      if (running.mode === 'more') this.appendPage(node, nodes, outcome.result.cursor)
      else if (running.mode === 'reconcile') this.reconcileFirst(node, nodes, outcome.result.cursor, total, running.deep)
      else this.firstPage(node, nodes, outcome.result.cursor, total)
    } else {
      const error: NodeError = outcome.ok ? outcome.result.error! : outcome.error
      this.failed(node, error, running.mode, outcome.ok ? outcome.result.nodes : [])
      if (root && (outcome.ok ? error.code === 'CONNECTION_LOST' : outcome.connectionLost)) { root.connectionError = error; root.rev++ }
    }
    const deferBigQueryRestore = node.kind === 'server' && node.children !== undefined && !this.isBigQueryStarredLoaded(node.connectionId) && this.connectionOf(node.connectionId)?.options.provider === 'bigquery'
    if (this.restoring.size && (!node.cursor || node.more !== 'auto') && !deferBigQueryRestore) this.restoreLoaded(node)
    // The page may have detached nodes a restore waits on (a reconcile dropping rows, Group by Schema moving folders), whose
    // aborted loads never settle.
    if (this.restoring.size) this.pruneRestores()
    this.flushRestore()
    // Loads below a refreshed or filtered folder waited for its first page: gone with the old rows, or resumed now.
    if (running.mode !== 'more' && this.stalled.size) this.resumeStalled()
    this.enforceBudget()
    this.invalidate()
    this.advanceSeek()
    if (this.opened?.chain) this.advanceOpen()
  }
  private firstPage(node: TreeNode, wires: readonly WireNode[], cursor: string | undefined, total: number | undefined): void {
    const bigQueryWires = node.kind === 'server' ? this.bigQueryServerWiresFor(node.connectionId) : undefined
    const effectiveWires = bigQueryWires ?? wires
    const effectiveTotal = bigQueryWires ? bigQueryWires.length : total
    const effectiveCursor = bigQueryWires ? undefined : cursor
    const truncated = this.replaceChildren(node, effectiveWires)
    if (node.kind === 'server') this.syncPinnedFolder(node)
    const state = this.state(node)
    state.pendingMode = state.retryMode = state.deep = state.held = state.reconciling = undefined
    Object.assign(node, { total: effectiveTotal, cursor: truncated ? undefined : effectiveCursor, load: 'loaded', error: undefined, more: truncated ? 'capped' : 'none', updatedAt: this.now(), staleSince: undefined })
    const pinnedOwner = this.missingPinnedOwner(node)
    if (pinnedOwner && pinnedOwner.note?.label === '(missing)') { pinnedOwner.note = undefined; pinnedOwner.rev++ }
    node.rev++
    if (!node.children!.length && !node.cursor) {
      node.hasChildren = false
      node.expanded = false
      this.forgetOpened(node)
      this.announce(`${node.label}: no items`)
    } else if (effectiveCursor && effectiveTotal !== undefined && node.children!.length) this.announce(`${node.label}: loaded ${count(node.children!.length)} of ${count(effectiveTotal)}`)
    if (!truncated) this.capOrContinue(node)
  }
  private appendPage(node: TreeNode, wires: readonly WireNode[], cursor: string | undefined): void {
    const reconciling = this.states.get(node.id)?.reconciling
    const truncated = reconciling ? this.reconcileRows(node, reconciling, wires, cursor) : this.addChildren(node, wires)
    if (node.kind === 'server') this.syncPinnedFolder(node)
    node.cursor = truncated ? undefined : cursor
    node.error = undefined
    node.rev++
    if (!node.children?.length && !node.cursor) {
      node.hasChildren = false
      node.expanded = false
      this.forgetOpened(node)
      this.announce(`${node.label}: no items`)
    }
    if (truncated) node.more = 'capped'
    else this.capOrContinue(node)
  }
  /** A reconcile's first page: the old children wait to be matched by this page and the folder's later ones. */
  private reconcileFirst(node: TreeNode, wires: readonly WireNode[], cursor: string | undefined, total: number | undefined, deep: boolean): void {
    const bigQueryWires = node.kind === 'server' ? this.bigQueryServerWiresFor(node.connectionId) : undefined
    const effectiveWires = bigQueryWires ?? wires
    const effectiveTotal = bigQueryWires ? bigQueryWires.length : total
    const effectiveCursor = bigQueryWires ? undefined : cursor
    const oldChildren = node.kind === 'server'
      ? (node.children ?? []).filter(child => child.syntheticKind !== 'pinnedFolder')
      : node.children ?? []
    const reconciling: Reconciling = { old: oldChildren, next: 0, skipped: new Set(), takenAhead: new Set(), rows: [], added: 0, deep }
    const state = this.state(node)
    state.pendingMode = state.retryMode = state.deep = state.held = undefined
    state.reconciling = reconciling
    node.staticCount = effectiveWires.reduce((sum, wire) => sum + (wire.ref.type === 'folder' ? 1 : 0), 0)
    const truncated = this.reconcileRows(node, reconciling, effectiveWires, effectiveCursor)
    if (node.kind === 'server') this.syncPinnedFolder(node)
    Object.assign(node, { total: effectiveTotal, cursor: truncated ? undefined : effectiveCursor, load: 'loaded', error: undefined, more: truncated ? 'capped' : 'none', updatedAt: this.now(), staleSince: undefined })
    const pinnedOwner = this.missingPinnedOwner(node)
    if (pinnedOwner && pinnedOwner.note?.label === '(missing)') { pinnedOwner.note = undefined; pinnedOwner.rev++ }
    node.rev++
    if (!node.children!.length && !node.cursor) {
      node.hasChildren = false
      node.expanded = false
      this.forgetOpened(node)
      this.announce(`${node.label}: no items`)
    }
    if (!truncated) this.capOrContinue(node)
  }
  private bigQueryProjectRoleOf(connectionId: string, project: string): BigQueryProjectRole {
    if (this.isBigQueryProjectBilling(connectionId, project)) return 'billing'
    if (this.isBigQueryProjectStarred(connectionId, project)) return 'starred'
    return 'session'
  }
  /** BigQuery server children: billing project first, then starred projects (deduplicated), then session-only projects,
   * each group by name like every other Object Explorer list (not in the order projects were starred or added). */
  private bigQueryServerWiresFor(connectionId: string): WireNode[] | undefined {
    const connection = this.connectionOf(connectionId)
    if (!connection || connection.options.provider !== 'bigquery') return undefined
    const billing = connection.options.project
    const principal = bigQueryPrincipalOf(connection)
    const starred = [...this.bigQueryStarred?.starredFor(principal) ?? []].sort(compareProjectIds)
    const session = [...this.sessionProjects.get(connectionId) ?? []].sort(compareProjectIds)
    const seen = new Set<string>([billing])
    const wires: WireNode[] = [{
      ref: { type: 'object', object: { kind: 'bqProject', name: billing } },
      label: billing, icon: 'project', hasChildren: true, sublabel: 'billing project'
    }]
    for (const project of starred) {
      if (seen.has(project)) continue
      seen.add(project)
      wires.push({ ref: { type: 'object', object: { kind: 'bqProject', name: project } }, label: project, icon: 'project', hasChildren: true })
    }
    for (const project of session) {
      if (seen.has(project)) continue
      seen.add(project)
      wires.push({ ref: { type: 'object', object: { kind: 'bqProject', name: project } }, label: project, icon: 'project', hasChildren: true, detail: sessionProjectDetail })
    }
    return wires
  }
  /** Starred projects changed: reconcile every loaded BigQuery server node in place without disrupting expanded subtrees. */
  private starredChanged(): void {
    for (const rootId of this.roots) {
      const root = this.nodes.get(rootId)
      if (root && !root.lost) this.reconcileBigQueryProjects(root.connectionId)
    }
  }
  /** Reconciles a loaded BigQuery server's project children in memory so star/unstar and `ensureBigQueryProject` take effect immediately. */
  private reconcileBigQueryProjects(connectionId: string): void {
    this.pruneBigQuerySessionProjects(connectionId)
    const rootId = this.rootByConnection.get(connectionId), root = rootId === undefined ? undefined : this.nodes.get(rootId)
    if (!root || root.lost || root.children === undefined) return
    const wires = this.bigQueryServerWiresFor(connectionId)
    if (!wires) return
    const existing = new Map(root.children.filter(child => child.syntheticKind !== 'pinnedFolder').map(child => [refKey(child.connectionId, child.ref), child]))
    const next: TreeNode[] = []
    let added = 0
    for (const wire of wires) {
      const key = refKey(connectionId, wire.ref)
      const reused = existing.get(key)
      if (reused) {
        existing.delete(key)
        this.updateChild(reused, wire)
        next.push(reused)
      } else {
        next.push(this.createChild(root, wire))
        added++
      }
    }
    const removed = [...existing.values()]
    root.children = next
    root.total = next.length
    root.hasChildren = next.length > 0
    if (added) this.addDescendants(root, added)
    if (removed.length) this.detach(root, removed, false)
    this.syncPinnedFolder(root)
    if (this.restoring.size && this.isBigQueryStarredLoaded(connectionId)) {
      this.restoreLoaded(root)
      this.pruneRestores()
    }
    this.flushRestore()
    root.rev++
    this.invalidate()
    this.updateContext()
    if (this.seeking) this.advanceSeek()
  }
  /**
   * Matches a page against the old children still waiting: a match keeps its node, the rest are created after the rows
   * already matched, and the waiting rows stay after them. The folder's last page, or its cap, removes the rows still
   * waiting and announces what changed. True when rows were cut at the cap.
   */
  private reconcileRows(node: TreeNode, reconciling: Reconciling, wires: readonly WireNode[], cursor: string | undefined): boolean {
    const { rows } = reconciling, reused: TreeNode[] = []
    const select = this.pendingSelect?.folder === node.id ? this.pendingSelect : undefined
    let created = 0, truncated = false, selected: TreeNode | undefined
    for (const wire of wires) {
      if (rows.length >= this.limits.folderCap) { truncated = true; break }
      const old = this.takeMatch(reconciling, node, wire)
      const child = old ?? this.createChild(node, wire)
      if (old) {
        reused.push(old)
        this.updateChild(old, wire)
        // createChild matches a new row against a restore; one that was there all along (Programmability) is matched here.
        if (this.restoring.size) this.restoreChild(node, old)
      } else created++
      rows.push(child)
      if (select && !selected && wire.ref.type === 'object' && wire.ref.object.name === select.name && refKey(node.connectionId, wire.ref) === select.key) selected = child
    }
    const { old, next, skipped, takenAhead } = reconciling
    const rest = takenAhead.size ? old.slice(next).filter(child => !takenAhead.has(child)) : old.slice(next)
    const waiting = skipped.size ? [...skipped, ...rest] : rest
    reconciling.added += created
    this.addDescendants(node, created)
    const done = truncated || !cursor || rows.length >= this.limits.folderCap
    if (done) {
      this.state(node).reconciling = undefined
      node.children = rows
      if (waiting.length) this.detach(node, waiting, false)
      const changes = [reconciling.added ? `${count(reconciling.added)} added` : '', waiting.length ? `${count(waiting.length)} removed` : ''].filter(Boolean)
      if (changes.length && rows.length) this.announce(`${node.label}: ${changes.join(', ')}`)
    } else node.children = waiting.length ? rows.concat(waiting) : rows.slice()
    if (select && (selected || done)) {
      this.pendingSelect = undefined
      this.selected = selected?.id ?? node.id
      this.reveals++
    }
    for (const child of reused) this.reconcileBelow(child, reconciling.deep)
    return truncated
  }
  /**
   * Takes the waiting old child whose refKey is the page row's, if any: the next old row, or one a few rows on (the rows
   * passed keep waiting), else any waiting row with that name.
   */
  private takeMatch(reconciling: Reconciling, parent: TreeNode, wire: WireNode): TreeNode | undefined {
    const { old, takenAhead } = reconciling, ref = wire.ref
    while (reconciling.next < old.length && takenAhead.delete(old[reconciling.next])) reconciling.next++
    let key: string | undefined
    const same = (candidate: TreeNode) => candidate.ref.type === ref.type
      && (ref.type === 'folder' ? candidate.folder === ref.folder : candidate.ref.type === 'object' && candidate.ref.object.name === ref.object.name)
      && refKey(candidate.connectionId, candidate.ref) === (key ??= refKey(parent.connectionId, ref))
    for (let at = reconciling.next, end = Math.min(old.length, at + reconcileLookahead); at < end; at++) {
      const candidate = old[at]
      if (takenAhead.has(candidate) || !same(candidate)) continue
      for (let pass = reconciling.next; pass < at; pass++) if (!takenAhead.delete(old[pass])) reconciling.skipped.add(old[pass])
      reconciling.next = at + 1
      if (reconciling.index) this.unindex(reconciling.index, candidate)
      return candidate
    }
    const index = reconciling.index ?? (reconciling.index = this.indexOf(reconciling))
    const bucket = ref.type === 'folder' ? index.folders.get(ref.folder) : index.objects.get(ref.object.name ?? '')
    const found = Array.isArray(bucket) ? bucket.find(same) : bucket && same(bucket) ? bucket : undefined
    if (!found) return undefined
    this.unindex(index, found)
    if (!reconciling.skipped.delete(found)) takenAhead.add(found)
    return found
  }
  /** The old rows still waiting, by name, and folders by folder id. */
  private indexOf(reconciling: Reconciling): NonNullable<Reconciling['index']> {
    const objects = new Map<string, TreeNode | TreeNode[]>(), folders = new Map<string, TreeNode>()
    const add = (child: TreeNode) => {
      const ref = child.ref
      if (ref.type === 'folder') { folders.set(ref.folder, child); return }
      const name = ref.object.name ?? '', bucket = objects.get(name)
      if (!bucket) objects.set(name, child)
      else if (Array.isArray(bucket)) bucket.push(child)
      else objects.set(name, [bucket, child])
    }
    for (const child of reconciling.skipped) add(child)
    const { old, takenAhead } = reconciling
    for (let at = reconciling.next; at < old.length; at++) if (!takenAhead.has(old[at])) add(old[at])
    return { objects, folders }
  }
  private unindex(index: NonNullable<Reconciling['index']>, node: TreeNode): void {
    const ref = node.ref
    if (ref.type === 'folder') { if (index.folders.get(ref.folder) === node) index.folders.delete(ref.folder); return }
    const name = ref.object.name ?? '', bucket = index.objects.get(name)
    if (bucket === node) index.objects.delete(name)
    else if (Array.isArray(bucket)) {
      const at = bucket.indexOf(node)
      if (at >= 0) bucket.splice(at, 1)
      if (!bucket.length) index.objects.delete(name)
    }
  }
  /** A child that is still there takes the page's label and state; a new subtype, or no children any more, drops its children. */
  private updateChild(node: TreeNode, wire: WireNode): void {
    let changed = false
    if (node.label !== wire.label) { node.label = wire.label; node.lower = wire.label.toLocaleLowerCase(); changed = true }
    if (node.sublabel !== wire.sublabel) { node.sublabel = wire.sublabel; changed = true }
    if (node.detail !== wire.detail) { node.detail = wire.detail; changed = true }
    if (node.icon !== wire.icon) { node.icon = wire.icon; changed = true }
    if (node.status !== wire.status) { node.status = wire.status; changed = true }
    if (!!node.connectDenied !== !!wire.connectDenied) { node.connectDenied = wire.connectDenied || undefined; changed = true }
    if (node.jobId !== wire.jobId) { node.jobId = wire.jobId; changed = true }
    if (node.jobCategory !== wire.jobCategory) { node.jobCategory = wire.jobCategory; changed = true }
    if (node.created !== wire.created) { node.created = wire.created; changed = true }
    if (node.kind === 'bqProject' && node.ref.type === 'object' && node.ref.object.name) {
      const role = this.bigQueryProjectRoleOf(node.connectionId, node.ref.object.name)
      if (node.bigQueryProjectRole !== role) { node.bigQueryProjectRole = role; changed = true }
    }
    this.takeRuntime(node, wire)
    // The subtype picks the folders below (a table's history row), so they are listed again.
    const subtype = node.subtype !== wire.subtype
    if (subtype) { node.subtype = wire.subtype; changed = true }
    // A row that never had a chevron has nothing to drop (most rows of a big folder of leaves), and walking every pending
    // load for each of them would make a reconcile's pages as slow as the queue is long.
    if (subtype || (!wire.hasChildren && (node.hasChildren || node.children !== undefined))) this.forget(node)
    if (node.hasChildren !== wire.hasChildren) {
      node.hasChildren = wire.hasChildren
      // An empty folder gets its chevron back and lists its rows again when expanded.
      if (!wire.hasChildren) node.expanded = false
      else if (!node.children?.length) node.load = 'none'
      changed = true
    }
    if (changed) node.rev++
    this.syncPinnedMetadataFromCanonical(node)
  }
  /** Drops a node's children, paging and loads, so it lists them again when expanded. */
  private forget(node: TreeNode): void {
    node.generation++
    this.abortWithin(new Set([node.id]), 'detach')
    this.detach(node, node.children ?? [])
    Object.assign(node, { children: undefined, total: undefined, cursor: undefined, staticCount: 0, load: 'none', more: 'none', error: undefined, updatedAt: undefined, staleSince: undefined })
    const state = this.state(node)
    state.pendingMode = state.retryMode = state.deep = state.budgetExempt = state.held = state.reconciling = undefined
    node.rev++
  }
  /**
   * Below a child a reconcile kept: an expanded one that lost its rows loads them again, one that could not load drops
   * its error and loads again (what failed may be fixed: access granted, MULTI_USER set), and a deep reconcile reloads
   * expanded ones too (in the background, after the user's loads) and has collapsed ones reconcile when next expanded.
   */
  private reconcileBelow(child: TreeNode, deep: boolean): void {
    // A first page asked for while the reconcile waited (the user expanded the row) is new enough: it keeps its place in
    // the queue and its priority.
    const running = this.running.get(child.id)
    if (running && running.mode !== 'more') return
    const failed = child.load === 'error'
    if (deep && (child.expanded || child.children?.length)) this.reconcileNode(child, { deep: true }, 'background')
    else if (failed && child.children?.length) this.reconcileNode(child, {}, 'background')
    else {
      if (failed) { child.error = undefined; child.load = 'none'; this.state(child).retryMode = undefined; child.rev++ }
      if (child.expanded && child.load === 'none') this.ensureLoading(child, 'background')
    }
  }
  /** Children shown that a load brought: during a reconcile, not the old rows still waiting. */
  private loadedCount(node: TreeNode): number {
    return this.states.get(node.id)?.reconciling?.rows.length ?? node.children?.length ?? 0
  }
  private failed(node: TreeNode, error: NodeError, mode: PageMode, partial: readonly WireNode[]): void {
    const state = this.state(node)
    if (mode === 'more') {
      node.more = 'error'
    } else {
      // A refresh keeps its old rows; other loads show the static folders that did not need the failed query.
      if (mode === 'keep' && partial.length) {
        this.replaceChildren(node, partial)
        if (node.kind === 'server') this.syncPinnedFolder(node)
      }
      state.retryMode = mode
      state.pendingMode = undefined
      node.load = 'error'
      node.more = 'none'
      if (mode === 'reconcile') this.restorePaging(node)
      // The rows a refresh kept are as old as their listing; the footer says so until a load succeeds.
      if (mode === 'reconcile' && node.children?.length && node.updatedAt !== undefined) node.staleSince ??= this.now()
      const pinnedOwner = error.code === 'NOT_FOUND' ? this.missingPinnedOwner(node) : undefined
      if (pinnedOwner && pinnedOwner.pinKey) {
        const serverKey = this.serverKeyFor(pinnedOwner.connectionId)
        pinnedOwner.note = { label: '(missing)', sentence: 'This pinned object could not be found or is currently inaccessible. Refresh to try again, or remove the missing pin.' }
        if (pinnedOwner !== node) pinnedOwner.rev++
        node.error = { ...error, action: 'removePin' }
        node.rev++
        this.announce(`Could not load ${node.label}: ${error.message}`)
        if (this.pendingSelect?.folder === node.id) { this.pendingSelect = undefined; this.selected = node.id }
        if (serverKey) this.onMissingPin?.({ label: pinnedOwner.label, serverKey, pinKey: pinnedOwner.pinKey })
        return
      }
    }
    node.error = error
    node.rev++
    this.announce(`Could not load ${node.label}: ${error.message}`)
    if (this.pendingSelect?.folder === node.id && mode !== 'more') { this.pendingSelect = undefined; this.selected = node.id }
  }

  /** Replaces a node's children with a first page, reusing existing static folders with the same id. */
  private replaceChildren(node: TreeNode, wires: readonly WireNode[]): boolean {
    const old = (node.children ?? []).filter(child => child.syntheticKind !== 'pinnedFolder')
    const reuse = new Map<FolderId, TreeNode>()
    for (const child of old) if (child.folder) reuse.set(child.folder, child)
    const children: TreeNode[] = [], kept = new Set<TreeNode>()
    let statics = 0, truncated = false
    for (const wire of wires) {
      if (children.length >= this.limits.folderCap) { truncated = true; break }
      if (wire.ref.type === 'folder') {
        statics++
        const reused = reuse.get(wire.ref.folder)
        if (reused) { reuse.delete(wire.ref.folder); kept.add(reused); children.push(reused); continue }
      }
      children.push(this.createChild(node, wire))
    }
    this.detach(node, old.filter(child => !kept.has(child)))
    node.children = children
    node.staticCount = statics
    this.addDescendants(node, children.length - kept.size)
    return truncated
  }
  /** Appends a page, stopping at the folder cap; true when rows were cut. */
  private addChildren(node: TreeNode, wires: readonly WireNode[]): boolean {
    const children = node.children ?? (node.children = [])
    let created = 0
    for (const wire of wires) {
      if (children.length >= this.limits.folderCap) { this.addDescendants(node, created); return true }
      children.push(this.createChild(node, wire))
      created++
    }
    this.addDescendants(node, created)
    return false
  }

  private createNode(parent: number, connectionId: string, ref: ExplorerNodeRef, kind: TreeNode['kind'], folder: FolderId | undefined, level: number, label: string, icon: TreeNode['icon'], underPinned = false): TreeNode {
    const node: TreeNode = {
      id: this.nextId++, parent, connectionId, ref, kind, folder, level: level + 1, label, lower: label.toLocaleLowerCase(), sublabel: undefined, detail: undefined, icon,
      subtype: undefined, status: undefined, created: undefined, hasChildren: false, expanded: false, children: undefined, staticCount: 0, total: undefined, cursor: undefined,
      load: 'none', more: 'none', error: undefined, connectionError: undefined, filtered: false, lost: false, showLoading: false, detached: false, generation: 0, rev: 0, lastUsed: 0,
      descendants: 0, ...(underPinned ? { underPinned: true as const } : {})
    }
    this.nodes.set(node.id, node)
    if (kind === 'agent' && !underPinned) this.agentNodes.set(connectionId, node.id)
    const canonicalKey = this.canonicalKeyOf(node)
    if (canonicalKey) this.canonicalNodesByKey.set(canonicalKey, node)
    return node
  }
  /** A database row's runtime state, stamped with when it was listed, so a newer live status sample can replace it. */
  private takeRuntime(node: TreeNode, wire: WireNode): void {
    if (wire.database) { node.database = wire.database; node.listedAt = this.now() }
    else if (node.database) { node.database = undefined; node.listedAt = undefined }
    // A job row is stamped too, so a live read taken before the listing (a Disable's re-list) does not override its state; its
    // row renders again for it, as the memoised row cannot see the stamp move (liveJob compares it).
    if (wire.jobId !== undefined) { node.listedAt = this.now(); node.rev++ }
  }
  private createChild(parent: TreeNode, wire: WireNode): TreeNode {
    const ref = this.intern(parent, wire.ref)
    const underPinned = this.isUnderPinnedFolder(parent)
    const node = this.createNode(parent.id, parent.connectionId, ref, ref.type === 'folder' ? 'folder' : ref.object.kind, ref.type === 'folder' ? ref.folder : undefined, parent.level, wire.label, wire.icon, underPinned)
    node.sublabel = wire.sublabel
    node.detail = wire.detail
    node.subtype = wire.subtype
    node.status = wire.status
    if (wire.connectDenied) node.connectDenied = true
    node.jobId = wire.jobId
    node.jobCategory = wire.jobCategory
    node.created = wire.created
    if (node.kind === 'bqProject' && ref.type === 'object' && ref.object.name) {
      node.bigQueryProjectRole = this.bigQueryProjectRoleOf(parent.connectionId, ref.object.name)
    }
    this.takeRuntime(node, wire)
    node.hasChildren = wire.hasChildren
    if (ref.type === 'folder' && this.filters.get(parent.connectionId)?.size) node.filtered = this.filters.get(parent.connectionId)!.has(refKey(parent.connectionId, ref))
    if (this.restoring.size) this.restoreChild(parent, node)
    this.syncPinnedMetadataFromCanonical(node)
    return node
  }
  /**
   * Makes a child's ref share its parent's strings and objects: a folder's owner is the parent's object, and a row's
   * database and parent reuse the parent's, so 250,000 nodes do not hold 250,000 copies of a database name.
   */
  private intern(parent: TreeNode, ref: ExplorerNodeRef): ExplorerNodeRef {
    const base = objectOf(parent.ref)
    type Mutable<T> = { -readonly [K in keyof T]: T[K] }
    if (ref.type === 'folder') {
      const owner = ref.owner
      if (owner.kind === base.kind && owner.database === base.database && owner.schema === base.schema && owner.name === base.name && owner.parent?.name === base.parent?.name
        && owner.parent?.schema === base.parent?.schema && owner.parent?.kind === base.parent?.kind && owner.ssisFolder === base.ssisFolder && owner.ssisProject === base.ssisProject) {
        (ref as Mutable<typeof ref>).owner = base
      }
      return ref
    }
    const object = ref.object as Mutable<ObjectRef>
    const database = base.kind === 'database' ? base.name : base.database
    if (object.database !== undefined && object.database === database) object.database = database
    if (object.parent && isParentKind(base.kind) && sameParent(object.parent, base)) {
      let shared = this.parentRefs.get(base)
      if (!shared) { shared = { kind: base.kind as ParentRef['kind'], schema: base.schema!, name: base.name! }; this.parentRefs.set(base, shared) }
      object.parent = shared
    }
    return ref
  }

  // Tree bookkeeping

  private state(node: TreeNode): NodeState {
    let state = this.states.get(node.id)
    if (!state) { state = {}; this.states.set(node.id, state) }
    return state
  }
  private stopLoadingRow(node: TreeNode): void {
    const state = this.states.get(node.id)
    if (state?.loadingTimer !== undefined) { this.timers.clearTimeout(state.loadingTimer); state.loadingTimer = undefined }
    if (node.showLoading) { node.showLoading = false; node.rev++ }
  }
  private addDescendants(node: TreeNode, delta: number): void {
    if (!delta) return
    for (let current: TreeNode | undefined = node; current; current = current.parent ? this.nodes.get(current.parent) : undefined) current.descendants += delta
  }
  /** `id` is `ancestor` or below it. */
  private within(id: number, ancestor: number): boolean { return this.inSet(id, new Set([ancestor])) }
  /** `id` is in `set` or below a node in it. */
  private inSet(id: number, set: ReadonlySet<number>): boolean {
    for (let current = this.nodes.get(id); current; current = current.parent ? this.nodes.get(current.parent) : undefined) if (set.has(current.id)) return true
    return false
  }
  private rootOf(node: TreeNode | undefined): TreeNode | undefined {
    let current = node
    while (current && current.kind !== 'server' && current.parent) current = this.nodes.get(current.parent)
    return current?.kind === 'server' ? current : undefined
  }
  /** In the tree: not removed, evicted or replaced, below a current server or Connection Folder. */
  private attached(node: TreeNode): boolean {
    for (let current: TreeNode | undefined = node; current; current = current.parent ? this.nodes.get(current.parent) : undefined) {
      if (current.detached) return false
      if (current.syntheticKind === 'connectionFolder') return this.connectionFolderNodes.get(current.connectionFolderId ?? '') === current.id
      if (current.kind === 'server') {
        if (this.rootByConnection.get(current.connectionId) !== current.id) return false
        if (!current.parent) return true
      } else if (!current.parent) {
        return false
      }
    }
    return false
  }
  private visible(node: TreeNode): boolean {
    for (let current = node.parent ? this.nodes.get(node.parent) : undefined; current; current = current.parent ? this.nodes.get(current.parent) : undefined) if (!current.expanded) return false
    return true
  }
  /** The parent to refresh for a NOT_FOUND: that of the object that is gone (a folder's owner, or the node itself). */
  private missingParent(node: TreeNode): TreeNode {
    let object = node
    while (object.kind === 'folder' && object.parent) object = this.nodes.get(object.parent) ?? object
    return (object.parent ? this.nodes.get(object.parent) : undefined) ?? object
  }
  /** The owning pinned object when `node` is a `pinnedItem` or a static child folder directly under one (so `missingParent` would otherwise land on Pinned). */
  private missingPinnedOwner(node: TreeNode): TreeNode | undefined {
    if (node.pinnedItem && node.pinKey) return node
    if (node.kind !== 'folder') return undefined
    let object: TreeNode | undefined = node
    while (object && object.kind === 'folder' && object.parent) object = this.nodes.get(object.parent)
    return object?.pinnedItem && object.pinKey ? object : undefined
  }
  private selectedNode(): TreeNode | undefined {
    const node = this.selected !== undefined && this.selected > 0 ? this.nodes.get(this.selected) : undefined
    return node && this.attached(node) ? node : undefined
  }
  private columnsLoaded(node: TreeNode): boolean {
    return node.load === 'loaded' && node.more === 'none' && !node.cursor && !!node.children?.length
  }
  private insertable(node: TreeNode): boolean {
    return node.kind === 'folder' ? node.folder === 'columns' && this.columnsLoaded(node) : kindSpecs[node.kind].insert !== 'none'
  }

  /**
   * Starts a reconcile: an expanded node (or one `select` opens) loads its first page while its old rows stay; a collapsed
   * one keeps its rows and reconciles when next expanded. A reconcile the user started (not one below it) says so.
   */
  private reconcileNode(node: TreeNode | undefined, options: ReconcileOptions, priority: LoadPriority = 'user'): void {
    if (!node || node.lost || !this.attached(node)) return
    if (node.syntheticKind === 'pinnedFolder') {
      const root = this.rootOf(node)
      if (root) this.syncPinnedFolder(root)
      return
    }
    if (node.syntheticKind === 'connectionFolder') {
      for (const child of node.children ?? []) if (!child.lost) this.reconcileNode(child, options, priority)
      return
    }
    node.generation++
    this.abortWithin(new Set([node.id]), 'detach')
    const state = this.state(node), deep = !!options.deep
    state.budgetExempt = state.retryMode = undefined
    // Rows a reconcile in progress had not matched yet are still children: this one matches them again (held, its state
    // comes back if this one stops before its first page).
    this.holdPaging(node)
    node.error = undefined
    const pinnedOwner = this.missingPinnedOwner(node)
    if (pinnedOwner && pinnedOwner.note?.label === '(missing)') { pinnedOwner.note = undefined; pinnedOwner.rev++ }
    if (node.load === 'error') node.load = node.children?.length ? 'loaded' : 'none'
    // A node that listed nothing has no expander. Varia's own change opens the folder on what it made; a background
    // reconcile (a probe saw a change) never opens anything: the node only gets its expander back, and lists when opened.
    if (options.background && !node.hasChildren && node.children !== undefined) { node.hasChildren = true; node.load = 'none' }
    else if (node.kind === 'folder' && !node.hasChildren) { node.hasChildren = true; node.expanded = true }
    if (options.select && node.hasChildren) node.expanded = true
    // A node never listed (one that could not load, say) has its first load, with nothing to announce as added. A background
    // reconcile of an expanded node that a collapsed one above hides waits until it shows, as a collapsed one does.
    if (node.expanded && options.background && !this.visible(node)) {
      node.load = 'none'
      state.pendingMode = node.children !== undefined ? 'reconcile' : 'keep'
      state.deep = deep || undefined
      this.stalled.add(node.id)
    } else if (node.expanded) this.loadFirst(node, node.children !== undefined || this.pendingSelect?.folder === node.id ? 'reconcile' : 'keep', priority, deep)
    else if (node.children?.length) {
      node.load = 'none'
      state.pendingMode = 'reconcile'
      state.deep = deep || undefined
    }
    node.rev++
    if (priority !== 'user') return
    const scope: RefreshScope = node.kind === 'server' ? 'server' : node.folder && databaseFolders.has(node.folder) ? 'databases' : 'other'
    try { this.events.emit({ type: 'explorer.refreshed', connectionId: node.connectionId, scope, nodeId: node.id }) } catch (error) { onUnexpectedError(error) }
  }

  /**
   * Aborts the loads of `roots` and everything below them (or those `predicate` picks) and puts their nodes back. Loads
   * strictly below a collapsed, refreshed or filtered root wait in `stalled`.
   */
  private abortWithin(roots: ReadonlySet<number> | undefined, reason: 'collapse' | 'stop' | 'detach', predicate?: (task: LoadTask) => boolean): void {
    for (const [id, running] of [...this.running]) {
      if (predicate && !predicate(running.task)) continue
      if (roots && !this.inSet(id, roots)) continue
      this.running.delete(id)
      this.loader.abort(running.task)
      this.reverted(id, running, reason)
      const below = reason === 'collapse' ? !roots?.has(id) : reason === 'detach' && !!roots && !roots.has(id)
      if (below && this.nodes.get(id)?.expanded) this.stalled.add(id)
    }
  }
  /** An ancestor is loading its first page (a refresh or filter change), which may replace this node. */
  private reloadingAbove(node: TreeNode): boolean {
    for (let current = node.parent ? this.nodes.get(node.parent) : undefined; current; current = current.parent ? this.nodes.get(current.parent) : undefined) {
      const running = this.running.get(current.id)
      if (running && running.mode !== 'more') return true
    }
    return false
  }
  /** A refresh hides how far the old rows had got (cursor, cap) until its first page replaces them. */
  private holdPaging(node: TreeNode): void {
    const state = this.state(node)
    if (node.children?.length && (node.cursor || node.more === 'capped')) state.held = { cursor: node.cursor, capped: node.more === 'capped', total: node.total, reconciling: state.reconciling }
    state.reconciling = undefined
    Object.assign(node, { cursor: undefined, more: 'none' })
  }
  /** A refresh that stopped or failed: the old rows say again how far they had got, stopped rather than loading. */
  private restorePaging(node: TreeNode): void {
    const state = this.states.get(node.id), held = state?.held
    if (!held) return
    state.held = undefined
    if (!node.children?.length) return
    node.total = held.total
    if (held.cursor) { node.cursor = held.cursor; node.more = 'stopped'; state.reconciling = held.reconciling } else if (held.capped) node.more = 'capped'
  }
  private abortWhere(predicate: (task: LoadTask) => boolean): void { this.abortWithin(undefined, 'detach', predicate) }
  /** A node whose load was aborted: a first page is needed again (old rows stay), or a stopped folder says so. */
  private reverted(id: number, running: Running, reason: 'collapse' | 'stop' | 'detach'): void {
    const node = this.nodes.get(id)
    if (!node) return
    this.stopLoadingRow(node)
    if (running.mode === 'more') {
      if (reason === 'stop') node.more = 'stopped'
    } else if (reason === 'stop') {
      this.state(node).pendingMode = undefined
      if (node.children?.length) { node.load = 'loaded'; this.restorePaging(node) }
      else { node.load = 'none'; node.expanded = false }
    } else node.load = 'none'
    node.rev++
  }

  /**
   * Takes `children` of `node` out of the tree now and deletes their subtrees in slices. A flag on each child (no set,
   * no per-child state) keeps a refresh of a 100,000-row folder within one frame.
   */
  private detach(node: TreeNode, children: readonly TreeNode[], listed = true): void {
    if (!children.length) return
    let removed = 0
    for (const child of children) {
      removed += 1 + child.descendants
      child.detached = true
      if (child.kind === 'agent' && this.agentNodes.get(child.connectionId) === child.id) this.agentNodes.delete(child.connectionId)
    }
    this.abortDetached()
    // Unless the caller took them out of the children already (`listed` false).
    if (listed && node.children) node.children = node.children.length === children.length ? [] : node.children.filter(child => !child.detached)
    this.addDescendants(node, -removed)
    const selected = this.selected === undefined ? undefined : this.nodes.get(rowOwner(this.selected))
    if (selected && !this.attached(selected) && this.within(selected.id, node.id)) this.selected = this.fellBackTo = node.id
    this.graveyard.push({ list: children, next: 0 })
    this.sweep()
  }
  /** Aborts the loads of nodes that are no longer in the tree. */
  private abortDetached(): void {
    for (const [id, running] of [...this.running]) {
      const node = this.nodes.get(id)
      if (node && this.attached(node)) continue
      this.running.delete(id)
      this.loader.abort(running.task)
      this.reverted(id, running, 'detach')
    }
  }
  private bury(rootId: number): void {
    const root = this.nodes.get(rootId)
    if (!root) return
    root.detached = true
    this.graveyard.push({ list: [root], next: 0 })
    this.sweep()
  }
  private sweep(): void {
    if (this.sweeping || !this.graveyard.length) return
    this.sweeping = true
    this.timers.setTimeout(() => this.guard(() => {
      this.sweeping = false
      let budget = this.limits.deleteSlice
      while (budget > 0 && this.graveyard.length) {
        const top = this.graveyard[this.graveyard.length - 1]
        if (top.next >= top.list.length) { this.graveyard.pop(); continue }
        const node = top.list[top.next++], id = node.id
        if (this.nodes.get(id) !== node) continue
        this.nodes.delete(id)
        if (node.kind === 'agent' && this.agentNodes.get(node.connectionId) === id) this.agentNodes.delete(node.connectionId)
        const canonicalKey = this.canonicalKeyOf(node)
        if (canonicalKey && this.canonicalNodesByKey.get(canonicalKey) === node) this.canonicalNodesByKey.delete(canonicalKey)
        const state = this.states.get(id)
        if (state) { this.timers.clearTimeout(state.loadingTimer); this.states.delete(id) }
        this.stalled.delete(id)
        budget--
        if (node.children?.length) this.graveyard.push({ list: node.children, next: 0 })
      }
      this.sweep()
    }), 0)
  }

  private enforceBudget(): void { if (this.size > this.limits.nodeBudget) this.evict() }
  /**
   * Frees room below the node budget by evicting the children of collapsed nodes, least recently used first; expanded
   * nodes and the selection's ancestors keep theirs. True when the tree is back below the budget.
   */
  private evict(): boolean {
    // Every page arrives here while the tree is over budget: scanning 250,000 nodes again would find nothing new.
    if (!this.evictable) return this.size < this.limits.nodeBudget
    const target = Math.max(0, this.limits.nodeBudget - this.limits.pageSize)
    const keep = new Set<number>()
    for (let node = this.selected === undefined ? undefined : this.nodes.get(rowOwner(this.selected)); node; node = node.parent ? this.nodes.get(node.parent) : undefined) keep.add(node.id)
    const candidates: TreeNode[] = []
    for (const node of this.nodes.values()) if (!node.expanded && !node.syntheticKind && node.children?.length && !keep.has(node.id)) candidates.push(node)
    candidates.sort((a, b) => a.lastUsed - b.lastUsed)
    for (const node of candidates) {
      if (this.size <= target) break
      if (this.attached(node)) this.forget(node)
    }
    if (this.size > target) this.evictable = false
    return this.size < this.limits.nodeBudget
  }

  // Publishing

  private isEligibleMultiSelectServer(id: number | undefined): boolean {
    if (id === undefined || id <= 0) return false
    const node = this.nodes.get(id)
    if (!node || node.kind !== 'server' || node.lost || !this.attached(node)) return false
    const connection = this.connectionOf(node.connectionId)
    return !!connection && connectionAvailable(connection)
  }
  private connectedServerCountByProvider(provider: ProviderContext): number {
    if (!provider) return 0
    let total = 0
    for (const rootId of this.roots) {
      if (this.isEligibleMultiSelectServer(rootId) && this.serverProvider(rootId) === provider) total++
    }
    return total
  }
  private engineLockNotice(locked: ProviderId): string {
    const engine = locked === 'bigquery' ? 'BigQuery' : 'SQL Server'
    return `Multi-server selection is locked to ${engine} connections. Use New Cross-Engine SELECT… to query SQL Server and BigQuery together.`
  }
  private multiSelectSummary(provider: ProviderId | undefined, total: number): string {
    if (provider === 'bigquery') return `${total} BigQuery project${total === 1 ? '' : 's'} selected`
    return `${total} SQL Server${total === 1 ? '' : 's'} selected`
  }
  private pruneMultiSelected(): void {
    if (!this.multiSelected.length) return
    const remaining = this.multiSelected.filter(id => this.isEligibleMultiSelectServer(id))
    const seedUnusable = remaining.length === 1 && this.connectedServerCountByProvider(this.serverProvider(remaining[0]) ?? '') < 2
    if (remaining.length === this.multiSelected.length && !seedUnusable) return
    if (remaining.length < 2) {
      this.multiSelected = []
      this.multiSelectNotice = undefined
      this.announce('Multi-server selection cleared', true)
      return
    }
    this.multiSelected = remaining
    this.multiSelectNotice = undefined
  }
  private announce(text: string, immediate = false): void {
    this.announcement = { text: displayText(text), id: ++this.announcements, ...(immediate ? { immediate: true } : {}) }
  }
  private buildSnapshot(rows: VisibleRows): ExplorerSnapshot {
    const multiSelectProvider = this.multiSelectProvider
    return {
      version: ++this.version,
      rows,
      ...(this.selected !== undefined ? { selected: this.selected } : {}),
      multiSelected: this.multiSelected,
      ...(multiSelectProvider !== undefined ? { multiSelectProvider } : {}),
      canMultiSelect: this.canMultiSelect,
      ...(this.multiSelectNotice !== undefined ? { multiSelectNotice: this.multiSelectNotice } : {}),
      ...(this.announcement ? { announcement: this.announcement } : {}),
      ...(this.reveals ? { reveal: this.reveals } : {})
    }
  }
  private publishNow(): void {
    if (this.dirty) this.flush()
    else {
      this.publish(this.buildSnapshot(this.getSnapshot().rows))
      this.updateContext()
    }
  }
  private invalidate(): void {
    if (this.disposed) return
    this.dirty = true
    if (this.scheduled) return
    this.scheduled = true
    this.schedule(() => { this.scheduled = false; this.guard(() => this.flush()) })
  }
  private flush(): void {
    if (!this.dirty || this.disposed) return
    this.dirty = false
    const previous = this.getSnapshot()
    const rows = flatten(this.nodes, this.topRoots, previous.rows.count + 64)
    const renaming = this.renameStore.getSnapshot(), renamed = renaming === undefined ? undefined : this.nodes.get(renaming)
    if (renaming !== undefined && (!renamed || renamed.lost || !this.attached(renamed) || this.rootOf(renamed)?.lost)) this.renameStore.set(undefined)
    this.pruneFilterDialog()
    // A synthetic row can disappear (a load finished); its owner is selected instead.
    if (this.selected !== undefined && this.selected < 0 && rowIndex(rows, this.selected) < 0) this.selected = rowOwner(this.selected)
    if (this.selected !== undefined && !this.nodes.has(rowOwner(this.selected))) this.selected = undefined
    this.pruneMultiSelected()
    this.publish(this.buildSnapshot(rows))
    this.updateContext()
  }
  private updateContext(): void {
    if (this.disposed) return
    const node = this.selectedNode()
    const target = node && !node.syntheticKind ? this.targetOf(node) : undefined
    const next: ExplorerContextState = {
      ...selectionContextOf(target, { filtered: !!node?.filtered, insertable: !!node && !node.syntheticKind && (node.kind === 'server' || this.insertable(node)) }),
      explorerLoading: this.loader.pending > 0,
      explorerGroupBySchema: this.grouped,
      explorerGroupConnectionsByFolder: this.groupedByFolder
    }
    const current = this.contextStore.getSnapshot()
    if ((Object.keys(next) as (keyof ExplorerContextState)[]).some(key => next[key] !== current[key])) this.contextStore.set(next)
  }
  private guard(action: () => void): void {
    try { action() } catch (error) { onUnexpectedError(error) }
  }
}
