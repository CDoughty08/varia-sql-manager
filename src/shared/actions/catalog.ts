// Object Explorer actions: Select Top 1000 Rows, Rename, Delete, Properties, Take Offline, Bring Online, Detach, a login's Disable, Enable and Unlock, the Databases folder's Attach, Restore Database and Restore Files and Filegroups, which kinds, subtypes and folders offer each, the object
// dialogs and their pages, error codes and limits. It is the only declaration of what an action may touch: menus,
// context keys, the palette and docs/object-actions.md read it, and the backend embeds actionsCatalogJson() as
// Actions/actions-catalog.json (a vitest file snapshot keeps that copy in sync), so a stale tree cannot ask the backend
// for an action its catalogue does not offer. Erasable TypeScript (no enums), so Node's type stripping can load it too.
import { kindSpecs, nodeKinds, nodeStatuses, serverEngines, type FolderId, type NodeKind, type NodeStatus, type NodeSubtype, type ServerEngine } from '../explorer/catalog.ts'
import type { DatabaseRuntime } from '../explorer/status.ts'
import type { IconId } from '../icons.ts'
import { pageTitle } from '../page-title.ts'
import type { ScriptDestination } from '../scripting/catalog.ts'
import { compatibilityLevels, databaseOptionDefs, ownerNotOn, scopedConfigurationDefs, type DatabaseOptionDef } from './database.ts'
import type { LongRunKind } from '../long-runs.ts'
import { loginRules, loginSubtypes, loginsCatalog, type LoginRule, type LoginSubtype } from './logins.ts'
import { restoreCatalog, restoreMessages } from './restore.ts'
import { tablesCatalog } from './tables.ts'
import type { ProviderId } from '../providers.ts'
import { agentLimits } from '../agent/catalog.ts'

// One entry per line, so later actions and dialogs append cleanly.
/** The most rows a Properties list (Table and Database Properties) shows before it scrolls; the page's sections scroll too. */
export const propertiesGridRows = 12

export const objectActions = [
  'selectTop',
  'rename',
  'delete',
  'properties',
  'attach',
  'takeOffline',
  'bringOnline',
  'detach',
  'restore',
  'restoreFiles',
  'disable',
  'enable',
  'unlock',
  'startJob',
  'stopJob',
  'startAgent',
  'stopAgent',
  'restartAgent'
] as const
export type ObjectAction = typeof objectActions[number]
/** `query` opens and runs a query, `inline` runs on the tree row as a status-bar job (Rename's box, a login's Disable and
 *  Enable), `dialog` opens an object dialog, `create` makes a new object from a dialog opened on a folder (New Login). */
export type ActionClass = 'query' | 'inline' | 'dialog' | 'create'
/**
 * Actions that make an object rather than act on one: their dialog opens on a folder (or on a sibling), their target is
 * the object's owner (the server for a login), and no tree row offers them, so they have no ActionRow or context key. Each
 * has its own command in src/shared/commands/catalog.ts. One entry per line, so later ones (New Database) append cleanly.
 */
export const createActions = [
  'createLogin'
] as const
export type CreateAction = typeof createActions[number]
/**
 * Actions that one kind's own dialog runs for an object action's verb: Properties on a login opens Login Properties (D2c), whose
 * OK runs `loginProperties` rather than Database Properties' `properties`. Their rows are the verb's (a login row's
 * `properties`), so menus, keys and context keys stay the verb's. One entry per line.
 */
export const kindDialogActions = [
  'loginProperties',
  'tableProperties',
  'agentProperties',
  'agentJob',
  'agentAlert',
  'agentOperator',
  'agentSchedule',
  'agentProxy',
  'credential'
] as const
export type KindDialogAction = typeof kindDialogActions[number]
export interface KindDialogActionSpec {
  readonly title: string
  readonly dialog: DialogId
  readonly kind: NodeKind
  readonly verb: ObjectAction
  /** As ObjectActionSpec.engines. */
  readonly engines: readonly ServerEngine[]
  readonly cleanupMs?: number
}
/** Every action a dialog's OK can run. */
export type DialogAction = ObjectAction | CreateAction | KindDialogAction
export interface CreateActionSpec {
  readonly title: string
  readonly dialog: DialogId
  /** The servers it runs on (critic A1): the backend refuses it elsewhere before opening a connection. */
  readonly engines: readonly ServerEngine[]
  /** As ObjectActionSpec.cleanupMs. */
  readonly cleanupMs?: number
}
export const dialogIds = [
  'deleteObject',
  'databaseProperties',
  'newDatabase',
  'attachDatabase',
  'newLogin',
  'takeOffline',
  'bringOnline',
  'detachDatabase',
  'unlockLogin',
  'loginProperties',
  'tableProperties',
  'startJobAtStep',
  'startAgent',
  'stopAgent',
  'restartAgent',
  'agentProperties',
  'agentJob',
  'agentAlert',
  'agentOperator',
  'agentSchedules',
  'agentProxy',
  'credential'
] as const
export type DialogId = typeof dialogIds[number]
/** The menus an action can be placed in: Object Explorer's context menu and its Tasks submenus (src/shared/commands/menus.ts). */
export const actionMenus = ['explorer.context', 'explorer.tasks', 'explorer.tasks.restore'] as const
export type ActionMenuId = typeof actionMenus[number]
export interface ObjectActionSpec {
  /** The engines that offer this action (it runs actions.*, which serve SQL Server only); absent, SQL Server only (src/shared/providers.ts). tests/providers-catalog.test.ts checks it. */
  readonly providers?: readonly ProviderId[]
  /** The palette's title, and the menu's unless `menuTitle` is set. */
  readonly title: string
  /** The menu's title when it is shorter than the palette's (SSMS's "Disable" for "Disable Login"). */
  readonly menuTitle?: string
  readonly mnemonic: string
  /** Where the item is: Object Explorer's context menu unless it names a Tasks submenu. */
  readonly menu?: ActionMenuId
  /** Offered on this Object Explorer folder (SSMS's Databases › Attach… and Restore Database…): the placement above is the folder's
   *  context menu, and the action opens on the folder's server (Attach's request names it, `{ kind: 'server' }`). Rows offer it only
   *  where `rows` places it and their kind's row enables it. */
  readonly folder?: FolderId
  /** With `folder`, its placement on the rows whose kind offers it too (SSMS's database Tasks › Restore › Database…), as a command of
   *  its own that the palette leaves out: one context menu shows each command once (macOS's native menus answer by id). */
  readonly rows?: { readonly command: `explorer.${string}`; readonly menu: ActionMenuId; readonly title: string; readonly group: string; readonly order: number; readonly mnemonic: string }
  /** Offered on Search Objects results too (search.hit.context), in the same group and order: actions that need no tree row. */
  readonly searchResults?: true
  readonly group: string
  readonly order: number
  readonly class: ActionClass
  readonly dialog?: DialogId
  readonly command: `explorer.${string}`
  /** Offered on SQL Server's own objects too (SSMS's Properties on master, model, msdb and tempdb). */
  readonly systemObjects?: boolean
  /** The servers that offer it (critic A1). On another, the menu hides the item, and the backend refuses a request for it
   *  before opening a connection (it reads this list from actions-catalog.json). */
  readonly engines: readonly ServerEngine[]
  /** How long its compensation and cleanup steps may run after a failure or Stop, in ms (default actionLimits.cleanupMs); a
   *  Stop's reply waits stopGraceMs plus this, so it never answers an unknown outcome while Varia's own cleanup runs. */
  readonly cleanupMs?: number
  /** A long job (a restore, a verify, a backup): its DDL takes the long gate (`longPerConnection`, `longTotal`) instead of the
   *  execute gate, so other actions on the connection stay available; it reports SQL Server's STATS progress as action.progress
   *  EVENTs; and a closing generation waits for it to stop and clean up (`actionDrainMs`). */
  readonly long?: boolean
}
/** Box editions and Managed Instance: Azure SQL Database reaches one database per connection and refuses USE, so its
 *  actions are a follow-up. */
const onServers: readonly ServerEngine[] = ['box', 'managedInstance']
const actionSpecData = {
  selectTop: { title: 'Select Top 1000 Rows', mnemonic: 'w', group: '1_query', order: 3, class: 'query', command: 'explorer.selectTopRows', engines: serverEngines, searchResults: true },
  rename: { title: 'Rename', mnemonic: 'm', group: '7_edit', order: 1, class: 'inline', command: 'explorer.rename', engines: onServers },
  // SSMS underlines D, which Disconnect has in Varia's one Object Explorer menu (access keys are unique per menu).
  delete: { title: 'Delete', mnemonic: 'e', group: '7_edit', order: 2, class: 'dialog', dialog: 'deleteObject', command: 'explorer.delete', engines: onServers },
  // SSMS 22's access key for Properties is unverified; P is free in Varia's Object Explorer menu.
  properties: { title: 'Properties', mnemonic: 'p', group: '9_properties', order: 1, class: 'dialog', dialog: 'databaseProperties', command: 'explorer.properties', systemObjects: true, engines: onServers },
  // SSMS: right-click Databases › Attach… (access key A, recalled). Box editions only: Managed Instance and Azure SQL Database have no attach.
  attach: {
    title: 'Attach Database…', menuTitle: 'Attach…', mnemonic: 'a', group: '0_new', order: 2, class: 'dialog', dialog: 'attachDatabase', command: 'explorer.attachDatabase', folder: 'databases',
    engines: ['box']
  },
  // Tasks › Take Offline and Bring Online share one group. SSMS's Tasks (Microsoft Learn's SSMS 17 and 19 screenshots) shows
  // Detach…, a separator, Take Offline and Bring Online, a separator: Detach… goes alone in a group before 1_state.
  // Managed Instance cannot set OFFLINE or ONLINE, nor run sp_detach_db (Learn, T-SQL differences), so all three are box-only.
  takeOffline: { title: 'Take Database Offline', menuTitle: 'Take Offline', mnemonic: 't', menu: 'explorer.tasks', group: '1_state', order: 1, class: 'dialog', dialog: 'takeOffline', command: 'explorer.takeOffline', engines: ['box'] },
  bringOnline: { title: 'Bring Database Online', menuTitle: 'Bring Online', mnemonic: 'o', menu: 'explorer.tasks', group: '1_state', order: 2, class: 'dialog', dialog: 'bringOnline', command: 'explorer.bringOnline', engines: ['box'] },
  detach: { title: 'Detach Database…', menuTitle: 'Detach…', mnemonic: 'd', menu: 'explorer.tasks', group: '0_detach', order: 1, class: 'dialog', dialog: 'detachDatabase', command: 'explorer.detachDatabase', engines: ['box'] },
  // SSMS: right-click Databases › Restore Database… (R), and a database's Tasks › Restore › Database… (D), both recalled. A document
  // (src/renderer/src/restore), not an object dialog. Box editions only: Managed Instance restores from URL only. Its cleanup drops a
  // partly restored database this request created, which a large one can take a while to do.
  restore: {
    title: 'Restore Database…', mnemonic: 'r', group: '0_new', order: 3, class: 'dialog', command: 'explorer.restoreDatabase', folder: 'databases',
    rows: { command: 'explorer.tasks.restoreDatabase', menu: 'explorer.tasks.restore', title: 'Database…', group: '1_restore', order: 1, mnemonic: 'd' }, engines: ['box'], cleanupMs: 30_000, long: true
  },
  // SSMS: right-click Databases › Restore Files and Filegroups… (E, recalled), and a database's Tasks › Restore › Files and Filegroups… (F;
  // Learn documents this one). The same document in its files mode. It never drops a database, so it has no cleanup of its own.
  restoreFiles: {
    title: 'Restore Files and Filegroups…', mnemonic: 'e', group: '0_new', order: 4, class: 'dialog', command: 'explorer.restoreFiles', folder: 'databases',
    rows: { command: 'explorer.tasks.restoreFiles', menu: 'explorer.tasks.restore', title: 'Files and Filegroups…', group: '1_restore', order: 2, mnemonic: 'f' }, engines: ['box'], long: true
  },
  // A login's state (D4b): SSMS 22's menu words and access key are recalled, not verified. B is free in a login's menu, and
  // the two never show together (a status overlay swaps them).
  disable: { title: 'Disable Login', menuTitle: 'Disable', mnemonic: 'b', group: '6_state', order: 1, class: 'inline', command: 'explorer.disable', engines: onServers },
  enable: { title: 'Enable Login', menuTitle: 'Enable', mnemonic: 'b', group: '6_state', order: 1, class: 'inline', command: 'explorer.enable', engines: onServers },
  // Varia's own verb (D4d): SSMS unlocks only on Login Properties › Status, with a new password. U is free in a login's menu.
  unlock: { title: 'Unlock Login…', menuTitle: 'Unlock…', mnemonic: 'u', group: '6_state', order: 2, class: 'dialog', dialog: 'unlockLogin', command: 'explorer.unlock', engines: onServers },
  // A SQL Server Agent job (AG-2): SSMS's job menu has Start Job at Step… and Stop Job after New Job…; its access keys are
  // recalled, and T and O are free in a job's menu.
  startJob: { title: 'Start Job at Step…', mnemonic: 't', group: '2_job', order: 1, class: 'dialog', dialog: 'startJobAtStep', command: 'explorer.startJob', engines: onServers },
  stopJob: { title: 'Stop Job', mnemonic: 'j', group: '2_job', order: 2, class: 'inline', command: 'explorer.stopJob', engines: onServers },
  // The SQL Server Agent node's Start, Stop and Restart (AG-2): the server machine's Service Control Manager, as the Windows user
  // Varia runs as (AgentServiceControl), behind a confirmation, with a progress dialog. Each is long: it takes the long gate and a
  // closing backend waits for it (a sent Start or Stop finishes). Its cleanup budget is the statement, the wait and the read after it.
  startAgent: {
    title: 'Start SQL Server Agent', menuTitle: 'Start', mnemonic: 's', group: '2_service', order: 1, class: 'dialog', dialog: 'startAgent', command: 'explorer.startAgent',
    systemObjects: true, engines: onServers, long: true, cleanupMs: agentLimits.serviceStatementMs + agentLimits.serviceWaitMs + agentLimits.serviceReadMs
  },
  stopAgent: {
    title: 'Stop SQL Server Agent', menuTitle: 'Stop', mnemonic: 't', group: '2_service', order: 2, class: 'dialog', dialog: 'stopAgent', command: 'explorer.stopAgent',
    systemObjects: true, engines: onServers, long: true, cleanupMs: agentLimits.serviceStatementMs + agentLimits.serviceWaitMs + agentLimits.serviceReadMs
  },
  restartAgent: {
    title: 'Restart SQL Server Agent', menuTitle: 'Restart', mnemonic: 'e', group: '2_service', order: 3, class: 'dialog', dialog: 'restartAgent', command: 'explorer.restartAgent',
    systemObjects: true, engines: onServers, long: true, cleanupMs: agentLimits.serviceStatementMs + agentLimits.serviceWaitMs + agentLimits.serviceReadMs
  }
} as const satisfies { readonly [A in ObjectAction]: ObjectActionSpec }
export const objectActionSpecs: { readonly [A in ObjectAction]: ObjectActionSpec & { readonly command: typeof actionSpecData[A]['command'] } } = actionSpecData
type RowCommandOf<S> = S extends { readonly rows: { readonly command: infer C } } ? C : never
/** The action commands' ids, derived from the specs, so a new action declares its commands in one place. */
export type ActionCommandId = typeof actionSpecData[ObjectAction]['command'] | RowCommandOf<typeof actionSpecData[ObjectAction]>

// Server-scope actions: no object's row offers them, since what they make does not exist yet. A folder's menu and its
// nodes' menus place them, the server is their describe's target, and OK runs them with the new object's name (New
// Database; Attach and Restore Database are folder actions, ObjectActionSpec.folder). One entry per line, so later actions append cleanly.
export const serverActions = [
  'createDatabase'
] as const
export type ServerAction = typeof serverActions[number]
/** Every action actions.execute runs from this catalogue (the table designer's createTable is the designer catalogue's): the
 *  object actions, the server actions, the create actions (New Login) and the kind dialog actions (Login Properties). */
export type CatalogAction = ObjectAction | ServerAction | CreateAction | KindDialogAction
export interface ServerActionSpec {
  /** The engines that offer this action (it runs actions.*, which serve SQL Server only); absent, SQL Server only (src/shared/providers.ts). tests/providers-catalog.test.ts checks it. */
  readonly providers?: readonly ProviderId[]
  /** The palette's and the menu's title. */
  readonly title: string
  readonly mnemonic: string
  readonly group: string
  readonly order: number
  /** The document or dialog the command opens; its OK runs the action. */
  readonly dialog: DialogId
  readonly command: `explorer.${string}`
  /** The servers it runs on (critic A1); elsewhere the menu hides it and the backend refuses it. */
  readonly engines: readonly ServerEngine[]
  /** The folders whose menu offers it (in `group` at `order`), and the node kinds whose menu does (SSMS offers New Database on a database too). */
  readonly folders: readonly FolderId[]
  readonly kinds: readonly NodeKind[]
  /**
   * Where a node of `kinds` places it instead, when SSMS groups it with the node's own items there. The catalogue places a
   * command once per menu (macOS's native context menus show a command wherever it is placed, since main sees no target),
   * so this place is a menu-only command of its own that runs the same; the palette offers only `command`.
   */
  readonly nodePlace?: { readonly command: `explorer.${string}`; readonly group: string; readonly order: number }
  /** It registers with the long-run registry while OK runs, never with the document task. */
  readonly longRun: LongRunKind
  /** As ObjectActionSpec.cleanupMs. */
  readonly cleanupMs?: number
}
const serverActionSpecData = {
  // SSMS 22's Databases menu: New Database…, Attach…, Restore Database…, Restore Files and Filegroups…; its access key for New
  // Database is recalled as N. On a database SSMS's first group is New Database…, New Query and Script Database as (Microsoft
  // Learn's SSMS 17 and 19 screenshots), so there it joins New Query's group, first. Azure SQL Managed Instance creates
  // databases without files, so it is a follow-up.
  createDatabase: {
    title: 'New Database…', mnemonic: 'n', group: '0_new', order: 1, dialog: 'newDatabase', command: 'explorer.newDatabase', engines: ['box'], folders: ['databases'], kinds: ['database'],
    nodePlace: { command: 'explorer.newDatabaseOnDatabase', group: '1_query', order: 1 }, longRun: 'newDatabase'
  }
} as const satisfies { readonly [A in ServerAction]: ServerActionSpec }
export const serverActionSpecs: { readonly [A in ServerAction]: ServerActionSpec & { readonly command: typeof serverActionSpecData[A]['command'] } } = serverActionSpecData
type NodePlaceCommands = { readonly [A in ServerAction]: typeof serverActionSpecData[A] extends { readonly nodePlace: { readonly command: infer C } } ? C : never }[ServerAction]
export type ServerActionCommandId = typeof serverActionSpecData[ServerAction]['command'] | NodePlaceCommands
export const isServerAction = (action: string): action is ServerAction => (serverActions as readonly string[]).includes(action)
/** An action's servers, from whichever list declares it. */
export const catalogActionEngines = (action: CatalogAction): readonly ServerEngine[] =>
  isServerAction(action) ? serverActionSpecs[action].engines : isCreateAction(action) ? createActionSpecs[action].engines
    : isKindDialogAction(action) ? kindDialogActionSpecs[action].engines : objectActionSpecs[action].engines

/** '' = not offered (hidden); 'disabled' = shown greyed, as SSMS shows Rename and Delete on system objects. */
export type ActionState = '' | 'disabled' | 'enabled'
export type ActionRow = Partial<Record<ObjectAction, 'enabled' | 'disabled'>>
/** A status's change to a row: each action it names takes that state, and '' takes the action away. */
export type ActionRowOverlay = Partial<Record<ObjectAction, ActionState>>
export interface ActionKindSpec {
  /** A node without a subtype, and subtypes `subtypes` does not list. */
  readonly row: ActionRow
  readonly subtypes?: Partial<Record<NodeSubtype, ActionRow>>
  /** Overlaid on the subtype's row for a node with that status (a disabled login offers Enable in place of Disable). */
  readonly statuses?: Partial<Record<NodeStatus, ActionRowOverlay>>
  /** A subtype's own overlay for a status, in place of `statuses`' (a disabled system login keeps Enable greyed). */
  readonly subtypeStatuses?: Partial<Record<NodeSubtype, Partial<Record<NodeStatus, ActionRowOverlay>>>>
  /** The kind's own dialog for a verb, in place of the verb's (a login's Properties opens Login Properties). */
  readonly dialogs?: Partial<Record<ObjectAction, DialogId>>
  /** The verb's title on this kind where it differs from the action's ("Enable Job" for the shared `enable`): the unavailable
   *  hints and the docs use it, while the menu shows the action's short `menuTitle`. */
  readonly titles?: Partial<Record<ObjectAction, string>>
}
const all: ActionRow = { selectTop: 'enabled', rename: 'enabled', delete: 'enabled' }
const selectOnly: ActionRow = { selectTop: 'enabled', rename: 'disabled', delete: 'disabled' }
/** Properties opens on every table, SQL Server's own and the special ones included, as in SSMS (Table Properties); its Apply refuses what may not change. */
const withProperties = (row: ActionRow): ActionRow => ({ ...row, properties: 'enabled' })
const editable: ActionRow = { rename: 'enabled', delete: 'enabled' }
const locked: ActionRow = { rename: 'disabled', delete: 'disabled' }
/** The login verbs whose rows this catalogue declares from logins.ts' rules. Enable is not here: only a disabled login's overlay
 *  offers it. Unlock is offered whatever the login's state: only LOGINPROPERTY knows whether it is locked out, so its dialog says.
 *  Properties (D2c) opens on every login, SQL Server's own included, as in SSMS: its OK refuses what may not change. */
export const loginRowVerbs = ['disable', 'unlock', 'rename', 'delete'] as const satisfies readonly ObjectAction[]
const ruleState = (rule: LoginRule): 'enabled' | 'disabled' | undefined => rule === 'allowed' ? 'enabled' : rule === 'greyed' ? 'disabled' : undefined
const loginRow = (subtype: LoginSubtype): ActionRow => ({
  ...Object.fromEntries(loginRowVerbs.flatMap(verb => { const state = ruleState(loginRules[subtype][verb]); return state ? [[verb, state]] : [] })),
  properties: 'enabled'
})
/** A disabled login offers Enable, as its subtype's rule says, in place of Disable. A login whose CONNECT SQL is denied keeps
 *  Disable: Grant is Login Properties' Status page (D2c), and ENABLE leaves the DENY in place. */
const loginDisabled = (subtype: LoginSubtype): ActionRowOverlay => ({ disable: '', enable: ruleState(loginRules[subtype].enable) ?? '' })
// Temporal, ledger, FileTable and external tables need SYSTEM_VERSIONING and ledger handling before they can be renamed
// or dropped (a follow-up); a dropped ledger table or view can be neither selected from nor changed.
export const actionKindSpecs: { readonly [K in NodeKind]?: ActionKindSpec } = {
  table: {
    row: withProperties(all),
    subtypes: {
      system: withProperties(selectOnly), systemVersioned: withProperties(selectOnly), history: withProperties(selectOnly), updatableLedger: withProperties(selectOnly),
      appendOnlyLedger: withProperties(selectOnly), ledgerHistory: withProperties(selectOnly), fileTable: withProperties(selectOnly), external: withProperties(selectOnly),
      droppedLedger: withProperties(locked)
    },
    dialogs: { properties: 'tableProperties' }
  },
  view: { row: all, subtypes: { system: selectOnly, ledger: selectOnly, droppedLedger: locked } },
  procedure: { row: editable, subtypes: { system: locked, extended: locked, replicationFilter: locked } },
  // DROP AGGREGATE is a follow-up; sp_rename renames an aggregate like any object.
  function: { row: editable, subtypes: { aggregate: { rename: 'enabled', delete: 'disabled' } } },
  // Properties opens for every database, SQL Server's own included; a snapshot's opens read-only. SQL Server's own databases
  // cannot be taken offline (Learn: not master or tempdb; Varia greys all four, as SSMS does) nor detached (Learn), and a
  // snapshot can be neither. Restoring SQL Server's own databases, or their files, is greyed in wave 5 (critic A19,
  // restoreMessages.systemDatabase); a snapshot cannot be restored over.
  database: {
    row: { ...editable, properties: 'enabled', takeOffline: 'enabled', bringOnline: 'enabled', detach: 'enabled', restore: 'enabled', restoreFiles: 'enabled' },
    subtypes: { system: { ...locked, properties: 'enabled', takeOffline: 'disabled', bringOnline: 'disabled', detach: 'disabled', restore: 'disabled', restoreFiles: 'disabled' }, snapshot: { rename: 'disabled', delete: 'enabled', properties: 'enabled' } }
  },
  // A login of a type the Logins folder does not list has no subtype, and no actions.
  login: {
    row: {},
    subtypes: Object.fromEntries(loginSubtypes.map(subtype => [subtype, loginRow(subtype)])),
    subtypeStatuses: Object.fromEntries(loginSubtypes.map(subtype => [subtype, { disabled: loginDisabled(subtype) }])),
    dialogs: { properties: 'loginProperties' }
  },
  // A SQL Server Agent job (AG-2): a disabled job offers Enable in place of Disable, as a login does. msdb refuses what the login may not
  // do (another owner's job below SQLAgentOperatorRole) as a value.
  agentJob: {
    row: { startJob: 'enabled', stopJob: 'enabled', disable: 'enabled', rename: 'enabled', delete: 'enabled', properties: 'enabled' },
    statuses: { disabled: { disable: '', enable: 'enabled' } },
    titles: { enable: 'Enable Job', disable: 'Disable Job', rename: 'Rename Job', delete: 'Delete Job' },
    // Properties opens the job document (AG-6a); another owner's job opens read-only, as the describe says.
    dialogs: { properties: 'agentJob' }
  },
  // SQL Server Agent alerts and operators (AG-7): a disabled one offers Enable in place of Disable; Properties opens its document. Only sysadmin
  // may change them: msdb refuses the others with PERMISSION_DENIED, and the documents open read-only.
  agentAlert: {
    row: { disable: 'enabled', rename: 'enabled', delete: 'enabled', properties: 'enabled' },
    statuses: { disabled: { disable: '', enable: 'enabled' } },
    titles: { enable: 'Enable Alert', disable: 'Disable Alert', rename: 'Rename Alert', delete: 'Delete Alert' },
    dialogs: { properties: 'agentAlert' }
  },
  agentOperator: {
    row: { disable: 'enabled', rename: 'enabled', delete: 'enabled', properties: 'enabled' },
    statuses: { disabled: { disable: '', enable: 'enabled' } },
    titles: { enable: 'Enable Operator', disable: 'Disable Operator', rename: 'Rename Operator', delete: 'Delete Operator' },
    dialogs: { properties: 'agentOperator' }
  },
  // The SQL Server Agent node: Start, Stop and Restart of its service, narrowed by agentServiceRules.
  // Its Properties (AG-8a) opens SQL Server Agent Properties for every login msdb lets read them; the describe says when it is read-only.
  agent: { row: { startAgent: 'enabled', stopAgent: 'enabled', restartAgent: 'enabled', properties: 'enabled' }, dialogs: { properties: 'agentProperties' } },
  // A SQL Server Agent proxy (AG-8b): Rename (sp_update_proxy @new_name) and Delete (sp_delete_proxy) by its name and id; Properties opens the
  // proxy document. Only sysadmin sees the Proxies folder, and msdb refuses anyone else's change as a value.
  agentProxy: {
    row: { rename: 'enabled', delete: 'enabled', properties: 'enabled' },
    titles: { rename: 'Rename Proxy', delete: 'Delete Proxy' },
    dialogs: { properties: 'agentProxy' }
  },
  // A credential on Security › Credentials (AG-8b): Properties opens the credential document, read-only without ALTER ANY CREDENTIAL.
  credential: { row: { properties: 'enabled' }, dialogs: { properties: 'credential' } }
}
/** A verb's title on a kind: the kind's own (`titles`), else the action's. */
export const actionTitle = (kind: NodeKind | 'folder', action: ObjectAction): string => (kind !== 'folder' && actionKindSpecs[kind]?.titles?.[action]) || objectActionSpecs[action].title
/** The dialog a verb opens on a kind: the kind's own (a login's Login Properties), else the verb's. */
export const actionDialog = (kind: NodeKind, action: ObjectAction): DialogId | undefined => actionKindSpecs[kind]?.dialogs?.[action] ?? objectActionSpecs[action].dialog

/** A row with an overlay applied: the actions it names take its state, and '' removes them. */
export function overlayRow(row: ActionRow, overlay: ActionRowOverlay | undefined): ActionRow {
  if (!overlay) return row
  return Object.fromEntries(objectActions.flatMap(action => { const state = action in overlay ? overlay[action] : row[action]; return state ? [[action, state]] : [] })) as ActionRow
}
/**
 * The row of a kind, subtype and status, or undefined when the kind offers no actions (or the subtype is not the kind's).
 * A status the kind has no overlay for leaves the subtype's row as it is. `specs` is for tests, until a kind declares overlays.
 */
export function actionRow(kind: NodeKind, subtype?: NodeSubtype, status?: NodeStatus, specs: { readonly [K in NodeKind]?: ActionKindSpec } = actionKindSpecs): ActionRow | undefined {
  const spec = specs[kind]
  if (!spec || subtype !== undefined && !kindSpecs[kind].subtypes?.includes(subtype)) return undefined
  const row = (subtype && spec.subtypes?.[subtype]) || spec.row
  return status ? overlayRow(row, (subtype && spec.subtypeStatuses?.[subtype]?.[status]) || spec.statuses?.[status]) : row
}
/** The statuses a kind has overlays for, its subtypes' included, in `nodeStatuses` order. */
export const actionStatuses = (kind: NodeKind): NodeStatus[] => {
  const spec = actionKindSpecs[kind]
  return nodeStatuses.filter(status => spec?.statuses?.[status] || Object.values(spec?.subtypeStatuses ?? {}).some(overlays => overlays?.[status]))
}

/** sys.databases.state by name; values SQL Server may add later are `other`. */
export const databaseStateIds = { 0: 'online', 1: 'restoring', 2: 'recovering', 3: 'recoveryPending', 4: 'suspect', 5: 'emergency', 6: 'offline', 7: 'copying', 10: 'offlineSecondary' } as const
export type DatabaseStateId = typeof databaseStateIds[keyof typeof databaseStateIds] | 'other'
export const databaseStateOf = (state: number): DatabaseStateId => (databaseStateIds as Readonly<Record<number, DatabaseStateId>>)[state] ?? 'other'
/** sys.databases.user_access by name. */
export type DatabaseAccessId = 'multi' | 'single' | 'restricted'
export const databaseAccessOf = (userAccess: number): DatabaseAccessId => userAccess === 1 ? 'single' : userAccess === 2 ? 'restricted' : 'multi'
/**
 * A rule that narrows an enabled database action by the database's runtime state. It applies when the state is one of
 * `states`, the access one of `access`, or (`readOnly`) the database is read-only or standby, and then greys the action, or
 * hides it (`hide`). The first rule that applies wins; its `reason` is why the action is unavailable.
 */
export interface DatabaseActionRule {
  readonly action: ObjectAction
  readonly states?: readonly DatabaseStateId[]
  readonly access?: readonly DatabaseAccessId[]
  readonly readOnly?: true
  readonly hide?: true
  readonly reason: string
}
/** The database rules, in order. Wave 5's database actions (Take Offline, Bring Online, Detach, Restore) add theirs here;
 *  the backend's preflight re-derives the state before any DDL runs. */
export const databaseActionRules: readonly DatabaseActionRule[] = [
  { action: 'takeOffline', states: ['offline'], reason: 'The database is offline.' },
  // Learn (database states): a database that is restoring cannot be set OFFLINE, ONLINE or EMERGENCY.
  { action: 'takeOffline', states: ['restoring', 'recovering', 'copying', 'offlineSecondary'], reason: 'A database that is restoring or recovering cannot be taken offline.' },
  { action: 'bringOnline', states: ['online'], reason: 'The database is online.' },
  { action: 'bringOnline', states: ['restoring', 'recovering', 'copying'], reason: 'A database that is restoring or recovering cannot be brought online.' },
  { action: 'detach', states: ['restoring', 'recovering', 'copying'], reason: 'Wait until it finishes restoring or recovering.' },
  // Learn (sp_detach_db): a suspect database must be put into EMERGENCY mode before it can be detached.
  { action: 'detach', states: ['suspect', 'recoveryPending'], reason: 'Set the database to EMERGENCY with T-SQL before you detach it.' },
  // MODIFY NAME opens the database: SQL Server answers 942 for one that is offline (probed on 2025), and the other states cannot be opened either.
  { action: 'rename', states: ['restoring', 'recovering', 'recoveryPending', 'suspect', 'emergency', 'offline', 'copying', 'offlineSecondary', 'other'], reason: 'The database must be online to be renamed.' },
  // MODIFY NAME checkpoints the database: SQL Server answers 902 for one that is read-only (probed on 2025), standby included, so
  // closing the connections first would end them for a rename that cannot succeed.
  { action: 'rename', readOnly: true, reason: 'A read-only database cannot be renamed.' }
]
const ruleApplies = (rule: DatabaseActionRule, runtime: DatabaseRuntime) =>
  !!(rule.states?.includes(databaseStateOf(runtime.state)) || rule.access?.includes(databaseAccessOf(runtime.userAccess)) || rule.readOnly && (runtime.readOnly || runtime.standby))
/**
 * A database's row narrowed by its runtime state, and why each narrowed action is unavailable. Without a runtime (the
 * state is unknown) the row stands: better a working item whose preflight refuses with the server's reason than a
 * missing one.
 */
export function databaseActionState(row: ActionRow, runtime: DatabaseRuntime | undefined, rules: readonly DatabaseActionRule[] = databaseActionRules): { readonly row: ActionRow; readonly reasons: Partial<Record<ObjectAction, string>> } {
  if (!runtime) return { row, reasons: {} }
  const narrowed: ActionRow = {}, reasons: Partial<Record<ObjectAction, string>> = {}
  for (const action of objectActions) {
    const state = row[action]
    if (!state) continue
    const rule = state === 'enabled' ? rules.find(item => item.action === action && ruleApplies(item, runtime)) : undefined
    if (rule) reasons[action] = rule.reason
    if (!rule?.hide) narrowed[action] = rule ? 'disabled' : state
  }
  return { row: narrowed, reasons }
}

/**
 * What the SQL Server Agent node's Start, Stop and Restart depend on: whether Varia runs on Windows (only Windows has a Service Control
 * Manager client), whether the server is a failover cluster instance (`agent.profile`; undefined until it is read), the sampled
 * service state and startup type (`explorer.agentService`: 1 stopped, 2 start pending, 3 stop pending, 4 running, 5-7 continue,
 * pause pending and paused; startup 4 disabled; undefined when unknown), and whether a start, stop or restart of it already runs in
 * this window. The server's platform comes from the target's `linux` and `engine`.
 */
export interface AgentServiceTarget {
  readonly windowsClient: boolean
  readonly clustered?: boolean
  readonly state?: number
  readonly startup?: number
  readonly busy?: boolean
}
export type AgentServiceAction = 'startAgent' | 'stopAgent' | 'restartAgent'
export const agentServiceActions = ['startAgent', 'stopAgent', 'restartAgent'] as const satisfies readonly AgentServiceAction[]
export const isAgentServiceAction = (action: string): action is AgentServiceAction => (agentServiceActions as readonly string[]).includes(action)
/**
 * One rule that greys the service verbs it names; the first that applies to a verb wins. Without a sample the state is unknown, not
 * unreadable, so the verbs stay enabled and the dialog's own describe decides (as a database's rules do without a runtime). Varia on
 * macOS or Linux, a Linux server, Managed Instance and a failover cluster instance keep the verbs in the menu, greyed with the reason;
 * the backend's preflight refuses them NOT_SUPPORTED all the same.
 */
export interface AgentServiceRule {
  readonly id: 'client' | 'linux' | 'managedInstance' | 'clustered' | 'busy' | 'pending' | 'running' | 'stopped' | 'disabled'
  readonly actions: readonly AgentServiceAction[]
  readonly when: string
  readonly reason: string
}
export const agentServiceRules: readonly AgentServiceRule[] = [
  { id: 'client', actions: agentServiceActions, when: 'Varia is not running on Windows', reason: 'Starting and stopping SQL Server Agent needs Varia on Windows.' },
  { id: 'linux', actions: agentServiceActions, when: 'the server runs on Linux', reason: 'On Linux, use systemctl on the server.' },
  { id: 'managedInstance', actions: agentServiceActions, when: 'the server is Azure SQL Managed Instance', reason: 'Azure SQL Managed Instance runs SQL Server Agent itself.' },
  { id: 'clustered', actions: agentServiceActions, when: 'the server is a failover cluster instance', reason: 'Use Failover Cluster Manager for a clustered instance.' },
  { id: 'busy', actions: agentServiceActions, when: 'a start, stop or restart of SQL Server Agent runs in this window', reason: 'SQL Server Agent is being started or stopped.' },
  { id: 'pending', actions: agentServiceActions, when: 'the service is starting, stopping, resuming, pausing or paused', reason: 'SQL Server Agent is changing state; try again when it settles.' },
  { id: 'running', actions: ['startAgent'], when: 'the service is running', reason: 'SQL Server Agent is running.' },
  { id: 'stopped', actions: ['stopAgent', 'restartAgent'], when: 'the service is stopped', reason: 'SQL Server Agent is stopped.' },
  { id: 'disabled', actions: ['startAgent', 'restartAgent'], when: "the service's startup type is Disabled", reason: 'The SQL Server Agent service is disabled.' }
]
const agentRuleApplies = (id: AgentServiceRule['id'], target: ActionTarget, agent: AgentServiceTarget): boolean => {
  switch (id) {
    case 'client': return !agent.windowsClient
    case 'linux': return !!target.linux
    case 'managedInstance': return target.engine === 'managedInstance'
    case 'clustered': return !!agent.clustered
    case 'busy': return !!agent.busy
    case 'pending': return agent.state !== undefined && agent.state !== 1 && agent.state !== 4
    case 'running': return agent.state === 4
    case 'stopped': return agent.state === 1
    case 'disabled': return agent.startup === 4
  }
}
/** The Agent node's row narrowed by its service facts, and why each greyed verb is unavailable. Without facts the row stands. */
export function agentServiceActionState(row: ActionRow, target: ActionTarget, rules: readonly AgentServiceRule[] = agentServiceRules): { readonly row: ActionRow; readonly reasons: Partial<Record<ObjectAction, string>> } {
  const agent = target.agent
  if (!agent) return { row, reasons: {} }
  const narrowed: ActionRow = { ...row }, reasons: Partial<Record<ObjectAction, string>> = {}
  for (const action of agentServiceActions) {
    if (row[action] !== 'enabled') continue
    const rule = rules.find(item => item.actions.includes(action) && agentRuleApplies(item.id, target, agent))
    if (rule) { narrowed[action] = 'disabled'; reasons[action] = rule.reason }
  }
  return { row: narrowed, reasons }
}

/**
 * What the selection is: a folder, or an object with its subtype, its status badge, a database's runtime state, and the
 * kind of server it is on. Each fact narrows the menu only when it is known.
 */
export interface ActionTarget {
  readonly kind: NodeKind | 'folder'
  /** A folder's id: the folder actions (`ObjectActionSpec.folder`) are offered on it. */
  readonly folder?: FolderId
  readonly subtype?: NodeSubtype
  readonly status?: NodeStatus
  readonly database?: DatabaseRuntime
  readonly engine?: ServerEngine
  /** The server runs on Linux (the connection's profile). */
  readonly linux?: boolean
  /** The SQL Server Agent node: what its Start, Stop and Restart depend on (agentServiceRules). */
  readonly agent?: AgentServiceTarget
}
const noActions = Object.freeze(Object.fromEntries(objectActions.map(action => [action, '']))) as Readonly<Record<ObjectAction, ActionState>>
/** Whether an action with these `engines` is offered on a server of `engine`; an unknown engine offers it. */
export const offeredOnEngine = (engines: readonly ServerEngine[] | undefined, engine: ServerEngine | undefined): boolean => !engine || !engines || engines.includes(engine)
/** What `actionMenuState` reads, for tests until the catalogue declares engines, overlays and database rules. */
export interface ActionMenuSources {
  readonly kinds?: { readonly [K in NodeKind]?: ActionKindSpec }
  readonly actions?: { readonly [A in ObjectAction]?: Pick<ObjectActionSpec, 'engines' | 'folder' | 'rows'> }
  readonly rules?: readonly DatabaseActionRule[]
}
/**
 * Each action's state for a node: 'enabled', 'disabled' (greyed) or '' (not offered). The kind's row with its status
 * overlay, narrowed for a database by its runtime state, then hidden on a server whose engine the action does not serve.
 * A folder offers the actions declared on it (`ObjectActionSpec.folder`), on the engines they serve; a row offers a folder's
 * action only where the action places it on rows (`rows`).
 */
export function actionMenuState(target: ActionTarget | undefined, sources: ActionMenuSources = {}): Readonly<Record<ObjectAction, ActionState>> {
  if (!target) return noActions
  const specs: { readonly [A in ObjectAction]?: Pick<ObjectActionSpec, 'engines' | 'folder' | 'rows'> } = sources.actions ?? objectActionSpecs
  if (target.kind === 'folder') {
    if (!target.folder || !objectActions.some(action => specs[action]?.folder === target.folder)) return noActions
    return Object.fromEntries(objectActions.map(action => [action, specs[action]?.folder === target.folder && offeredOnEngine(specs[action]?.engines, target.engine) ? 'enabled' : ''])) as Record<ObjectAction, ActionState>
  }
  const status = target.status && (nodeStatuses as readonly string[]).includes(target.status) ? target.status : undefined
  const listed = actionRow(target.kind, target.subtype, status, sources.kinds)
  if (!listed) return noActions
  const row = target.kind === 'database' ? databaseActionState(listed, target.database, sources.rules).row : target.kind === 'agent' ? agentServiceActionState(listed, target).row : listed
  const onRows = (action: ObjectAction) => specs[action]?.folder === undefined || specs[action]?.rows !== undefined
  return Object.fromEntries(objectActions.map(action => [action, onRows(action) && offeredOnEngine(specs[action]?.engines, target.engine) ? row[action] ?? '' : ''])) as Record<ObjectAction, ActionState>
}
/** Why the database's state greys each action it greys (the rules' reasons), for a database target; empty for anything else. */
export function actionMenuReasons(target: ActionTarget | undefined, sources: ActionMenuSources = {}): Partial<Record<ObjectAction, string>> {
  if (target?.kind !== 'database' && target?.kind !== 'agent') return {}
  const status = target.status && (nodeStatuses as readonly string[]).includes(target.status) ? target.status : undefined
  const listed = actionRow(target.kind, target.subtype, status, sources.kinds)
  if (!listed) return {}
  return target.kind === 'agent' ? agentServiceActionState(listed, target).reasons : databaseActionState(listed, target.database, sources.rules).reasons
}
/** Whether some row of the kind enables the action: what main checks before the backend re-derives the subtype. */
export function actionOffered(kind: NodeKind, action: ObjectAction): boolean {
  const statuses = [undefined, ...actionStatuses(kind)]
  return [undefined, ...kindSpecs[kind].subtypes ?? []].some(subtype => statuses.some(status => actionRow(kind, subtype, status)?.[action] === 'enabled'))
}

const pascal = <S extends string>(text: S) => (text.charAt(0).toUpperCase() + text.slice(1)) as Capitalize<S>
export type ActionContextKey = `explorerAction${Capitalize<ObjectAction>}`
export const actionContextKey = (action: ObjectAction): ActionContextKey => `explorerAction${pascal(action)}`
export type ActionContextValues = { readonly [K in ActionContextKey]: ActionState }
/** The state context keys a selection publishes: `explorerAction<Action>`. */
export const actionContextValues = (state: Readonly<Record<ObjectAction, ActionState>>): ActionContextValues =>
  Object.fromEntries(objectActions.map(action => [actionContextKey(action), state[action]])) as ActionContextValues

/** Keys only while Object Explorer has focus and no text field does (the inline rename box, a filter field). */
// Not on a Search Objects result in Object Explorer's search, whose focus is in the pane but whose keys are not the tree's selection's.
export const explorerKeyWhen = "activePanel == 'explorer' && !textInputFocus && !searchHitsFocus"
export interface ActionKeybinding { readonly key?: string; readonly win?: string; readonly linux?: string; readonly mac?: string; readonly when: string }
/** Where an action command appears, in the shape of `MenuPlacement`. */
export interface ActionMenuPlacement {
  readonly menu: ActionMenuId | 'search.hit.context'
  readonly group: string
  readonly order: number
  /** The menu's title when it differs from the palette's. */
  readonly title?: string
  readonly mnemonic: string
  readonly when: string
}
/** A command catalogue entry, in the shape of `CommandDescriptor`. */
export interface ActionCommandEntry {
  readonly title: string
  readonly category: 'Object Explorer'
  readonly icon: IconId
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly titleSetting?: { readonly setting: 'objectExplorer.selectTopRows'; readonly template: string }
  readonly keybindings?: readonly ActionKeybinding[]
  readonly menus: readonly [ActionMenuPlacement, ...ActionMenuPlacement[]]
  /** A menu-only command: a row placement (`rows`) or a server action's node place (ServerActionSpec.nodePlace); the palette offers
   *  the action once, through its main command. */
  readonly palette?: false
  /** The spec's `providers`, so the command is offered for the engines the action is. */
  readonly providers?: readonly ProviderId[]
}
const commandData: { readonly [A in ObjectAction]: Omit<ActionCommandEntry, 'title' | 'category' | 'precondition' | 'menus'> & { readonly documentTask: boolean } } = {
  selectTop: {
    icon: 'table', keywords: ['select', 'rows', 'query', 'view'], documentTask: true, unavailableHint: 'Select a table or view in Object Explorer.',
    titleSetting: { setting: 'objectExplorer.selectTopRows', template: 'Select Top {n} Rows' }
  },
  rename: { icon: 'edit', keywords: ['name'], documentTask: false, unavailableHint: 'Select a table, view, stored procedure, function, user database, or login.', keybindings: [{ key: 'f2', when: explorerKeyWhen }] },
  // ⌘⌫ deletes in macOS's Finder; the forward Delete key works there too.
  delete: {
    icon: 'trash', keywords: ['drop', 'remove'], documentTask: false, unavailableHint: 'Select a table, view, stored procedure, function, user database, database snapshot, or login.',
    keybindings: [{ win: 'delete', linux: 'delete', mac: 'mod+backspace', when: explorerKeyWhen }, { mac: 'delete', when: explorerKeyWhen }]
  },
  // ⌘I is Finder's Get Info. Alt+Enter is reserved on Windows and Linux, and SSMS 22's binding is unverified, so there is no key there.
  properties: {
    icon: 'settings-gear', keywords: ['options', 'files', 'filegroups', 'recovery', 'compatibility', 'collation', 'settings', 'login', 'password', 'roles', 'mapping', 'table', 'tracking', 'extended', 'escalation', 'permissions'], documentTask: false,
    unavailableHint: 'Select a database, table or login in Object Explorer.', keybindings: [{ mac: 'meta+i', when: explorerKeyWhen }]
  },
  // No default key, as in SSMS.
  attach: { icon: 'plug', keywords: ['attach', 'mdf', 'ldf', 'files', 'detached'], documentTask: false, unavailableHint: 'Select the Databases folder of a connected SQL Server in Object Explorer.' },
  // No keys, as in SSMS.
  takeOffline: { icon: 'debug-disconnect', keywords: ['offline', 'database', 'state', 'tasks'], documentTask: false, unavailableHint: 'Select an online user database in Object Explorer.' },
  bringOnline: { icon: 'plug', keywords: ['online', 'database', 'state', 'tasks'], documentTask: false, unavailableHint: 'Select an offline user database in Object Explorer.' },
  // There is no eject codicon; export reads as "take it out of the server".
  detach: { icon: 'export', keywords: ['detach', 'database', 'tasks', 'files'], documentTask: false, unavailableHint: 'Select a user database in Object Explorer.' },
  // No key, as in SSMS. A restore is a long run (LongRunService), never a document task.
  restore: {
    icon: 'history', keywords: ['backup', 'recover', 'recovery', 'bak', 'tail', 'log'], documentTask: false,
    unavailableHint: `Select the Databases folder or a user database on SQL Server. ${restoreMessages.systemDatabase}`
  },
  restoreFiles: {
    icon: 'history', keywords: ['backup', 'recover', 'file', 'filegroup', 'piecemeal', 'online'], documentTask: false,
    unavailableHint: `Select the Databases folder or a user database on SQL Server. ${restoreMessages.systemDatabase}`
  },
  // SSMS has no keys for either.
  disable: { icon: 'circle-slash', keywords: ['login', 'account', 'block', 'deactivate'], documentTask: false, unavailableHint: 'Select an enabled login in Object Explorer.' },
  enable: { icon: 'pass', keywords: ['login', 'account', 'allow', 'activate'], documentTask: false, unavailableHint: 'Select a disabled login in Object Explorer.' },
  unlock: { icon: 'unlock', keywords: ['login', 'account', 'locked', 'lockout', 'password', 'policy'], documentTask: false, unavailableHint: 'Select a SQL Server login in Object Explorer.' },
  // SSMS has no keys for the Agent verbs.
  startJob: { icon: 'play', keywords: ['agent', 'job', 'run', 'step', 'execute'], documentTask: false, unavailableHint: 'Select a SQL Server Agent job in Object Explorer.' },
  stopJob: { icon: 'debug-stop', keywords: ['agent', 'job', 'cancel', 'running'], documentTask: false, unavailableHint: 'Select a SQL Server Agent job in Object Explorer.' },
  startAgent: { icon: 'play', keywords: ['agent', 'service', 'sqlserveragent'], documentTask: false, unavailableHint: 'Select the SQL Server Agent node in Object Explorer.' },
  stopAgent: { icon: 'debug-stop', keywords: ['agent', 'service', 'sqlserveragent'], documentTask: false, unavailableHint: 'Select the SQL Server Agent node in Object Explorer.' },
  restartAgent: { icon: 'debug-restart', keywords: ['agent', 'service', 'sqlserveragent'], documentTask: false, unavailableHint: 'Select the SQL Server Agent node in Object Explorer.' }
}
/**
 * The action commands, keyed by their command ids (explorer.selectTopRows keeps PR4's id). A long-running action (a
 * restore, New Database) never sets `documentTask`: it registers with the renderer's long-run registry, so closing the
 * window is refused with a message instead of waiting on it.
 */
export function actionCommandEntries(): { readonly [K in ActionCommandId]: ActionCommandEntry } {
  return Object.fromEntries(objectActions.flatMap(action => {
    const spec: ObjectActionSpec = objectActionSpecs[action], { documentTask, ...data } = commandData[action], key = actionContextKey(action)
    // The keys describe the selection, which a node's menu has just selected; the empty area's menu keeps it, so it opts out. A
    // folder's action places itself on its folder, and on rows only through `rows`, so each placement names the nodes it is for.
    const placement: ActionMenuPlacement = {
      menu: spec.menu ?? 'explorer.context', group: spec.group, order: spec.order, ...spec.menuTitle ? { title: spec.menuTitle } : {}, mnemonic: spec.mnemonic,
      when: spec.folder ? `${key} != '' && explorerNode == 'folder'` : `${key} != '' && explorerNode != 'background' && !explorerMultiSelected`
    }
    const precondition = `backendReady && ${key} == 'enabled'` + (documentTask ? ' && !documentBusy' : '')
    // A Search Objects result's menu stands in the result's keys for the selection's (`selectionContextOf`).
    const search: ActionMenuPlacement[] = spec.searchResults ? [{ ...placement, menu: 'search.hit.context', when: `${key} != ''` }] : []
    const entry: ActionCommandEntry = { title: spec.title, category: 'Object Explorer', ...data, precondition, menus: [placement, ...search], ...spec.providers ? { providers: spec.providers } : {} }
    if (!spec.rows) return [[spec.command, entry]]
    const { command, ...rows } = spec.rows
    const row: ActionCommandEntry = { ...entry, palette: false, menus: [{ ...rows, when: `${key} != '' && explorerNode != 'folder' && explorerNode != 'background' && !explorerMultiSelected` }] }
    return [[spec.command, entry], [command, row]]
  })) as { readonly [K in ActionCommandId]: ActionCommandEntry }
}

const anyOf = (clauses: readonly string[]) => clauses.length === 1 ? clauses[0] : `(${clauses.join(' || ')})`
const serverCommandData: { readonly [A in ServerAction]: Pick<ActionCommandEntry, 'icon' | 'keywords' | 'unavailableHint'> } = {
  createDatabase: { icon: 'database', keywords: ['create', 'database', 'add', 'files'], unavailableHint: 'Select the Databases folder, or a database, of a SQL Server in Object Explorer.' }
}
/**
 * The server actions' commands. The menu offers one on its folders and node kinds, on a server it serves that is not lost;
 * the palette, on a selection of the same kind. Like a long-running object action, none holds the document task. An action
 * with a node place has a second, menu-only command for it, with the same title, precondition and handler.
 */
export function serverActionCommandEntries(): { readonly [K in ServerActionCommandId]: ActionCommandEntry } {
  return Object.fromEntries(serverActions.flatMap(action => {
    const spec: ServerActionSpec = serverActionSpecs[action], { nodePlace } = spec
    const engines = (key: string) => anyOf(spec.engines.map(engine => `${key} == '${engine}'`))
    const folderPlaces = spec.folders.map(folder => `explorerNode == 'folder' && explorerFolder == '${folder}'`), kindPlaces = spec.kinds.map(kind => `explorerNode == '${kind}'`)
    const selectionPlaces = anyOf([...spec.folders.map(folder => `explorerSelectionFolder == '${folder}'`), ...spec.kinds.map(kind => `explorerSelectionKind == '${kind}'`)])
    const entry = (group: string, order: number, places: readonly string[]): ActionCommandEntry => ({
      title: spec.title, category: 'Object Explorer', ...serverCommandData[action], ...spec.providers ? { providers: spec.providers } : {},
      precondition: `backendReady && ${selectionPlaces} && ${engines('explorerSelectionServerEngine')}`,
      menus: [{ menu: 'explorer.context', group, order, mnemonic: spec.mnemonic, when: `${anyOf(places)} && !explorerServerLost && ${engines('explorerServerEngine')}` }]
    })
    if (!nodePlace) return [[spec.command, entry(spec.group, spec.order, [...folderPlaces, ...kindPlaces])]]
    return [[spec.command, entry(spec.group, spec.order, folderPlaces)], [nodePlace.command, { ...entry(nodePlace.group, nodePlace.order, kindPlaces), palette: false }]]
  })) as { readonly [K in ServerActionCommandId]: ActionCommandEntry }
}

/** The New Database document's header verbs: catalogue commands, so the palette offers them too. */
export type NewDatabaseCommandId = 'newDatabase.ok' | 'newDatabase.cancel' | 'newDatabase.stop'
export interface NewDatabaseCommandEntry {
  readonly title: string
  readonly category: 'New Database'
  readonly icon: 'check' | 'close' | 'debug-stop'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
}
/**
 * OK creates the database and closes the document; Cancel closes it; Stop cancels a running OK in SQL Server. The header
 * shows SSMS's OK and Cancel, while the palette's titles say what they do: a bare "Cancel", the shorter label, would rank
 * above Cancel Executing Query wherever both are unavailable.
 */
export function newDatabaseCommandEntries(): { readonly [K in NewDatabaseCommandId]: NewDatabaseCommandEntry } {
  return {
    'newDatabase.ok': {
      title: 'Create Database', category: 'New Database', icon: 'check', keywords: ['ok', 'create', 'new', 'database'],
      precondition: 'activeDocumentIsNewDatabase && newDatabaseCreatable', unavailableHint: 'Fill in the New Database document on a connected server first.'
    },
    'newDatabase.cancel': {
      title: 'Cancel New Database', category: 'New Database', icon: 'close', keywords: ['close', 'discard'],
      precondition: 'activeDocumentIsNewDatabase && !newDatabaseCreating', unavailableHint: 'Stop the database being created first.'
    },
    'newDatabase.stop': {
      title: 'Stop', category: 'New Database', icon: 'debug-stop', keywords: ['cancel', 'create'],
      precondition: 'activeDocumentIsNewDatabase && newDatabaseCreating', unavailableHint: 'The database is not being created.'
    }
  }
}

/** The Database Properties document's header verbs: catalogue commands, so the palette offers them too. */
export type PropertiesCommandId = 'databaseProperties.apply' | 'databaseProperties.discard' | 'databaseProperties.refresh' | 'databaseProperties.stop'
export interface PropertiesCommandEntry {
  readonly title: string
  readonly category: 'Database Properties'
  readonly icon: 'check' | 'discard' | 'refresh' | 'debug-stop'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
}
/**
 * Apply is SSMS's OK without closing: the document stays open and reads the database again. File › Save (Ctrl+S) and
 * the close prompt's Save apply too, as a document's save does. Stop has no documentBusy, so it works while the close
 * prompt's Save holds the document task.
 */
export function propertiesCommandEntries(): { readonly [K in PropertiesCommandId]: PropertiesCommandEntry } {
  return {
    'databaseProperties.apply': {
      title: 'Apply Changes', category: 'Database Properties', icon: 'check', keywords: ['ok', 'save', 'alter', 'database', 'options'],
      precondition: 'activeDocumentIsProperties && propertiesApplicable', unavailableHint: 'Change a database property first.'
    },
    'databaseProperties.discard': {
      title: 'Discard Changes', category: 'Database Properties', icon: 'discard', keywords: ['revert', 'undo', 'cancel'],
      precondition: 'activeDocumentIsProperties && propertiesChanged && !propertiesApplying', unavailableHint: 'There are no changes to discard.'
    },
    'databaseProperties.refresh': {
      title: 'Refresh', category: 'Database Properties', icon: 'refresh', keywords: ['reload', 'read'],
      precondition: 'activeDocumentIsProperties && propertiesRefreshable', unavailableHint: 'Apply or discard the changes first, on a connected server.'
    },
    'databaseProperties.stop': {
      title: 'Stop', category: 'Database Properties', icon: 'debug-stop', keywords: ['cancel', 'apply'],
      precondition: 'activeDocumentIsProperties && propertiesApplying', unavailableHint: 'The changes are not being applied.'
    }
  }
}

/** The Table Properties document's header verbs: catalogue commands, so the palette offers them too. */
export type TablePropertiesCommandId = 'tableProperties.apply' | 'tableProperties.discard' | 'tableProperties.refresh' | 'tableProperties.stop'
export interface TablePropertiesCommandEntry {
  readonly title: string
  readonly category: 'Table Properties'
  readonly icon: 'check' | 'discard' | 'refresh' | 'debug-stop'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
}
/** Table Properties' verbs, as Database Properties' (Apply keeps the document open and reads the table again); they share its state keys. */
export function tablePropertiesCommandEntries(): { readonly [K in TablePropertiesCommandId]: TablePropertiesCommandEntry } {
  return {
    'tableProperties.apply': {
      title: 'Apply Changes', category: 'Table Properties', icon: 'check', keywords: ['ok', 'save', 'alter', 'table', 'tracking', 'extended'],
      precondition: 'activeDocumentIsTableProperties && propertiesApplicable', unavailableHint: 'Change a table property first.'
    },
    'tableProperties.discard': {
      title: 'Discard Changes', category: 'Table Properties', icon: 'discard', keywords: ['revert', 'undo', 'cancel'],
      precondition: 'activeDocumentIsTableProperties && propertiesChanged && !propertiesApplying', unavailableHint: 'There are no changes to discard.'
    },
    'tableProperties.refresh': {
      title: 'Refresh', category: 'Table Properties', icon: 'refresh', keywords: ['reload', 'read'],
      precondition: 'activeDocumentIsTableProperties && propertiesRefreshable', unavailableHint: 'Apply or discard the changes first, on a connected server.'
    },
    'tableProperties.stop': {
      title: 'Stop', category: 'Table Properties', icon: 'debug-stop', keywords: ['cancel', 'apply'],
      precondition: 'activeDocumentIsTableProperties && propertiesApplying', unavailableHint: 'The changes are not being applied.'
    }
  }
}

/** The Restore Database document's header verbs (D1f): catalogue commands, so the palette offers them too. */
export type RestoreCommandId = 'restoreDatabase.run' | 'restoreDatabase.stop' | 'restoreDatabase.refresh'
export interface RestoreCommandEntry {
  readonly title: string
  readonly category: 'Restore Database'
  readonly icon: 'history' | 'debug-stop' | 'refresh'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
}
/**
 * Restore is SSMS's OK: it asks first where the facts call for it (owner decision 4), then runs, and the document stays open with
 * the steps. Stop has no documentBusy: a restore never holds the document task (it is a long run, src/shared/long-runs.ts).
 */
export function restoreCommandEntries(): { readonly [K in RestoreCommandId]: RestoreCommandEntry } {
  return {
    'restoreDatabase.run': {
      title: 'Restore', category: 'Restore Database', icon: 'history', keywords: ['ok', 'run', 'restore', 'recover', 'backup'],
      precondition: 'activeDocumentIsRestore && restoreRunnable', unavailableHint: 'Choose what to restore, and where, on a connected server.'
    },
    'restoreDatabase.stop': {
      title: 'Stop', category: 'Restore Database', icon: 'debug-stop', keywords: ['cancel', 'restore'],
      precondition: 'activeDocumentIsRestore && restoreRunning', unavailableHint: 'No restore is running.'
    },
    'restoreDatabase.refresh': {
      title: 'Refresh', category: 'Restore Database', icon: 'refresh', keywords: ['reload', 'read', 'backups'],
      precondition: 'activeDocumentIsRestore && restoreRefreshable', unavailableHint: 'Wait for the restore to finish, on a connected server.'
    }
  }
}

// One page id per line, so later dialogs append cleanly.
export const pageIds = [
  'general',
  'files',
  'filegroups',
  'options',
  'serverRoles',
  'userMapping',
  'securables',
  'status',
  'permissions',
  'changeTracking',
  'storage',
  'securityPredicates',
  'extendedProperties',
  'history',
  'steps',
  'schedules',
  'notifications',
  'targets',
  'alerts',
  'subsystems',
  'principals',
  'references',
  'usedBy'
] as const
export type PageId = typeof pageIds[number]
export interface DialogPageSpec {
  readonly id: PageId
  readonly title: string
  /** The icon beside the title in the page list. */
  readonly icon: IconId
  /**
   * The page stays mounted, hidden, while another is shown, so what it holds outside the draft (a password field, a grid
   * cell being edited, its scroll position) survives a page switch. Other pages mount when shown.
   */
  readonly keepMounted?: true
}
/**
 * Where a dialog opens: 'modal' over the workbench (Delete Object, a confirmation), or 'document', a non-modal tab whose
 * pages are sections in one scrolling column (Database Properties), as U1 D2 asks instead of SSMS's "Select a page".
 */
export type DialogSurface = 'modal' | 'document'
export interface DialogSpec {
  readonly title: string
  readonly surface: DialogSurface
  /** 'withName': SSMS's "Database Properties - AppData". */
  readonly titleFormat: 'plain' | 'withName'
  readonly size: 'confirmation' | 'compact' | 'large'
  /** The action OK runs and Script scripts; its catalogue row (or, for a server action, its folders, and for a create action
   *  its own commands) decides where the dialog opens. */
  readonly action: CatalogAction
  readonly pages: readonly DialogPageSpec[]
  /** A modal dialog lists its run's steps under its page from the start of the run, when there are several. */
  readonly steps?: true
  /** What OK runs destroys the object: the button is drawn as danger. Its label and Enter stay SSMS's. */
  readonly destructive?: true
}
const page = (id: PageId, title: string, options: { readonly icon?: IconId; readonly keepMounted?: true } = {}): DialogPageSpec =>
  ({ id, title, icon: options.icon ?? 'settings-gear', ...options.keepMounted ? { keepMounted: true } : {} })
/** SSMS's dialogs. A modal one has a "Select a page" list, Connection and Progress boxes, a Script button, and OK and
 *  Cancel; a document has its pages as sections, a Script drawer, and Apply (DatabasePropertiesService). SSMS's
 *  later Database Properties pages (Change Tracking, Permissions, Extended Properties, Mirroring, Transaction Log
 *  Shipping, Query Store) are listed once they exist. */
const dialogSpecData = {
  // Its steps: a login's Delete drops each mapped user, then the login (D4c); a database's closes connections, drops it and its history.
  deleteObject: { title: 'Delete Object', surface: 'modal', titleFormat: 'plain', size: 'compact', action: 'delete', pages: [page('general', 'General')], steps: true, destructive: true },
  databaseProperties: {
    title: 'Database Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'properties',
    pages: [page('general', 'General'), page('files', 'Files'), page('filegroups', 'Filegroups'), page('options', 'Options')]
  },
  // SSMS's New Database pages: General (the name, the owner and the files), Options and Filegroups.
  newDatabase: {
    title: 'New Database', surface: 'document', titleFormat: 'plain', size: 'large', action: 'createDatabase',
    pages: [page('general', 'General'), page('options', 'Options'), page('filegroups', 'Filegroups')]
  },
  // SSMS's Attach Databases: one General page with the databases to attach and the selected one's files. Each row's Status
  // says how its run went, so the dialog lists no separate steps.
  attachDatabase: { title: 'Attach Databases', surface: 'modal', titleFormat: 'plain', size: 'large', action: 'attach', pages: [page('general', 'General')] },
  // SSMS's "Login - New" is modal, and the password must never live in a document's view state. General keeps its password
  // fields mounted across page switches, and User Mapping and Securables their grids (a cell being edited, the scroll position).
  newLogin: {
    title: 'Login - New', surface: 'modal', titleFormat: 'plain', size: 'large', action: 'createLogin', steps: true,
    pages: [page('general', 'General', { keepMounted: true }), page('serverRoles', 'Server Roles'), page('userMapping', 'User Mapping', { keepMounted: true }), page('securables', 'Securables', { keepMounted: true }), page('status', 'Status')]
  },
  // SSMS's Take Database Offline dialog (recalled, SSMS 18+): a grid of Database Name, Drop All Active Connections, Status
  // and Message. Bring Online runs as it opens and shows the same grid with its outcome.
  takeOffline: { title: 'Take Database Offline', surface: 'modal', titleFormat: 'withName', size: 'compact', action: 'takeOffline', pages: [page('general', 'General')], steps: true },
  bringOnline: { title: 'Bring Database Online', surface: 'modal', titleFormat: 'withName', size: 'compact', action: 'bringOnline', pages: [page('general', 'General')], steps: true },
  // Learn's Detach Database dialog: "Databases to detach" (Database Name, Drop Connections, Update Statistics, Status, Message).
  // Keep Full-Text Catalogs applies only to databases upgraded from SQL Server 2005, which Varia does not reach, so it is left out.
  detachDatabase: { title: 'Detach Database', surface: 'modal', titleFormat: 'withName', size: 'compact', action: 'detach', pages: [page('general', 'General')], steps: true },
  // Varia's own dialog (D4d); its run lists the transaction's steps.
  unlockLogin: { title: 'Unlock Login', surface: 'modal', titleFormat: 'withName', size: 'compact', action: 'unlock', pages: [page('general', 'General')], steps: true },
  // SSMS's "Login Properties - name" (D2c): New Login's pages on an existing login, modal for the same reasons. Its steps run one
  // by one, as SSMS's do, and list what completed when one fails.
  loginProperties: {
    title: 'Login Properties', surface: 'modal', titleFormat: 'withName', size: 'large', action: 'loginProperties', steps: true,
    pages: [page('general', 'General', { keepMounted: true }), page('serverRoles', 'Server Roles'), page('userMapping', 'User Mapping', { keepMounted: true }), page('securables', 'Securables', { keepMounted: true }), page('status', 'Status')]
  },
  // SSMS's "Table Properties - name": its pages, as a document like Database Properties. Security Predicates shows only where the
  // table has row-level security; Apply changes Lock escalation, Change Tracking and extended properties, in one transaction.
  tableProperties: {
    title: 'Table Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'tableProperties',
    pages: [page('general', 'General'), page('permissions', 'Permissions'), page('changeTracking', 'Change Tracking'), page('storage', 'Storage'), page('securityPredicates', 'Security Predicates'),
      page('extendedProperties', 'Extended Properties')]
  },
  // SSMS's "Start Job on '<server>'" step list (AG-2): only for a job with more than one step; one with a single step starts at once.
  startJobAtStep: { title: 'Start Job at Step', surface: 'modal', titleFormat: 'withName', size: 'compact', action: 'startJob', pages: [page('general', 'General')] },
  // The Agent service's confirmation, then its steps in place (AG-2).
  startAgent: { title: 'Start SQL Server Agent', surface: 'modal', titleFormat: 'plain', size: 'confirmation', action: 'startAgent', pages: [page('general', 'General')], steps: true },
  stopAgent: { title: 'Stop SQL Server Agent', surface: 'modal', titleFormat: 'plain', size: 'confirmation', action: 'stopAgent', pages: [page('general', 'General')], steps: true },
  restartAgent: { title: 'Restart SQL Server Agent', surface: 'modal', titleFormat: 'plain', size: 'confirmation', action: 'restartAgent', pages: [page('general', 'General')], steps: true },
  // SSMS's "SQL Server Agent Properties - server": it stays a dialog (docs/sql-server-agent.md › UI principles); General and History only, the
  // other pages are later. OK saves the changed settings; History's Delete old history now runs apart from OK, after its own confirmation.
  agentProperties: { title: 'SQL Server Agent Properties', surface: 'modal', titleFormat: 'plain', size: 'large', action: 'agentProperties', pages: [page('general', 'General'), page('history', 'History', { icon: 'history' })] },
  // The job document (docs/sql-server-agent.md › Job document): Job Properties as a document tab, and New Job on the Agent node.
  // Alerts is hidden where the login or the platform has none. Save runs its changes in one transaction under the STALE guard.
  agentJob: {
    title: 'Job Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'agentJob',
    pages: [page('general', 'General'), page('steps', 'Steps'), page('schedules', 'Schedules'), page('notifications', 'Notifications'), page('targets', 'Targets'), page('alerts', 'Alerts'),
      page('history', 'History', { icon: 'history' })]
  },
  // The alert document (docs/sql-server-agent.md › Alerts): When, Then and Options on one screen. Save runs
  // its new operators, the alert and its notification changes in one transaction.
  agentAlert: { title: 'Alert Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'agentAlert', pages: [page('general', 'General')] },
  // The operator document (docs/sql-server-agent.md › Operators): its addresses, pager duty and the alerts that notify it.
  agentOperator: { title: 'Operator Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'agentOperator', pages: [page('general', 'General')] },
  // The Schedules document (docs/sql-server-agent.md › Schedules document), which replaces SSMS's Manage Schedules: the grid of the
  // schedules the login may see, the selected one's editor and its jobs beside it. Each save is one `agentSchedule` action.
  agentSchedules: { title: 'Schedules', surface: 'document', titleFormat: 'plain', size: 'large', action: 'agentSchedule', pages: [page('schedules', 'Schedules')] },
  // The proxy document (docs/sql-server-agent.md › Proxies and credentials): SSMS's Proxy Account Properties on one screen, its credential created in
  // place. Save runs CREATE CREDENTIAL (when new), the proxy's msdb calls and its subsystem grants in one transaction, then its principal grants.
  agentProxy: {
    title: 'Proxy Account Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'agentProxy',
    pages: [page('general', 'General'), page('subsystems', 'Subsystems'), page('principals', 'Principals'), page('references', 'References')]
  },
  // The credential document (AG-8b, rx-credential): New Credential and Credential Properties, with what uses it. Save sends the identity and
  // the secret together (ALTER CREDENTIAL resets the secret without one); the secret is never read back.
  credential: {
    title: 'Credential Properties', surface: 'document', titleFormat: 'withName', size: 'large', action: 'credential',
    pages: [page('general', 'General'), page('usedBy', 'Used by')]
  }
} as const satisfies { readonly [D in DialogId]: DialogSpec }
export const dialogSpecs: { readonly [D in DialogId]: DialogSpec } = dialogSpecData
/**
 * Describes that open no dialog: the facts an inline action reads before it runs, by id, with the action they serve and the
 * kinds they describe (the backend's Target, and zod's, follow the action's target rules). D3c's rename of a database reads
 * its sessions, access and identity, and whether logins default to it; D4b's loginFacts reads a login's facts before Disable.
 */
export const factDescribeSpecs = {
  renameDatabase: { action: 'rename', kinds: ['database'] },
  loginFacts: { action: 'disable', kinds: ['login'] },
  // AG-7: the Operators and notifications grid reads every operator, alert and notification on the SQL Server Agent node.
  agentOperators: { action: 'properties', kinds: ['agent'] },
  // Filter by category and Change Category… read the job categories, with each one's job count, on the SQL Server Agent node.
  agentJobCategories: { action: 'properties', kinds: ['agent'] }
} as const satisfies { readonly [id: string]: { readonly action: ObjectAction; readonly kinds: readonly NodeKind[] } }
export type FactDescribeId = keyof typeof factDescribeSpecs
export const factDescribeIds = Object.keys(factDescribeSpecs) as FactDescribeId[]
/** The dialogs that open over the workbench (ObjectDialogService), derived from their surface; the others are documents. */
export type ModalDialogId = { readonly [D in DialogId]: typeof dialogSpecData[D]['surface'] extends 'modal' ? D : never }[DialogId]
export type DocumentDialogId = Exclude<DialogId, ModalDialogId>
export const isModalDialog = (dialog: DialogId): dialog is ModalDialogId => dialogSpecs[dialog].surface === 'modal'
/** A dialog's title bar: its title, and for 'withName' dialogs the object as Object Explorer shows it. */
export const dialogTitle = (dialog: DialogId, label: string): string => dialogSpecs[dialog].titleFormat === 'withName' ? pageTitle(dialogSpecs[dialog].title, label) : dialogSpecs[dialog].title
/** The Script button's destinations, as SSMS words them; delivery is Script As's (deliverScript). */
export const scriptActionTitles: { readonly [D in ScriptDestination]: string } = {
  newQuery: 'Script Action to New Query Window', file: 'Script Action to File', clipboard: 'Script Action to Clipboard'
}

/**
 * The server file picker (SSMS's Locate Backup File, Locate Database Files and Locate Folder): `actions.describe` with this
 * id, the server as the target and a `files` member lists the server's drives and default folders, or one folder. Paths
 * are the server's, never the client's, and the listing's type filter runs in the backend over constant SQL.
 */
export const serverFilesDescribeId = 'serverFiles'
export const serverFilePurposes = ['backup', 'database', 'log', 'folder'] as const
export type ServerFilePurpose = typeof serverFilePurposes[number]
export interface ServerFilePurposeSpec {
  /** The picker's title, before " - <server>" (SSMS's, recalled). */
  readonly title: string
  /** Files of type's first entry, with the extensions in brackets; a folder picker lists folders only. */
  readonly types?: string
  /** Lower-case extensions, dot included, that the type filter keeps (at most two: the listing's SQL binds @e1 and @e2). */
  readonly extensions: readonly string[]
}
export const serverFilePurposeSpecs: { readonly [P in ServerFilePurpose]: ServerFilePurposeSpec } = {
  backup: { title: 'Locate Backup File', types: 'Backup Files', extensions: ['.bak', '.trn'] },
  database: { title: 'Locate Database Files', types: 'Database Data Files', extensions: ['.mdf'] },
  log: { title: 'Locate Database Files', types: 'Database Log Files', extensions: ['.ldf'] },
  folder: { title: 'Locate Folder', extensions: [] }
}
/** Files of type's second entry, which lists every file. */
export const allFilesType = 'All Files(*.*)'
/** Files of type's entry for a purpose, as SSMS words it: "Backup Files(*.bak;*.trn)". */
export const serverFileTypesLabel = (purpose: ServerFilePurpose): string | undefined => {
  const spec = serverFilePurposeSpecs[purpose]
  return spec.types && `${spec.types}(${spec.extensions.map(extension => '*' + extension).join(';')})`
}

/** Why an action failed, as a value; `retryable` says whether trying again can help. */
export const actionErrorRetryable = {
  NOT_FOUND: false, NOT_SUPPORTED: false,
  // The connection's engine has no object actions (src/shared/providers.ts): an error response, before the action runs.
  UNSUPPORTED_PROVIDER: false, PERMISSION_DENIED: true, IN_USE: true, BLOCKED: true, DEPENDENTS: false, NAME_IN_USE: false,
  // The server file picker's folder does not exist, or the server's account cannot see it.
  PATH_NOT_FOUND: false,
  // SQL Server could not open a database or backup file (5120, 5123, or 3201 with operating system error 5): missing, used by
  // another database, or denied to its service account; fixing the file and trying again can help.
  FILE_ACCESS: true,
  // Restore Database: backup media that are not what a restore needs (a family missing or misformed, a damaged set: 3241,
  // 3242, 3183, 3189).
  MEDIA: false,
  // A restore over a database it was not backed up from without WITH REPLACE (3154); over the database itself without its tail-log
  // backup (3159); and backup sets that do not chain (RestoreChain, and SQL Server's 4305, 4326 and 3117).
  BACKUP_MISMATCH: false, TAIL_LOG_NEEDED: false, RESTORE_SEQUENCE: false,
  DATABASE_UNAVAILABLE: true, TIMEOUT: true, CONNECTION_LOST: true, SQL_ERROR: true,
  // An unexpected backend exception while running a step (never carries raw exception text).
  BACKEND_ERROR: true,
  // Stop cancelled the statement in SQL Server; the steps say what completed before it.
  CANCELLED: true,
  // Off Windows, the action's connection could not sign in with Kerberos (run kinit, then retry).
  AUTH_KERBEROS: true, AUTH_UNSUPPORTED: true,
  // The action's connection could not get a Microsoft Entra token: a sign-in that expired (connect again) or a failure
  // that may pass.
  AUTH_ENTRA: true,
  // The account differs from this target's verified identity; an explicit reconnect must resolve it.
  AUTH_IDENTITY: false,
  // The server's password policy refused the password (15114-15118, or 33062-33064 on Linux): another password can pass.
  PASSWORD_POLICY: true,
  // SQL Server Agent is not running (its 22022 after a re-read, or 15281: Agent XPs off): start it, then try again.
  AGENT_STOPPED: false,
  // SQL Server Agent refused a job's start or stop for the job's state (22022 after a re-read): already running, or not running.
  JOB_STATE: false,
  // The server machine or its Service Control Manager could not be reached for a start or stop of SQL Server Agent (RPC errors).
  SERVICE_UNREACHABLE: false,
  // A job save's guard found the job changed since its document read it (50011): the same save always fails again; Reload is the remedy.
  STALE: false
} as const satisfies Record<string, boolean>
export type ActionErrorCode = keyof typeof actionErrorRetryable
export const actionErrorCodes = Object.keys(actionErrorRetryable) as ActionErrorCode[]

/** Bounds of the action path. DDL itself has no lock timeout (SSMS waits too), but Stop always ends it. */
export const actionLimits = {
  describeMs: 40_000, scriptMs: 25_000, readLockTimeoutMs: 10_000, gateWaitMs: 30_000,
  readPerConnection: 2, readTotal: 4, executePerConnection: 1, executeTotal: 2,
  registered: 128, cancelIds: 16, tombstones: 64, tombstoneMs: 60_000,
  dependents: 100, messageChars: 2_048, infoMessages: 32, infoMessageChars: 512, newName: 128,
  /** Equal to main's maxScriptCharacters, so a script sent to a new query window can always run there. */
  scriptChars: 1_000_000,
  /** Database Properties: rows the describe lists (more set a truncation flag), choices it offers, and statements one request may plan. */
  files: 1_024, filegroups: 256, logins: 1_024, collations: 8_192, statements: 512,
  /** How long a stopped action's reply waits for SQL Server to end the statement, then answers CANCELLED (outcome unknown). */
  stopGraceMs: 10_000,
  /** When a running rename appears in the status bar, with Stop. */
  statusDelayMs: 300,
  /** The server file picker: UTF-16 units in a server path (sys.master_files.physical_name is nvarchar(260)), entries one folder
   *  lists (one more is read to set `truncated`), the backend's budget for one listing in ms (main's deadline is 15 s), and
   *  listings at once per server under a gate of their own: SQL Server ends a listing of an unreachable share only once the
   *  file system answers, so it must not hold a gate that Database Properties or Delete Object waits for. */
  serverPath: 260, browseEntries: 2_000, browseMs: 10_000, browsePerConnection: 1,
  /** Attach Databases: the databases one OK attaches, and the files one database lists (each a server path). */
  attachDatabases: 16, attachFiles: 1_000,
  /** The default budget of an action's compensation and cleanup steps (ObjectActionSpec.cleanupMs). */
  cleanupMs: 10_000,
  /** A long step's progress (SQL Server's 3211 STATS messages): EVENTs at most this often, pushed to the page at most this many a second. */
  progressEventMs: 250, progressPerSecond: 4,
  /** The long-job gate, per Varia connection and in all (critic A26): long actions take it instead of the execute gate. */
  longPerConnection: 1, longTotal: 2,
  /** What a closing generation's grace adds to a long action's own Stop wait (stopGraceMs plus its cleanup budget). */
  drainMarginMs: 5_000,
  /** New Database: files and filegroups one design holds, sizes in MB (a data file up to 16 TB, a log file and a growth up to
   *  2 TB, as SQL Server bounds them), and a growth in percent. */
  newDatabaseFiles: 256, newDatabaseFilegroups: 256, dataFileMb: 16_777_215, logFileMb: 2_097_152, growthMb: 2_097_152, growthPercent: 100,
  /** Take Offline's sessions list: the sessions it shows, and the characters of each login, program and host name. */
  sessions: 8, sessionText: 128,
  /** Detach's files that stay on the server (the describe's list and the reply's filesKept; more set a truncation flag), and the
   *  characters of a path (sys.master_files.physical_name is nvarchar(260)). */
  detachFiles: 256, filePath: 260,
  /** Delete Object: the sessions in a database it lists (more set a truncation flag), and the characters of each one's program and host. */
  blockers: 8, blockerChars: 128,
  /** A database rename's describe: the backend's connections to the same server it names, which the page's windows follow. */
  serverConnections: 64
} as const

/** The create actions. New Login runs on SQL Server and Managed Instance (D2e), whose kinds and options differ
 *  (logins.ts newLoginAuthEngines and newLoginPolicyEngines). */
export const createActionSpecs: { readonly [A in CreateAction]: CreateActionSpec } = {
  createLogin: { title: 'New Login', dialog: 'newLogin', engines: onServers }
}
export const isCreateAction = (action: string): action is CreateAction => (createActions as readonly string[]).includes(action)
/** The kind dialog actions. Login Properties runs where Properties does (Managed Instance's ALTER LOGIN grammar is SQL Server's, Learn). */
export const kindDialogActionSpecs: { readonly [A in KindDialogAction]: KindDialogActionSpec } = {
  loginProperties: { title: 'Login Properties', dialog: 'loginProperties', kind: 'login', verb: 'properties', engines: onServers },
  // Table Properties runs where Properties does; its statements are SQL Server's on Managed Instance too.
  tableProperties: { title: 'Table Properties', dialog: 'tableProperties', kind: 'table', verb: 'properties', engines: onServers },
  // SQL Server Agent Properties opens on Managed Instance too, read-only there (agentPlatformGates.agentPropertiesWrite).
  agentProperties: { title: 'SQL Server Agent Properties', dialog: 'agentProperties', kind: 'agent', verb: 'properties', engines: onServers },
  // The job document's Save (AG-6a): an existing job's changes, or New Job (target the Agent node). Agent runs on SQL Server and Managed Instance.
  agentJob: { title: 'Job Properties', dialog: 'agentJob', kind: 'agentJob', verb: 'properties', engines: onServers },
  // The alert and operator documents' Save (AG-7): an existing one's changes, or New Alert and New Operator (target the Agent node). Alerts are
  // SQL Server on Windows only (the backend refuses Linux as NOT_SUPPORTED); operators run where Agent does.
  agentAlert: { title: 'Alert Properties', dialog: 'agentAlert', kind: 'agentAlert', verb: 'properties', engines: ['box'] },
  agentOperator: { title: 'Operator Properties', dialog: 'agentOperator', kind: 'agentOperator', verb: 'properties', engines: onServers },
  // A schedule's save from the Schedules document or New › Schedule… (AG-6c): on the SQL Server Agent node, as New Job's.
  agentSchedule: { title: 'Schedules', dialog: 'agentSchedules', kind: 'agent', verb: 'properties', engines: onServers },
  // The proxy document's Save (AG-8b): an existing proxy's changes, or New Proxy (target the Agent node). Managed Instance has no proxies.
  agentProxy: { title: 'Proxy Account Properties', dialog: 'agentProxy', kind: 'agentProxy', verb: 'properties', engines: ['box'] },
  // The credential document's Save (AG-8b): an existing credential's ALTER, or New Credential (target the server).
  credential: { title: 'Credential Properties', dialog: 'credential', kind: 'credential', verb: 'properties', engines: onServers }
}
export const isKindDialogAction = (action: string): action is KindDialogAction => (kindDialogActions as readonly string[]).includes(action)
/** The object action whose rows decide where an action runs: itself, or a kind dialog action's verb; none for a create action. */
export const actionVerb = (action: DialogAction): ObjectAction | undefined => isKindDialogAction(action) ? kindDialogActionSpecs[action].verb : isCreateAction(action) ? undefined : action
/** Whether an action runs on a server of this engine. */
export const actionServes = (action: CatalogAction, engine: ServerEngine): boolean => catalogActionEngines(action).includes(engine)

/** How long main lets a closing generation run while this action executes (methodPolicies' drainMs): for a long action, the
 *  backend's own wait for it (stopGraceMs, then its cleanup budget) plus a margin; 0 (main's usual grace) for the others. */
export function actionDrainMs(action: string, specs: { readonly [A in ObjectAction]: Pick<ObjectActionSpec, 'long' | 'cleanupMs'> } = objectActionSpecs): number {
  // actions.execute also carries the Table Designer's createTable, which is not a menu action and never long.
  const spec = Object.hasOwn(specs, action) ? specs[action as ObjectAction] : undefined
  return spec?.long ? actionLimits.stopGraceMs + (spec.cleanupMs ?? actionLimits.cleanupMs) + actionLimits.drainMarginMs : 0
}

/** What a renderer says when the backend stopped (or its connection broke) while DDL ran: the outcome is unknown. */
export const unknownOutcomeMessage = 'The SQL backend stopped while the action ran, so whether it completed is unknown. Refresh Object Explorer to check.'

// Compact sorted-key JSON, as in scriptingCatalogJson(), so each entry diffs as one line.
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, sortKeys(item)]))
  : value
const line = (value: unknown) => JSON.stringify(sortKeys(value))
const block = (items: readonly unknown[]) => '[\n' + items.map(item => '    ' + line(item)).join(',\n') + '\n  ]'
const byState = (row: ActionRow, state: 'enabled' | 'disabled') => objectActions.filter(action => row[action] === state)
/** What C# needs of an option: its key, the tokens it accepts, how it is written, and where SQL Server refuses it. */
const optionJson = (def: DatabaseOptionDef) => ({
  key: def.key, label: def.label, control: def.control, settable: def.settable, tokens: def.choices?.map(choice => choice.token), range: def.range, since: def.since, notOn: def.notOn,
  exclusive: def.exclusive, refusedReadOnly: def.refusedReadOnly, sql: def.sql, smoOrder: def.smoOrder
})

/**
 * The catalogue as the backend embeds it, keys sorted and everything resolved, so C# needs no rules of its own: `rows`
 * has one row per kind with actions and each of its subtypes ('' for none), then one per subtype and status the kind has an
 * overlay for (with `status`). Each action lists its `engines` and its cleanup budget. `databaseRules` and `databaseStates` let the preflight
 * re-derive a database action's state from sys.databases, as the menu does.
 */
export function actionsCatalogJson(): string {
  const rows = nodeKinds.flatMap(kind => actionKindSpecs[kind]
    ? [undefined, ...actionStatuses(kind)].flatMap(status => [undefined, ...kindSpecs[kind].subtypes ?? []].map(subtype => {
      const row = actionRow(kind, subtype, status)!
      return { kind, subtype: subtype ?? '', status, enabled: byState(row, 'enabled'), disabled: byState(row, 'disabled') }
    }))
    : [])
  const actionJson = (action: ObjectAction) => {
    const spec: ObjectActionSpec = objectActionSpecs[action]
    return { action, class: spec.class, title: spec.title, systemObjects: spec.systemObjects, engines: spec.engines, cleanupMs: spec.cleanupMs ?? actionLimits.cleanupMs, folder: spec.folder, long: spec.long }
  }
  // A server action belongs to no row: `scope` says so, and C# validates its target itself.
  const serverActionJson = (action: ServerAction) => {
    const spec: ServerActionSpec = serverActionSpecs[action]
    return { action, class: 'dialog', title: spec.title, engines: spec.engines, cleanupMs: spec.cleanupMs ?? actionLimits.cleanupMs, scope: 'server' }
  }
  const createJson = (action: CreateAction) => {
    const spec = createActionSpecs[action]
    return { action, class: 'create', title: spec.title, engines: spec.engines, cleanupMs: spec.cleanupMs ?? actionLimits.cleanupMs }
  }
  const kindJson = (action: KindDialogAction) => {
    const spec = kindDialogActionSpecs[action]
    return { action, class: 'dialog', title: spec.title, kind: spec.kind, verb: spec.verb, engines: spec.engines, cleanupMs: spec.cleanupMs ?? actionLimits.cleanupMs }
  }
  return [
    '{',
    `  "actions": ${block([...objectActions.map(actionJson), ...serverActions.map(serverActionJson), ...createActions.map(createJson), ...kindDialogActions.map(kindJson)])},`,
    `  "compatibilityLevels": ${line(compatibilityLevels)},`,
    `  "databaseOptions": ${block(databaseOptionDefs.map(optionJson))},`,
    `  "databaseRules": ${block(databaseActionRules)},`,
    `  "databaseStates": ${line(databaseStateIds)},`,
    `  "describes": ${block(factDescribeIds.map(describe => ({ describe, ...factDescribeSpecs[describe] })))},`,
    `  "dialogs": ${block(dialogIds.map(dialog => ({ dialog, action: dialogSpecs[dialog].action, pages: dialogSpecs[dialog].pages.map(page => page.id) })))},`,
    `  "errors": ${block(actionErrorCodes.map(code => ({ code, retryable: actionErrorRetryable[code] })))},`,
    `  "limits": ${line(actionLimits)},`,
    `  "logins": ${line(loginsCatalog())},`,
    `  "ownerNotOn": ${line(ownerNotOn)},`,
    `  "restore": ${line(restoreCatalog())},`,
    `  "rows": ${block(rows)},`,
    `  "scopedConfigurations": ${block(scopedConfigurationDefs.map(optionJson))},`,
    `  "serverFiles": ${block(serverFilePurposes.map(purpose => ({ purpose, extensions: serverFilePurposeSpecs[purpose].extensions })))},`,
    `  "tables": ${line(tablesCatalog())},`,
    '  "version": 4',
    '}',
    ''
  ].join('\n')
}
