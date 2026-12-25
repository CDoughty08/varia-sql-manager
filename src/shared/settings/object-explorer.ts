import { objectSearchLimits } from '../explorer/search.ts'
import { scriptingOptionDefs, scriptingOptionGroupLabels } from '../scripting/options.ts'
import type { BooleanSettingDef, EnumSettingDef, SettingDef } from './types'

type ScriptingDef = typeof scriptingOptionDefs[number]
/** The Scripting page's entry for one scripting option, keeping its key and enum values as literal types. */
type ScriptingEntry<D> = D extends ScriptingDef
  ? (D extends { readonly type: 'enum' } ? Omit<EnumSettingDef, 'key' | 'values'> & { readonly values: D['values'] } : Omit<BooleanSettingDef, 'key'>)
    & { readonly key: `objectExplorer.scripting.${D['key']}` }
  : never
export const scriptingSettingPrefix = 'objectExplorer.scripting.'

/**
 * SQL Server Object Explorer › Scripting: one entry per option of src/shared/scripting/options.ts, in its order and
 * groups. That file stays the options' source of truth, and the backend's embedded catalogue's.
 */
export function scriptingSettingEntries(): readonly ScriptingEntry<ScriptingDef>[] {
  return scriptingOptionDefs.map(def => {
    const common = {
      key: scriptingSettingPrefix + def.key, page: 'objectExplorer.scripting', group: scriptingOptionGroupLabels[def.group], label: def.label, description: def.description,
      ...'disabledWhen' in def ? { disabledWhen: scriptingSettingPrefix + def.disabledWhen } : {}
    }
    return def.type === 'boolean'
      ? { ...common, type: 'boolean', default: def.default }
      : { ...common, type: 'enum', values: def.values, default: def.default }
  }) as unknown as readonly ScriptingEntry<ScriptingDef>[]
}

/** Object Explorer navigation, commands and scripting settings. */
export const objectExplorerSettings = [
  {
    key: 'objectExplorer.selectTopRows', page: 'objectExplorer.commands', group: 'Table and View Options', label: 'Value for Select Top <n> Rows command', type: 'integer',
    min: 1, max: 2_147_483_647, default: 1000, keywords: ['select top', 'rows'],
    description: 'How many rows Select Top Rows reads, and the number its menu item shows.'
  },
  {
    key: 'objectExplorer.groupBySchema', page: 'objectExplorer.commands', group: 'Object Explorer', label: 'Group by Schema', type: 'boolean', default: false,
    keywords: ['schema', 'group', 'tree', 'folders'],
    description: 'Lists each database\'s schemas after its own folders, with the Tables, Views, Synonyms and Programmability folders of each schema below it; Database Triggers, Assemblies and Plan Guides stay in the database\'s Programmability folder. A filter below a schema applies to that schema\'s folder only. The Object Explorer toolbar\'s Group by Schema button turns it on and off.'
  },
  {
    key: 'objectExplorer.followActiveQuery', page: 'environment.objectExplorer', label: 'Follow active query',
    type: 'boolean', default: true, keywords: ['server', 'connection', 'scroll', 'query tab'],
    description: 'When switching query tabs, bring the server into view if its header is off-screen.'
  },
  {
    key: 'objectExplorer.autoExpandSingleChild', page: 'environment.objectExplorer', label: 'Auto-expand single children',
    type: 'boolean', default: true, keywords: ['expand', 'tree', 'folders', 'chain', 'only child'],
    description: 'When you expand a node whose only child can expand too, keep expanding down to the first node with more than one child, and select it. Each level loads as it goes; selecting another row stops it.'
  },
  {
    key: 'objectExplorer.pinnedServerHeadersTop', page: 'environment.objectExplorer', label: 'Pinned server headers at top',
    type: 'integer', min: 0, max: 10, default: 2, keywords: ['sticky', 'servers', 'scroll'],
    description: 'Maximum number of off-screen server headers to show at the top of the tree. Choose 0 to hide this edge. A short pane may fit fewer headers.'
  },
  {
    key: 'objectExplorer.pinnedServerHeadersBottom', page: 'environment.objectExplorer', label: 'Pinned server headers at bottom',
    type: 'integer', min: 0, max: 10, default: 2, keywords: ['sticky', 'servers', 'scroll'],
    description: 'Maximum number of off-screen server headers to show at the bottom of the tree. Choose 0 to hide this edge. A short pane may fit fewer headers.'
  },
  {
    key: 'objectExplorer.groupConnectionsByFolder', page: 'environment.objectExplorer', label: 'Group connections by folder',
    type: 'boolean', default: false, keywords: ['folders', 'group', 'connections', 'servers', 'organize', 'tree'],
    description: 'Group connected and remembered servers under their Connection Folders in Object Explorer. Connections without a folder stay at the top level.'
  },
  {
    key: 'objectExplorer.search.indexOnConnect', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Index objects when a server connects', type: 'boolean', default: true,
    keywords: ['search', 'index', 'objects', 'find', 'definitions'],
    description: 'Reads the names of every object Object Explorer lists that you may see, from logins and databases down to columns and parameters, two databases at a time on a session of their own, so Search Objects finds them whether or not Object Explorer has loaded them. The index is held in memory and dropped when the server disconnects (Save index between sessions keeps a copy on disk). While it is off, a server is indexed only when you ask: Build index in Search Objects, or Rebuild Search Index.'
  },
  {
    key: 'objectExplorer.search.definitions', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Index module definitions', type: 'boolean', default: true,
    keywords: ['search', 'index', 'definitions', 'procedures', 'text'],
    description: 'Also keeps the text of procedures, functions, views and triggers you may VIEW DEFINITION of, so Search Objects can find text inside them (up to 1,000,000 characters of each). When saving is on, definitions stay on disk and are searched there when evicted from memory; otherwise they stay within the index memory limit. Applies to the next build.'
  },
  {
    key: 'objectExplorer.search.memoryLimitMiB', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Index memory limit',
    type: 'integer', min: objectSearchLimits.memoryMiB.min, max: objectSearchLimits.memoryMiB.max, default: objectSearchLimits.memoryMiB.default, unit: 'MiB', applies: 'immediately',
    keywords: ['search', 'index', 'memory', 'limit', 'definitions', 'bigquery', 'ram'],
    description: 'The most memory the Search Objects indexes of all connections hold together. Applies at once to the backend. With saving on, memory works as a hot cache while the rest stays on disk: object names stay hot up to half the limit, and columns, details, definitions and listings load on demand and evict least recently used; lowering the limit evicts at once. With saving off or no key store, memory holds the whole index (definitions stop being kept once less than a quarter is free, and BigQuery leaves room for SQL Server’s definitions), and lowering it drops nothing until a server disconnects.'
  },
  {
    key: 'objectExplorer.search.saveIndex', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Save index between sessions', type: 'boolean', default: true,
    keywords: ['search', 'index', 'save', 'disk', 'cache', 'persist', 'restart', 'encrypted'],
    description: 'Saves each Search Objects index (databases, a server’s own objects, BigQuery datasets) into an encrypted SQLite database in your Varia profile, keyed from the operating system’s key store, so the disk holds the complete index and restarts skip re-reading unchanged units. Turning it off deletes the store and rebuilds units that had parts on disk from the server under memory-only rules. Clear Saved Search Indexes deletes it at any time.'
  },
  {
    key: 'objectExplorer.search.diskLimitMiB', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Saved index disk limit',
    type: 'integer', min: objectSearchLimits.store.diskMiB.min, max: objectSearchLimits.store.diskMiB.max, default: objectSearchLimits.store.diskMiB.default, unit: 'MiB',
    enabledBy: 'objectExplorer.search.saveIndex', keywords: ['search', 'index', 'save', 'disk', 'limit', 'space', 'cache'],
    description: 'Bounds the SQLite pages in use by the saved Search Objects index (its -wal file sits outside the limit and truncates when idle). When a save needs space, Varia removes unheld units unused for 30 days, then least recently used unheld units, then held units idle for 10 minutes. A save is refused—staying in memory, evictable, with the index line suggesting raising this limit—only when everything on disk was used in the last 10 minutes or one unit exceeds the limit. Clear Saved Search Indexes frees the space at any time.'
  },
  {
    key: 'objectExplorer.search.saveUnencrypted', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Save index unencrypted when there is no key store', type: 'boolean', default: false,
    enabledBy: 'objectExplorer.search.saveIndex', keywords: ['search', 'index', 'save', 'unencrypted', 'plaintext', 'keyring', 'keychain', 'linux'],
    description: 'Only matters on a system with no key store to hold the index’s key (for example Linux without GNOME Keyring or KWallet), where nothing is saved by default. Turning it on saves the index there unencrypted: the names of your servers’ objects and the text of their procedures, functions and views are then readable by any program or person that can read your files. Passwords and connection details are never part of the index. Turning it off deletes an index saved that way. While it is on, an encrypted index found when the key store does not answer is deleted and saved again unencrypted, so a key store that answers only on some launches means a rebuild at each change; while it is off, that encrypted index is kept for when the key store is back.'
  },
  {
    key: 'objectExplorer.search.bigQueryAccessibleProjects', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Index all accessible BigQuery projects', type: 'boolean', default: true,
    keywords: ['search', 'index', 'bigquery', 'projects', 'accessible', 'starred', 'columns', 'schemas'],
    description: 'A BigQuery connection’s Search Objects index discovers and indexes every accessible BigQuery project (up to the configured project limit, including tables, views, routines, models, columns and definitions) in addition to the billing project and starred projects. When off, only the billing project and starred projects are indexed. Applies to the next build.'
  },
  {
    key: 'objectExplorer.search.bigQueryMaxProjects', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Maximum accessible BigQuery projects',
    type: 'integer', min: 1, max: objectSearchLimits.bigQuery.maxProjectsCap, default: objectSearchLimits.bigQuery.maxProjects,
    enabledBy: 'objectExplorer.search.bigQueryAccessibleProjects', keywords: ['search', 'index', 'bigquery', 'projects', 'limit', 'maximum', 'cap'],
    description: 'The maximum number of accessible BigQuery projects discovered via projects.list during a Search Objects index build. Starred projects and the billing project are always indexed even when this cap is reached. Applies to the next build.'
  },
  {
    key: 'objectExplorer.search.bigQuerySkipShortLived', page: 'objectExplorer.commands', group: 'Search Objects', label: 'Leave out short-lived BigQuery tables', type: 'boolean', default: true,
    keywords: ['search', 'index', 'bigquery', 'temporary', 'expiration', 'expire', 'short-lived', 'dbt', 'tables'],
    description: 'Leaves tables created to expire within 24 hours (such as drivers\' result tables and dbt temporary tables) out of Search Objects and GoogleSQL completion, so they neither crowd the results nor make the index read their datasets again as they come and go. Ones you make with DDL in a query tab still complete by name in that connection’s editors. Object Explorer still lists them. Applies to the next build.'
  },
  ...scriptingSettingEntries()
] as const satisfies readonly SettingDef[]
