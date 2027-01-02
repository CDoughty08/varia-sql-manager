// Object Explorer node identity: what a node is, independent of the folder showing it. Refs carry names, never paths or
// object_ids, so they survive refresh, drop and recreate, and map to `[schema].[name]` for drag and copy and to SMO URNs.
import { quoteName } from '../sql/identifiers.ts'
import { bigQueryFieldText, bigQueryPath } from '../bigquery/names.ts'
import { kindSpecs, type dateFilterOps, type FolderId, type KindScope, type NodeKind, type NodeStatus, type NodeSubtype, type ParentKind, type ServerEngine, type textFilterOps } from './catalog.ts'
import type { DatabaseRuntime } from './status.ts'

export { quoteName }
export type { FolderId, KindScope, NodeKind, NodeSubtype, ParentKind }

export interface ParentRef { readonly kind: ParentKind; readonly schema: string; readonly name: string }
/** Which fields are present follows the kind's scope (`scopeFields`); names are used verbatim, never trimmed. */
export interface ObjectRef {
  readonly kind: NodeKind
  /** databaseObject, schemaObject and child scopes. */
  readonly database?: string
  /** schemaObject scope. */
  readonly schema?: string
  /** Absent for `server` and `returnValue`. */
  readonly name?: string
  /** child scopes. */
  readonly parent?: ParentRef
  /** ssisFolderObject and ssisProjectObject scopes: the SSIS Catalog folder the object is in. */
  readonly ssisFolder?: string
  /** ssisProjectObject scope: the SSIS project the package is in. */
  readonly ssisProject?: string
  /** BigQuery's bq* scopes: the project a dataset, object or column is in. */
  readonly project?: string
  /** bqObject and bqField scopes: the dataset an object or column is in. */
  readonly dataset?: string
  /** bqField scope: the table, view, materialized view or external table a column belongs to. */
  readonly table?: string
}
/** A node: an object, or a folder below its nearest object (the server, a database, or a table, view, type or module). */
export type ExplorerNodeRef =
  | { readonly type: 'object'; readonly object: ObjectRef }
  | { readonly type: 'folder'; readonly owner: ObjectRef; readonly folder: FolderId }
/**
 * What a command acts on: the selected node, with what menus narrow its actions by. `status` is its badge, `database` a
 * database row's runtime state as listed at `listedAt` (epoch ms; a newer live status sample wins, `currentDatabaseRuntime`),
 * and `engine` and `linux` describe its server. Renderer-only: requests name objects by `ref`, never by these.
 */
export interface ExplorerTarget {
  readonly connectionId: string
  readonly ref: ExplorerNodeRef
  readonly kind: NodeKind | 'folder'
  readonly folder?: FolderId
  readonly subtype?: NodeSubtype
  readonly label: string
  readonly status?: NodeStatus
  readonly database?: DatabaseRuntime
  readonly listedAt?: number
  readonly engine?: ServerEngine
  readonly linux?: boolean
  /** The server's engine; absent for SQL Server. */
  readonly provider?: 'bigquery'
  /** A BigQuery project node's role in Object Explorer: billing project, persisted starred project, or session-only. */
  readonly bigQueryProjectRole?: 'billing' | 'starred' | 'session'
  /** The creation date shown for this row. */
  readonly created?: string
  /** The immutable msdb job_id from the listing, checked by every SQL Server Agent job action. */
  readonly jobId?: string
  /** The SQL Server Agent node: what its service verbs depend on (actions catalogue, agentServiceRules). */
  readonly agent?: import('../actions/catalog.ts').AgentServiceTarget
}

export type TextFilterOp = typeof textFilterOps[number]
export type DateFilterOp = typeof dateFilterOps[number]
export interface TextFilter { readonly op: TextFilterOp; readonly value: string }
/** Dates are `yyyy-mm-dd`; `value2` is present exactly for `between` and `notBetween`, and is not before `value`. */
export interface DateFilter { readonly op: DateFilterOp; readonly value: string; readonly value2?: string }
/** SSMS's Filter Settings: properties combine with AND, and only those `folderSpecs[folder].filter` allows. */
export interface ExplorerFilter { readonly name?: TextFilter; readonly schema?: TextFilter; readonly owner?: TextFilter; readonly created?: DateFilter; readonly category?: TextFilter }

export interface ExplorerChildrenParams {
  readonly connectionId: string
  /** The renderer's id for this load, which cancellation names. */
  readonly requestId: string
  readonly node: ExplorerNodeRef
  /** The expanded object's subtype: it picks the folder set and the history row (a table's). */
  readonly subtype?: NodeSubtype
  /** The previous page's opaque cursor: `v1.<queryId>.<payload>`. */
  readonly cursor?: string
  readonly pageSize?: number
  readonly filter?: ExplorerFilter
  /**
   * Group by Schema is on (`objectExplorer.groupBySchema`): a database lists its schemas after the folders that stay below
   * it, and its Programmability folder only the subfolders of database-scoped objects. Only for a database and the folders
   * below it.
   */
  readonly groupBySchema?: true
}
export interface ExplorerCancelParams { readonly requestIds: readonly string[] }

export const kindScope = (kind: NodeKind): KindScope => kindSpecs[kind].scope

/**
 * A node's identity within the tree: case-sensitive, and distinct for any two refs, whatever characters names hold. The SSIS
 * and BigQuery fields are appended only when a ref has one, so every other kind keeps the key it always had
 * (tests/fixtures/explorer/ref-keys.json).
 */
export function refKey(connectionId: string, ref: ExplorerNodeRef): string {
  const object = ref.type === 'object' ? ref.object : ref.owner
  const { parent, ssisFolder, ssisProject, project, dataset, table } = object
  const key = [connectionId, ref.type, object.kind, object.database ?? null, object.schema ?? null, object.name ?? null,
    parent?.kind ?? null, parent?.schema ?? null, parent?.name ?? null, ref.type === 'folder' ? ref.folder : null]
  const ssis = ssisFolder === undefined && ssisProject === undefined ? key : [...key, ssisFolder ?? null, ssisProject ?? null]
  return JSON.stringify(project === undefined ? ssis : [...key, ssisFolder ?? null, ssisProject ?? null, project, dataset ?? null, table ?? null])
}

/** Repoint a saved filter or expansion key, including keys whose rows have since been unloaded. */
export function renamedDatabaseKey(key: string, database: string, newName: string): string {
  let fields: unknown
  try { fields = JSON.parse(key) } catch { return key }
  if (!Array.isArray(fields)) return key
  // A database owns its name in slot 5. A table, schema or other descendant names its database in slot 3.
  const slot = fields[2] === 'database' ? 5 : 3
  if (fields[slot] !== database) return key
  fields[slot] = newName
  return JSON.stringify(fields)
}

/**
 * What dragging the node into a query or Copy Name inserts: `[name]`, `[schema].[name]`, a parameter's `@name`, BigQuery's
 * backtick-quoted `` `project.dataset.table` `` (a column's quoted field path), or nothing.
 */
export function insertTextFor(ref: ExplorerNodeRef): string | undefined {
  if (ref.type !== 'object') return undefined
  const { kind, schema, name, project, dataset } = ref.object
  // A kind this build does not know (a newer backend's Search Objects hit) inserts nothing rather than failing its menu.
  if (name === undefined || !Object.hasOwn(kindSpecs, kind)) return undefined
  switch (kindSpecs[kind].insert) {
    case 'onePart': return quoteName(name)
    case 'twoPart': return schema === undefined ? undefined : quoteName(schema) + '.' + quoteName(name)
    case 'raw': return name
    case 'bqPath': return kind === 'bqColumn' ? bigQueryFieldText(name) : bigQueryPath(...[project, dataset, name].filter((part): part is string => part !== undefined))
    case 'none': return undefined
  }
}

// C0 and C1 controls (with DEL), line and paragraph separators, bidi embeddings, overrides and isolates, and the BOM.
const hidden = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g
/** A name as shown: characters that are invisible or reorder text become visible markers such as `⟨U+202E⟩`. Display only. */
export const displayText = (text: string): string => text.replace(hidden, char => `⟨U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`)
