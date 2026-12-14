// Strict zod schemas for object actions, and the shapes of their results. Main validates every request with them before
// the backend re-checks it against the catalogue and the subtype it derives itself in the action's own connection.
import { z } from 'zod'
import { deleteJobHistoryRequestSchema, type DeleteJobHistoryRequest } from '../agent/history.ts'
import { queryStorePlanActionRequestSchema, type QueryStorePlanActionRequest } from '../query-store/schema.ts'
import { recycleAgentErrorLogRequestSchema, recycleServerErrorLogRequestSchema, type RecycleAgentErrorLogRequest, type RecycleServerErrorLogRequest } from '../agent/error-log.ts'
import { changeJobOwnerRequestSchema, type ChangeJobOwnerRequest } from '../agent/bulk.ts'
import { changeJobCategoryRequestSchema, type AgentJobCategoriesModel, type ChangeJobCategoryRequest } from '../agent/categories.ts'
import { backendConnectionBindingChangeSchema } from '../connection-binding-receipts.ts'
import { boundedRecord } from '../zod-bounds.ts'
import { kindSpecs } from '../explorer/catalog.ts'
import type { ObjectRef } from '../explorer/refs.ts'
import { ident, objectRefSchema } from '../explorer/schema.ts'
import {
  actionDialog, actionErrorCodes, actionLimits, actionOffered, actionVerb, dialogIds, dialogSpecs, factDescribeIds, factDescribeSpecs, isCreateAction, isKindDialogAction, isServerAction, kindDialogActionSpecs,
  objectActionSpecs, serverFilePurposes, serverFilesDescribeId, type ActionErrorCode, type AgentServiceAction, type DialogAction, type DialogId, type ObjectAction
} from './catalog.ts'
import {
  credentialAuths, defaultsAuths, isSystemLoginName, loginDatabaseRolesDescribe, loginLimits, loginMappingChanges, loginMessages, loginPropertiesStatements, newLoginAuths, newLoginStatements, publicRole, tooManyStatementsMessage, unlockModes,
  windowsLoginName, windowsPrincipalDescribe, type LoginChanges, type LoginDatabaseRoles, type LoginFacts, type LoginLockFacts, type LoginMappings, type LoginPropertiesFacts, type LoginSecrets, type LoginStatusChoice, type NewLoginGeneral,
  type NewLoginModel, type UnlockMode, type UserMappingChoice, type WindowsPrincipal
} from './logins.ts'
import {
  loginEffectiveDescribe, permissionVerbs, reservedPermission, securableKey, securableSpecs, securableTypes, type EffectivePermissions, type PermissionChoice, type SecurableRef
} from './securables.ts'
import { wellFormed } from '../ssis/schema.ts'
import { collationPattern, optionDef, settableOptionKeys, settableScopedKeys, tokenProblem, type FileType, type Growth } from './database.ts'
import { containmentTypes, newDatabaseOptionKeys, newDatabaseProblems, newDatabaseScopedKeys, type NewDatabaseDesign, type NewDatabaseModel } from './new-database.ts'
import { serverPathProblem, type ServerFilesListing, type ServerFilesRequest } from './files.ts'
import { designerDescribeIds, designerLimits } from '../designer/catalog.ts'
import { createTableSchema, type CreateTableRequest, type TableDesignerModel } from '../designer/schema.ts'
import { restoreDescribeId, restoreLimits, type RestoreModel, type RestoreSource } from './restore.ts'
import { restoreFilesRequestSchema, restoreRequestSchema, restoreSourceSchema, type RestoreFilesRequest, type RestoreRequest } from './restore-schema.ts'
import { agentPropertiesProblems, agentPropertiesRequestSchema, type AgentPropertiesModel, type AgentPropertiesRequest } from './agent-properties.ts'
import { agentJobFields, agentJobSaveProblems, agentJobSaveSchema, type AgentJobDocumentModel, type AgentJobField, type AgentJobSave } from './agent-job.ts'
import { addRecommendedAlertsRequestSchema, agentAlertSaveProblems, agentAlertSaveSchema, type AddRecommendedAlertsRequest, type AgentAlertDocumentModel, type AgentAlertSave } from './agent-alert.ts'
import { agentOperatorSaveProblems, agentOperatorSaveSchema, notifyOperatorRequestSchema, type AgentOperatorDocumentModel, type AgentOperatorSave, type AgentOperatorsModel, type NotifyOperatorRequest } from './agent-operator.ts'
import { scheduleSaveProblems, scheduleSaveSchema, type AgentScheduleSave, type AgentSchedulesModel } from './agent-schedule.ts'
import {
  agentProxyFields, agentProxySaveProblems, agentProxySaveSchema, agentProxySaveSendsSecret, credentialFields, credentialSaveProblems, credentialSaveSchema, credentialSecretsSchema, proxyIdSchema,
  type AgentProxyDocumentModel, type AgentProxyField, type AgentProxySave, type CredentialDocumentModel, type CredentialField, type CredentialSave
} from './agent-proxy.ts'
import { extendedPropertyOps, lockEscalationTokens, tableLimits, tableStatements, type TableChanges, type TablePropertiesModel } from './tables.ts'

/** What actions.describe describes: an object dialog (PR17's catalogue), an inline action's facts (a database's rename, a login's
 *  Disable), a designer (src/shared/designer/catalog.ts), the
 *  server's folders for the server file picker, what Restore Database restores from (src/shared/actions/restore.ts), one
 *  database's roles and schemas for New Login's User Mapping page (logins.ts loginDatabaseRolesDescribe), a login's effective
 *  permissions on one securable for Login Properties' Securables page (securables.ts loginEffectiveDescribe), or a Windows
 *  account for New Login's Check Names (D2e, logins.ts windowsPrincipalDescribe). */
export const describeIds = [...dialogIds, ...factDescribeIds, ...designerDescribeIds, serverFilesDescribeId, restoreDescribeId, loginDatabaseRolesDescribe, loginEffectiveDescribe, windowsPrincipalDescribe] as const
export type DescribeId = typeof describeIds[number]

/** Attach Databases' Add: the primary data file (.mdf) the backend reads with DBCC CHECKPRIMARYFILE, its path bound as a parameter. */
export interface AttachDescribeRequest { readonly mdf: string }
/** `files` only with `serverFiles` and `restore` only with `restoreDatabase`, whose target is the server; `attach` only with
 *  `attachDatabase` (without it, the describe answers the server's facts the dialog opens with); `login` only with User Mapping's
 *  read of a database (loginDatabaseRoles), the login whose user it reads too (Login Properties, D2c); `securable` only with, and
 *  always with, the Effective tab's read (loginEffectivePermissions, D2d), the securable whose effective permissions it reads. */
export interface ActionDescribeRequest {
  readonly connectionId: string; readonly requestId: string; readonly dialog: DescribeId; readonly target: ObjectRef; readonly files?: ServerFilesRequest; readonly restore?: RestoreSource
  readonly attach?: AttachDescribeRequest; readonly login?: string; readonly securable?: SecurableRef
  /** agentSchedules (AG-6c): one schedule's jobs only (sp_help_jobs_in_schedule), by its id. */
  readonly schedule?: number
}
/**
 * Rename. A database's (D3c) may close the other connections first (`closeConnections`: SINGLE_USER WITH ROLLBACK IMMEDIATE,
 * MODIFY NAME, then its access back on the new name), and names the database its describe read (`identity`).
 */
export interface RenameRequest {
  readonly action: 'rename'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly newName: string; readonly closeConnections?: boolean
  readonly identity?: DatabaseIdentity; readonly agentIdentity?: AgentIdentity
  /** A proxy's (AG-8b): the proxy_id it is known by, when the caller read it (Rename from the tree names the proxy by name alone). */
  readonly proxyId?: number
}
/**
 * An Agent job's immutable sysjobs job_id from its row or describe. The write checks both ID and name.
 */
export interface AgentIdentity { readonly jobId: string }
/** Start Job at Step (AG-2): sp_start_job at `stepName`, or at the job's first step without it. */
export interface StartJobRequest { readonly action: 'startJob'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly agentIdentity?: AgentIdentity; readonly stepName?: string }
/** Stop Job (AG-2): sp_stop_job. */
export interface StopJobRequest { readonly action: 'stopJob'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly agentIdentity?: AgentIdentity }
/** The SQL Server Agent node's Start, Stop or Restart (AG-2): its service through the server machine's Service Control Manager. actions.execute only. */
export interface AgentServiceRequest { readonly action: AgentServiceAction; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef }
/**
 * `closeConnections` (SET SINGLE_USER WITH ROLLBACK IMMEDIATE first), `deleteHistory` and `identity` (the database Delete Object read)
 * apply to databases only; `dropMappedUsers` (DROP USER in each database first, D4c) and `loginIdentity` (the login Delete Object read)
 * to logins only.
 */
export interface DeleteRequest {
  readonly action: 'delete'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly closeConnections: boolean; readonly deleteHistory: boolean
  readonly dropMappedUsers?: boolean; readonly loginIdentity?: LoginIdentity; readonly identity?: DatabaseIdentity
  /** A job's (AG-2): the job Delete Object read, and whether sp_delete_job drops the schedules only it used. */
  readonly agentIdentity?: AgentIdentity; readonly deleteUnusedSchedule?: boolean
  /** An alert's or operator's (AG-7): the id Delete Object read (sysalerts.id, sysoperators.id), and for an operator the operator its notifications move to. */
  readonly agentObjectId?: number; readonly reassignTo?: string
  /** A proxy's (AG-8b): the proxy Delete Object read, so a proxy that took the name since is refused. */
  readonly proxyId?: number
}
/** Database Properties' changes, only what differs from the describe: options and scoped configurations by key, as tokens. */
export interface DatabaseChanges {
  readonly owner?: string
  readonly options?: Readonly<Record<string, string>>
  readonly scoped?: Readonly<Record<string, string>>
}
/**
 * The database Database Properties read: its database_id and its create_date as the describe writes it. A document stays
 * open while Object Explorer renames, drops or restores databases, so the preflight refuses a database that has taken the
 * name since rather than change it in place of the one that was read.
 */
export interface DatabaseIdentity { readonly id: number; readonly created: string }
/** Database Properties' OK and Script. `closeConnections` (WITH ROLLBACK IMMEDIATE) only with a change SSMS closes connections for. */
export interface PropertiesRequest {
  readonly action: 'properties'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly closeConnections: boolean; readonly changes: DatabaseChanges
  readonly identity?: DatabaseIdentity
}
/** Tasks › Take Offline's OK: SET OFFLINE, which waits for every other session to leave the database, or with
 *  `dropConnections` (Drop All Active Connections) SET OFFLINE WITH ROLLBACK IMMEDIATE. `identity` is the database the dialog read. */
export interface TakeOfflineRequest {
  readonly action: 'takeOffline'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly dropConnections: boolean; readonly identity?: DatabaseIdentity
}
/** Tasks › Bring Online: SET ONLINE. */
export interface BringOnlineRequest { readonly action: 'bringOnline'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly identity?: DatabaseIdentity }
/**
 * Tasks › Detach…'s OK: sp_detach_db, after SET SINGLE_USER WITH ROLLBACK IMMEDIATE with `dropConnections` (Drop Connections).
 * `updateStatistics` runs UPDATE STATISTICS first (@skipchecks 'false'); cleared, it is skipped ('true'). `detachOffline` (Detach
 * while offline) is the answer to the warning about an offline database on Windows, whose files may not attach again.
 */
export interface DetachRequest {
  readonly action: 'detach'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly dropConnections: boolean; readonly updateStatistics: boolean
  readonly detachOffline?: boolean; readonly identity?: DatabaseIdentity
}
/** New Database's OK and Script: the new database's name as the target, and the design (src/shared/actions/new-database.ts). */
export interface CreateDatabaseRequest {
  readonly action: 'createDatabase'; readonly connectionId: string; readonly requestId: string; readonly target: { readonly kind: 'database'; readonly name: string }; readonly design: NewDatabaseDesign
}
/**
 * One database Attach Databases attaches: Attach As, its owner (absent: the attaching login, SSMS's <default>), every file to
 * attach as the server finds it (the primary data file first), and whether SQL Server rebuilds the log, which `files` then
 * leaves out (FOR ATTACH_REBUILD_LOG).
 */
export interface AttachDatabaseSpec { readonly name: string; readonly owner?: string; readonly files: readonly string[]; readonly rebuildLog: boolean }
/** Attach Databases' OK and Script: the server as the target, and at most `actionLimits.attachDatabases` databases. */
export interface AttachRequest { readonly action: 'attach'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly databases: readonly AttachDatabaseSpec[] }
/**
 * New Login's OK and Script (D2a, D2b): the General page, the server roles to join (public never: every login is a member), the
 * databases User Mapping maps (each at most once), and the Status page. `secrets` carries the password of a SQL login on actions.execute only; the script schema refuses it.
 * The target is the server.
 */
export interface CreateLoginRequest {
  readonly action: 'createLogin'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef
  readonly login: NewLoginGeneral
  readonly serverRoles: readonly string[]
  readonly mappings: readonly UserMappingChoice[]
  /** The Securables page's grants and denials (D2d): GRANT, WITH GRANT OPTION or DENY only, as nothing exists yet to revoke. */
  readonly permissions?: readonly PermissionChoice[]
  readonly status: LoginStatusChoice
  readonly secrets?: LoginSecrets
}
/**
 * The login the loginFacts describe read: its SID (hexadecimal, at most loginLimits.sidHex characters) and create_date as the
 * describe writes it. The preflight refuses a principal that has taken the name since, whose facts the confirmation never showed.
 */
export interface LoginIdentity { readonly sid: string; readonly created: string }
/** A login's Disable or Enable (D4b): ALTER LOGIN … DISABLE or ENABLE in master, of the login its facts were read from. */
export interface LoginStateRequest {
  readonly action: 'disable' | 'enable'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly loginIdentity?: LoginIdentity
  /** A job's Disable or Enable (AG-2): sp_update_job @enabled of the job the tree listed. */
  readonly agentIdentity?: AgentIdentity
}
/**
 * Unlock Login (D4d): turns the password policy off and on again in one transaction, which unlocks the login and keeps its
 * password. No password crosses for it; the identity is the login Unlock…'s describe read.
 */
export interface UnlockRequest { readonly action: 'unlock'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly mode: UnlockMode; readonly loginIdentity?: LoginIdentity }
/**
 * Login Properties (D2c): only what differs from its describe (`loginChanges`; C#'s Changes and Identity are Database Properties'),
 * the login it read (`loginIdentity`, required on actions.execute), and on actions.execute only the new password and, with Specify
 * old password, the old one.
 */
export interface LoginPropertiesRequest {
  readonly action: 'loginProperties'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef
  readonly loginIdentity?: LoginIdentity; readonly loginChanges: LoginChanges; readonly secrets?: LoginSecrets
}
/**
 * Table Properties: only what differs from its describe (`tableChanges`), and the table it read (`identity`: its object_id and
 * create_date, as Database Properties names a database), which the preflight and the transaction's first step check again.
 */
export interface TablePropertiesRequest {
  readonly action: 'tableProperties'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly tableChanges: TableChanges
  readonly identity?: DatabaseIdentity
}
/** The job document's Save (AG-6a, agent-job.ts): an existing job's changes under its identity and the STALE guard, or New Job on the
 *  SQL Server Agent node (target `{ kind: 'agent' }`, no identity). */
export interface AgentJobRequest {
  readonly action: 'agentJob'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly agentIdentity?: AgentIdentity
  readonly agentJob: AgentJobSave
}
/** The alert and operator documents' Save (AG-7, agent-alert.ts, agent-operator.ts): an existing one's changes by its name and the id its describe
 *  read (`agentObjectId`, required on actions.execute), or New Alert and New Operator on the SQL Server Agent node (target `{ kind: 'agent' }`). */
export interface AgentAlertRequest {
  readonly action: 'agentAlert'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly agentObjectId?: number
  readonly agentAlert: AgentAlertSave
}
export interface AgentOperatorRequest {
  readonly action: 'agentOperator'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly agentObjectId?: number
  readonly agentOperator: AgentOperatorSave
}
/** The Schedules document's and New › Schedule…'s save (AG-6c, agent-schedule.ts): one schedule created, changed, enabled, disabled or
 *  deleted on the SQL Server Agent node (target `{ kind: 'agent' }`), under the schedule's version guard. */
export interface AgentScheduleRequest {
  readonly action: 'agentSchedule'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef
  readonly agentSchedule: AgentScheduleSave
}
/** The proxy document's Save (AG-8b, agent-proxy.ts): an existing proxy's changes under its id (`proxyId`), or New Proxy on the SQL Server
 *  Agent node (target `{ kind: 'agent' }`). A credential it creates first sends its secret in `secrets` (actions.execute only). */
export interface AgentProxyRequest {
  readonly action: 'agentProxy'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef; readonly proxyId?: number
  readonly agentProxy: AgentProxySave; readonly secrets?: { readonly secret: string }
}
/** The credential document's Save (AG-8b): CREATE CREDENTIAL on the server (target `{ kind: 'server' }`), or an existing credential's ALTER
 *  under the STALE guard. actions.execute always carries the secret; Script never does and writes <secret>. */
export interface CredentialRequest {
  readonly action: 'credential'; readonly connectionId: string; readonly requestId: string; readonly target: ObjectRef
  readonly credential: CredentialSave; readonly secrets?: { readonly secret: string }
}
/** One action: actions.script returns its script, actions.execute runs it. */
export type ActionRequest = RenameRequest | DeleteRequest | PropertiesRequest | CreateTableRequest | CreateDatabaseRequest | AttachRequest | CreateLoginRequest | TakeOfflineRequest | BringOnlineRequest | DetachRequest
  | LoginStateRequest | UnlockRequest | LoginPropertiesRequest | TablePropertiesRequest | StartJobRequest | StopJobRequest | AgentPropertiesRequest | AgentJobRequest | AgentScheduleRequest
  | AgentAlertRequest | AgentOperatorRequest
  | AgentProxyRequest | CredentialRequest
/** actions.script and actions.execute also take a restore and a file restore, whose requests have shapes of their own (restore-schema.ts). */
export type ActionScriptRequest = ActionRequest | RestoreRequest | RestoreFilesRequest | AddRecommendedAlertsRequest | QueryStorePlanActionRequest
export type ActionExecuteRequest = ActionRequest | RestoreRequest | RestoreFilesRequest | AgentServiceRequest | DeleteJobHistoryRequest | AddRecommendedAlertsRequest | NotifyOperatorRequest
  | ChangeJobOwnerRequest | ChangeJobCategoryRequest | RecycleAgentErrorLogRequest | RecycleServerErrorLogRequest | QueryStorePlanActionRequest
export type { RestoreFilesRequest, RestoreRequest } from './restore-schema.ts'
export type { AgentPropertiesRequest } from './agent-properties.ts'
export interface ActionCancelRequest { readonly requestIds: readonly string[] }

/** `column`: the table designer's column (index in the design) a refusal is about, such as a name used twice. `field`: the job, proxy or
 *  credential document's field a refused save is about (agent-job.ts, agent-proxy.ts), where the error lands. */
export type ActionErrorField = AgentJobField | AgentProxyField | CredentialField
export const actionErrorFields = [...new Set<ActionErrorField>([...agentJobFields, ...agentProxyFields, ...credentialFields])] as readonly ActionErrorField[]
export interface ActionError { readonly code: ActionErrorCode; readonly message: string; readonly retryable: boolean; readonly column?: number; readonly field?: ActionErrorField }
/** The job document's field a refusal lands on, if it names one of the job's. */
export const jobErrorField = (error: ActionError | undefined): AgentJobField | undefined => (agentJobFields as readonly string[]).includes(error?.field ?? '') ? error!.field as AgentJobField : undefined
/** Something that stops or affects the DROP; `blocking` ones make it fail until they are dealt with. */
export interface ActionWarning { readonly text: string; readonly blocking: boolean }
/** The Delete Object dialog's row: SSMS's Object Name, Object Type and Owner, and what it found in the way. */
export interface DeleteTarget {
  readonly name: string
  readonly type: string
  readonly owner?: string
  readonly warnings: readonly ActionWarning[]
  /** More dependents exist than the 100 per kind listed. */
  readonly dependentsTruncated: boolean
  readonly isSnapshot?: boolean
  /** Sessions in the database or with a transaction in it; absent without VIEW SERVER STATE. */
  readonly sessions?: number
  /** Those with an open transaction, which Close existing connections rolls back; absent without VIEW SERVER STATE. */
  readonly withTransaction?: number
  /** The sessions a DROP waits for, at most `actionLimits.blockers` (never Varia's own pooled sessions); absent without VIEW SERVER STATE. */
  readonly blockers?: readonly DatabaseBlocker[]
  /** More sessions exist than `blockers` lists. */
  readonly blockersTruncated?: boolean
  /** Why Close existing connections is unavailable (Managed Instance cannot set SINGLE_USER; an offline database has no connections). */
  readonly closeConnectionsNote?: string
  /** Varia's query tabs (their session ids) whose session holds an open transaction in the database or while in it, whatever database the tab is in (A7). */
  readonly transactionTabs?: readonly string[]
  /** The database it read (database_id and create_date): the Delete request names it, so a database that took the name since is refused. */
  readonly identity?: DatabaseIdentity
  /** A login (D4c): its facts with what it owns (the warnings say what blocks the DROP), and the database users mapped to it. */
  readonly login?: LoginFacts
  readonly mappings?: LoginMappings
  /** A SQL Server Agent job (AG-2): the job it read, which the Delete request names. */
  readonly agentIdentity?: AgentIdentity
  /** An alert or operator (AG-7): the id it read, which the Delete request names. */
  readonly agentObjectId?: number
  /** An operator (AG-7): the other operators its notifications can move to, and how many alerts and jobs notify it. */
  readonly reassignChoices?: readonly string[]; readonly notifiedBy?: { readonly alerts: number; readonly jobs: number }
  /** A SQL Server Agent proxy (AG-8b): the proxy it read, which the Delete request names. */
  readonly proxyId?: number
}
/** A session in a database that Delete Object lists; program and host are clipped to `actionLimits.blockerChars`. */
export interface DatabaseBlocker {
  readonly sessionId: number
  readonly program?: string
  readonly host?: string
  readonly openTransaction: boolean
}
/** Database Properties' General page. Sizes in MB; dates in ISO 8601. A backup date of 'None' means no history; absent is unknown. */
export interface DatabaseGeneral {
  readonly name: string
  /** sys.databases state_desc (ONLINE, RESTORING, …); databaseStatusText words it as SMO does. */
  readonly status: string
  readonly standby?: boolean
  readonly owner?: string
  readonly created: string
  readonly sizeMb: number
  readonly spaceAvailableMb?: number
  readonly users?: number
  readonly lastBackup?: string
  readonly lastLogBackup?: string
  readonly collation?: string
  readonly memoryAllocatedMb?: number
  readonly memoryUsedMb?: number
  /** sys.databases database_id: with `created`, which database was read (DatabaseIdentity). */
  readonly id?: number
}
export interface DatabaseFile {
  readonly name: string
  readonly type: FileType
  readonly filegroup?: string
  readonly sizeMb: number
  readonly growth: Growth
  readonly path: string
  readonly fileName: string
  readonly isPrimary: boolean
}
export interface DatabaseFilegroup {
  readonly name: string
  readonly type: 'rows' | 'filestream' | 'memoryOptimized'
  readonly files: number
  readonly readOnly: boolean
  readonly isDefault: boolean
  /** Band 13 and later. */
  readonly autogrowAllFiles?: boolean
}
export interface DatabaseServerFacts {
  /** The version band (13 = SQL Server 2016 … 17 = 2025). */
  readonly level: number
  readonly sysadmin: boolean
  /** SERVERPROPERTY('FilestreamEffectiveLevel'): 0 off … 3. */
  readonly filestreamLevel: number
  readonly pathSeparator: '\\' | '/'
  readonly edition: number
  /** sp_configure 'contained database authentication': Partial containment needs it. */
  readonly containedAuthentication: boolean
}
/** What Database Properties shows: the facts, every option as a token, and the choices its lists offer. */
export interface DatabasePropertiesModel {
  readonly general: DatabaseGeneral
  readonly options: Readonly<Record<string, string>>
  readonly scoped: Readonly<Record<string, string>>
  readonly compatibilityLevels: readonly number[]
  readonly collations: readonly string[]
  readonly logins: readonly string[]
  readonly files: readonly DatabaseFile[]
  readonly filesTruncated: boolean
  readonly filegroups: readonly DatabaseFilegroup[]
  readonly filegroupsTruncated: boolean
  readonly server: DatabaseServerFacts
  /** Sessions in the database; absent without VIEW SERVER STATE. */
  readonly sessions?: number
  /** Why nothing can change: a snapshot, a database that is not online or not accessible, or Managed Instance. */
  readonly readOnlyReason?: string
}
/** A session in a database, as Take Database Offline lists it (with VIEW SERVER STATE): names clipped to `actionLimits.sessionText`. */
export interface DatabaseSession {
  readonly sessionId: number
  readonly login?: string
  readonly program?: string
  readonly host?: string
  /** sys.dm_exec_sessions.open_transaction_count: work that Drop All Active Connections rolls back. */
  readonly openTransactions: number
}
/**
 * Take Database Offline's and Bring Database Online's row: the database read (its identity), its runtime state from
 * sys.databases, and who is in it. The counts leave out the backend's own pooled connections, which the action closes
 * itself; Varia's query tabs are real sessions and count. Absent counts: no VIEW SERVER STATE.
 */
export interface DatabaseStateModel {
  readonly name: string
  readonly identity: DatabaseIdentity
  readonly state: number
  readonly userAccess: number
  readonly readOnly: boolean
  readonly standby: boolean
  readonly sessions?: number
  /** Of `sessions`, those with an open transaction. */
  readonly withTransaction?: number
  /** At most `actionLimits.sessions`, by session id. */
  readonly sessionList: readonly DatabaseSession[]
  readonly sessionsTruncated: boolean
  /** Facts that make the statement fail or matter (an availability group, mirroring). */
  readonly warnings: readonly ActionWarning[]
  /** Detach: the database's files, which stay on the server (sys.master_files; none without CREATE DATABASE, ALTER ANY DATABASE or VIEW ANY DEFINITION). */
  readonly files?: readonly DatabaseFileRef[]
  readonly filesTruncated?: boolean
  /** Detach: the database is offline on a Windows server, whose files may not attach again once detached offline; OK waits for Detach while offline. */
  readonly confirmOffline?: boolean
}
/**
 * What a database's rename needs to know before it runs (D3c): the database read, its access (the plan restores it after
 * SINGLE_USER), who is using it, and the logins whose default database it is. Absent counts: no VIEW SERVER STATE. The
 * sessions leave out the backend's own pooled connections, which the rename closes itself.
 */
export interface RenameDatabaseFacts {
  readonly name: string
  readonly identity: DatabaseIdentity
  /** sys.databases user_access: 0 MULTI_USER, 1 SINGLE_USER, 2 RESTRICTED_USER. */
  readonly userAccess: number
  readonly sessions?: number
  /** Of `sessions`, those with an open transaction, which closing them rolls back. */
  readonly withTransaction?: number
  /** Logins whose default database it is, of those this login can see: they get 4064 after the rename until changed. */
  readonly loginsDefaulting: number
  /** Whether Varia may close the sessions (SINGLE_USER): not on Managed Instance, nor in a database already in single-user mode. */
  readonly canClose: boolean
  /**
   * The backend's connections to the same server, as SERVERPROPERTY('ServerName') names it whatever name each was opened with (at
   * most `actionLimits.serverConnections`, this one first): their windows count in the prompt and follow the new name.
   */
  readonly connections: readonly string[]
}
/** A database file by its id: the logical name, its type and its path on the server (never logged). */
export interface DatabaseFileRef { readonly fileId: number; readonly name: string; readonly type: FileType; readonly path: string }
/** What Attach Databases opens with: the logins its Owner lists (at most `actionLimits.logins`), the server's path separator,
 *  and its default data folder, where Add's picker starts. */
export interface AttachServerFacts { readonly logins: readonly string[]; readonly loginsTruncated: boolean; readonly separator: '\\' | '/'; readonly dataPath?: string }
/** A file of a detached database, as its primary file records it (DBCC CHECKPRIMARYFILE option 3): its path then, its type
 *  (a log by status 0x40), where it is now (the .mdf as added; the others where they were), and whether the server finds a
 *  file there (absent: SQL Server 2016 does not tell a login outside sysadmin). */
export interface AttachFileInfo { readonly original: string; readonly type: 'data' | 'log'; readonly current: string; readonly found?: boolean }
/** Add's answer for one .mdf (DBCC CHECKPRIMARYFILE options 0, 2 and 3): its database's name and version, and its files. */
export interface AttachDatabaseInfo { readonly mdf: string; readonly databaseName: string; readonly version?: number; readonly files: readonly AttachFileInfo[] }
export interface AttachDescribeModel { readonly server: AttachServerFacts; readonly database?: AttachDatabaseInfo }
export interface ActionDescribeResult {
  readonly deleteTarget?: DeleteTarget; readonly elapsedMs: number; readonly error?: ActionError; readonly databaseProperties?: DatabasePropertiesModel; readonly tableDesigner?: TableDesignerModel
  readonly serverFiles?: ServerFilesListing
  readonly restore?: RestoreModel
  readonly newDatabase?: NewDatabaseModel
  readonly attachDatabase?: AttachDescribeModel
  readonly newLogin?: NewLoginModel
  readonly loginDatabaseRoles?: LoginDatabaseRoles
  readonly databaseState?: DatabaseStateModel
  readonly renameDatabase?: RenameDatabaseFacts
  /** loginFacts and unlockLogin: what the login preflight read, which the renderer checks against logins.ts' rules before it asks or runs. */
  readonly login?: LoginFacts
  /** unlockLogin and loginProperties: the login's lock-out state (ActionSql.LoginLock; a SQL Server login's only, for loginProperties). */
  readonly lock?: LoginLockFacts
  /** loginProperties (with newLogin's lists and login): the login's defaults, server roles, mapped users and explicit permissions. */
  readonly loginProperties?: LoginPropertiesFacts
  /** windowsPrincipal (Check Names, D2e): what xp_logininfo says of the account. */
  readonly windowsPrincipal?: WindowsPrincipal
  /** loginEffectivePermissions (D2d): what the login may do on the securable asked for. */
  readonly effectivePermissions?: EffectivePermissions
  /** tableProperties: every page's facts. */
  readonly tableProperties?: TablePropertiesModel
  /** startJobAtStep (AG-2): the job and its steps. */
  readonly agentJob?: AgentJobFacts
  /** startAgent, stopAgent and restartAgent (AG-2): the service the dialog asks about. */
  readonly agentService?: AgentServiceFacts
  /** agentProperties (AG-8a): SQL Server Agent Properties' settings, the server's clock and, for sysadmin, every job's history counts. */
  readonly agentProperties?: AgentPropertiesModel
  /** agentJob (AG-6a): the job document's model (agent-job.ts); without a job for New Job. */
  readonly agentJobDocument?: AgentJobDocumentModel
  /** agentAlert (AG-7): the alert document's model (agent-alert.ts); without an alert for New Alert. */
  readonly agentAlertDocument?: AgentAlertDocumentModel
  /** agentOperator (AG-7): the operator document's model; without an operator for New Operator. */
  readonly agentOperatorDocument?: AgentOperatorDocumentModel
  /** agentOperators (AG-7, the Agent node): the Operators and notifications grid. */
  readonly agentOperators?: AgentOperatorsModel
  /** agentJobCategories (the Agent node): msdb's job categories with the jobs the login sees in each (Filter by category, Change Category…). */
  readonly agentJobCategories?: AgentJobCategoriesModel
  /** agentSchedules (AG-6c): the shared schedules, the jobs, which job uses which (sysadmin) and their usual durations; or one schedule's jobs. */
  readonly agentSchedules?: AgentSchedulesModel
  /** agentProxy (AG-8b): the proxy document's model (agent-proxy.ts); without a proxy for New Proxy. */
  readonly agentProxyDocument?: AgentProxyDocumentModel
  /** credential (AG-8b): the credential document's model; without a credential for New Credential. */
  readonly credentialDocument?: CredentialDocumentModel
}
/** One step of a job, as sp_help_jobstep lists it. */
export interface AgentJobStepFact { readonly id: number; readonly name: string }
/** Start Job at Step's facts: the job it read, whether it is enabled and running, and its steps (at most `agentLimits.stepsPerJob`). */
export interface AgentJobFacts {
  readonly name: string; readonly agentIdentity: AgentIdentity; readonly enabled: boolean; readonly running: boolean
  readonly steps: readonly AgentJobStepFact[]; readonly stepsTruncated: boolean
}
/** The service states a reply names: the Service Control Manager's, or `unreadable`. */
export const agentServiceStates = ['stopped', 'startPending', 'stopPending', 'running', 'continuePending', 'pausePending', 'paused', 'unreadable'] as const
export type AgentServiceStateName = typeof agentServiceStates[number]
/** The Agent service dialogs' facts: the machine and service they act on, and the state the Service Control Manager reports. */
export interface AgentServiceFacts { readonly machine: string; readonly service: string; readonly state: AgentServiceStateName }
export interface ActionScriptResult {
  /** Absent with `error`; at most `actionLimits.scriptChars` characters. */
  readonly text?: string
  /** The database a new query window should use: `master` for database actions, else the object's. */
  readonly database: string
  readonly warnings: readonly string[]
  readonly error?: ActionError
}
/** A step's status. 'rolledBack': it completed in a transaction that a later failure or Stop rolled back (runner v2's transaction mode). */
export const actionStepStatuses = ['done', 'failed', 'skipped', 'cancelled', 'rolledBack'] as const
export type ActionStepStatus = typeof actionStepStatuses[number]
/**
 * One step of an action's reply. `title` says what it does (constant text); `message` is SQL Server's text for a failed
 * step; `detail` names what it acts on (a role, database or credential, never a secret); `compensates` marks a step that
 * undid an earlier one's change, or cleaned up, after a failure or Stop; `progress` is a long step's percent done.
 */
export interface ActionStep {
  readonly status: ActionStepStatus
  readonly title: string
  readonly message?: string
  readonly detail?: string
  readonly compensates?: boolean
  readonly progress?: number
}
/**
 * A restored database as the run left it, read after the last step (critic A12): sys.databases' state and user_access (the access
 * comes from the backup, not from the SINGLE_USER Varia set); or `absent` when no database has the name, with the files a dropped
 * partly restored database left on disk (`filesUnknown`: whether they are could not be asked). A reply leaves it out when the
 * database could not be read, so the page never infers a state.
 */
export type RestoredDatabase = { readonly state: number; readonly userAccess: number; readonly absent?: undefined; readonly filesRestoring?: readonly string[] }
  | { readonly absent: true; readonly filesLeft?: readonly string[]; readonly filesUnknown?: true }
/** The most leftover files, or files still restoring after a file restore (`filesRestoring`, by logical name), a reply names (ActionService.MaxFilesLeft). */
export const restoredFilesLimit = 16
/** The title of a database Delete's DROP step (ActionService.StepTitle in the backend; tests/delete-database.test.ts keeps them equal):
 *  a reply in which it is 'done' removed the database, even when a later step failed. */
export const dropDatabaseStepTitle = 'Drop the database'
/** The title of a login Delete's step per mapped user (ActionService.StepTitle; tests/delete-login.test.ts keeps them equal): its
 *  `detail` is "database: user", and a done one changed that database's Users folder. */
export const dropUserStepTitle = 'Drop the database user'
/** The title of Login Properties' password step (LoginPropertiesJobs.LoginPasswordStep; tests/login-properties.test.ts keeps them equal):
 *  a reply in which it is 'done' changed the password, even when a later step failed. */
export const loginPasswordStepTitle = 'Change the password'
export interface ActionExecuteResult {
  readonly bindingChanges?: readonly import('../connection-binding-receipts').BackendConnectionBindingChange[]
  readonly bindingChangesComplete?: boolean
  /** One per statement, in order: the first failure stops the rest, which are 'skipped'. */
  readonly steps: readonly ActionStep[]
  /** SQL Server's informational messages (sp_rename's caution), at most 32 of 512 characters. */
  readonly messages: readonly string[]
  readonly elapsedMs: number
  readonly error?: ActionError
  /**
   * A renamed database's identity under its new name (D3c), read just after MODIFY NAME: SQL Server gives it a new create_date
   * (sys.databases: "created or renamed"), so the Database Properties documents that follow it apply with this one.
   */
  readonly identity?: DatabaseIdentity
  /** Detach: the files it left on the server, at most `actionLimits.detachFiles`, once the database was detached. */
  readonly filesKept?: readonly DatabaseFileRef[]
  /** A restore's destination after the run. */
  readonly restored?: RestoredDatabase
  /** A login action's target: the sessions connected as the login when it ran, which a Disable leaves connected; absent
   *  without VIEW SERVER STATE. */
  readonly sessions?: number
  /** A start, stop or restart of SQL Server Agent: the service's state after its last step, as the Service Control Manager reports it. */
  readonly agentService?: AgentServiceStateName
}

// Objects in these schemas, and these databases, are SQL Server's own; the backend re-checks by catalog (is_ms_shipped,
// database_id), so this only stops an obviously wrong request early.
const systemSchemas: ReadonlySet<string> = new Set(['sys', 'INFORMATION_SCHEMA'])
const systemDatabases: ReadonlySet<string> = new Set(['master', 'model', 'msdb', 'tempdb'])
/** The step sp_detach_db runs as (C#: ActionService.StepTitle): done, the database is gone, whatever came after it. */
export const detachDatabaseStepTitle = 'Detach the database'
const verbs: Readonly<Record<ObjectAction, string>> = {
  selectTop: 'selected from', rename: 'renamed', delete: 'deleted', properties: 'shown in Properties', attach: 'attached', takeOffline: 'taken offline', bringOnline: 'brought online',
  detach: 'detached', restore: 'restored', restoreFiles: 'restored', disable: 'disabled', enable: 'enabled', unlock: 'unlocked',
  startJob: 'started', stopJob: 'stopped', startAgent: 'started', stopAgent: 'stopped', restartAgent: 'restarted'
}
/** A server ref: what a create action on a server object (a login) names as its target. */
const isServer = (ref: ObjectRef) => ref.kind === 'server' && Object.keys(ref).length === 1
/** Why a dialog cannot open on `ref`, or run its action there: a kind dialog action (Login Properties) on another kind, or a verb's
 *  own dialog (Database Properties) on a kind with its own; then the verb's target rules. */
export function dialogTargetProblems(ref: ObjectRef, action: DialogAction, dialog?: DialogId): string[] {
  const verb = actionVerb(action)
  if (!verb) return []
  if (isKindDialogAction(action) ? ref.kind !== kindDialogActionSpecs[action].kind : actionOffered(ref.kind, verb) && actionDialog(ref.kind, verb) !== (dialog ?? objectActionSpecs[verb].dialog))
    return [`A ${ref.kind} has its own ${objectActionSpecs[verb].title}.`]
  return actionTargetProblems(ref, verb)
}
const systemLogin = (ref: ObjectRef) => ref.kind === 'login' && isSystemLoginName(ref.name ?? '')
/** Why `action` cannot act on `ref` whatever its subtype: a kind that never offers it, or one of SQL Server's own objects
 *  (unless the action serves them, as Properties does). A folder's action (Attach) acts on the server alone. */
export function actionTargetProblems(ref: ObjectRef, action: ObjectAction): string[] {
  if (objectActionSpecs[action].folder) return ref.kind === 'server' && Object.keys(ref).length === 1 ? [] : [`${objectActionSpecs[action].title.replace('…', '')} acts on a server.`]
  if (!actionOffered(ref.kind, action)) return [`A ${ref.kind} cannot be ${verbs[action]}.`]
  if (objectActionSpecs[action].systemObjects) return []
  // SQL Server's own logins by name, as the Logins folder tells them; the backend re-derives the subtype in its preflight.
  if (systemLogin(ref)) return ['This login belongs to SQL Server and cannot be changed.']
  if (ref.kind === 'database' ? systemDatabases.has(ref.name ?? '') : ref.schema !== undefined && systemSchemas.has(ref.schema)) return ['System objects cannot be changed.']
  return []
}

const issue = (context: z.RefinementCtx, path: string, message: string) => context.addIssue({ code: 'custom', path: [path], message })
const targetIssues = (context: z.RefinementCtx, target: ObjectRef, action: ObjectAction) => { for (const message of actionTargetProblems(target, action)) issue(context, 'target', message) }

/** A securable: a type of the catalogue, and a name exactly when it is not the server. */
export const securableSchema = z.object({ type: z.enum(securableTypes), name: ident.optional() }).strict()
  .refine(ref => (ref.type === 'server') === (ref.name === undefined), 'The server has no name; every other securable has one.') satisfies z.ZodType<SecurableRef>
/** A path on the server (files.ts' rules); New Database, Attach and Restore take paths through it too. */
export const serverPathSchema = z.string().superRefine((path, context) => { const problem = serverPathProblem(path); if (problem) context.addIssue({ code: 'custom', message: problem }) })
export const serverFilesRequestSchema = z.object({ purpose: z.enum(serverFilePurposes), path: serverPathSchema.optional(), allFiles: z.boolean().optional(), exists: z.boolean().optional() }).strict()
  .refine(files => !(files.purpose === 'folder' && files.allFiles), 'A folder picker lists folders only.')
  .refine(files => !(files.exists && (files.path === undefined || files.allFiles !== undefined)), 'A check names one path, with no type filter.') satisfies z.ZodType<ServerFilesRequest>

export const attachDescribeSchema = z.object({ mdf: serverPathSchema }).strict() satisfies z.ZodType<AttachDescribeRequest>
export const actionDescribeSchema = z.object({
  connectionId: z.uuid(), requestId: z.uuid(), dialog: z.enum(describeIds), target: objectRefSchema, files: serverFilesRequestSchema.optional(), restore: restoreSourceSchema.optional(),
  attach: attachDescribeSchema.optional(), login: ident.optional(), securable: securableSchema.optional(), schedule: z.number().int().min(1).max(2_147_483_647).optional()
}).strict()
  .superRefine((request, context) => {
    if ((request.dialog === serverFilesDescribeId) !== (request.files !== undefined)) issue(context, 'files', 'Only the server file picker lists files, and it needs what to list.')
    if ((request.dialog === restoreDescribeId) !== (request.restore !== undefined)) issue(context, 'restore', 'Only Restore Database reads backups, and it needs what to read.')
    if (request.attach !== undefined && request.dialog !== 'attachDatabase') issue(context, 'attach', 'Only Attach Databases reads a primary data file.')
    if (request.login !== undefined && request.dialog !== loginDatabaseRolesDescribe) issue(context, 'login', 'Only User Mapping\'s read of a database names a login.')
    if ((request.securable !== undefined) !== (request.dialog === loginEffectiveDescribe)) issue(context, 'securable', 'Exactly the Effective tab\'s read names a securable.')
    if (request.schedule !== undefined && request.dialog !== 'agentSchedules') issue(context, 'schedule', 'Only the Schedules read names a schedule.')
    switch (request.dialog) {
      case serverFilesDescribeId:
        if (request.target.kind !== 'server') issue(context, 'target', 'The server file picker lists folders on the server.')
        break
      case restoreDescribeId:
        if (request.target.kind !== 'server') issue(context, 'target', 'Restore Database reads backups on the server.')
        break
      // A new table goes in any database, SQL Server's own included, as in SSMS.
      case 'tableDesigner':
        if (request.target.kind !== 'database' || request.target.parent) issue(context, 'target', 'The table designer opens on a database.')
        break
      case 'renameDatabase':
      case 'loginFacts':
        if (!(factDescribeSpecs[request.dialog].kinds as readonly string[]).includes(request.target.kind)) {
          issue(context, 'target', request.dialog === 'loginFacts' ? 'Login facts describe a login.' : 'Only a database is described for a rename.')
        }
        targetIssues(context, request.target, factDescribeSpecs[request.dialog].action)
        break
      case 'newLogin':
        if (!isServer(request.target)) issue(context, 'target', 'New Login opens on a server.')
        break
      // Check Names names the account as a login ref would: DOMAIN\name, which xp_logininfo resolves.
      case windowsPrincipalDescribe:
        if (request.target.kind !== 'login' || Object.keys(request.target).length !== 2 || !windowsLoginName.test(request.target.name ?? '')) issue(context, 'target', 'Check Names reads a Windows account named DOMAIN\\name.')
        break
      // Any database, SQL Server's own included: a login may be mapped to master or msdb, as in SSMS.
      case loginDatabaseRolesDescribe:
        if (request.target.kind !== 'database' || request.target.parent) issue(context, 'target', 'User Mapping reads a database.')
        break
      // A login Login Properties may open on, but not SQL Server's own: their Securables page is hidden and reads nothing.
      case loginEffectiveDescribe:
        if (request.target.kind !== 'login') issue(context, 'target', 'Effective permissions are a login\'s.')
        else if (systemLogin(request.target)) issue(context, 'target', 'SQL Server\'s own logins have no Securables page.')
        else for (const message of dialogTargetProblems(request.target, 'loginProperties', 'loginProperties')) issue(context, 'target', message)
        break
      // The job document describes a job, or the SQL Server Agent node for New Job.
      case 'agentJob':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) for (const message of dialogTargetProblems(request.target, 'agentJob', 'agentJob')) issue(context, 'target', message)
        break
      // The alert and operator documents (AG-7) describe their object, or the SQL Server Agent node for New Alert and New Operator.
      case 'agentAlert':
      case 'agentOperator':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) for (const message of dialogTargetProblems(request.target, request.dialog, request.dialog)) issue(context, 'target', message)
        break
      // The Operators and notifications grid reads the SQL Server Agent node.
      case 'agentOperators':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) issue(context, 'target', 'Operators and notifications describe the SQL Server Agent node.')
        break
      // Filter by category and Change Category… read the SQL Server Agent node's job categories.
      case 'agentJobCategories':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) issue(context, 'target', 'The job categories describe the SQL Server Agent node.')
        break
      // The Schedules document reads the SQL Server Agent node's schedules.
      case 'agentSchedules':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) issue(context, 'target', 'The Schedules document reads the SQL Server Agent node.')
        break
      // The proxy document describes a proxy, or the SQL Server Agent node for New Proxy (AG-8b).
      case 'agentProxy':
        if (!(request.target.kind === 'agent' && Object.keys(request.target).length === 1)) for (const message of dialogTargetProblems(request.target, 'agentProxy', 'agentProxy')) issue(context, 'target', message)
        break
      // The credential document describes a credential, or the server for New Credential (AG-8b).
      case 'credential':
        if (!(request.target.kind === 'server' && Object.keys(request.target).length === 1)) for (const message of dialogTargetProblems(request.target, 'credential', 'credential')) issue(context, 'target', message)
        break
      default: {
        // A server action's document describes the server it makes something on.
        const action = dialogSpecs[request.dialog].action
        if (isServerAction(action)) { if (request.target.kind !== 'server') issue(context, 'target', 'New Database describes the server.') }
        else for (const message of dialogTargetProblems(request.target, action, request.dialog)) issue(context, 'target', message)
      }
    }
  }) satisfies z.ZodType<ActionDescribeRequest>

/** Option and scoped-configuration changes: known settable keys, each with a token of that option. More keys than there are settable ones must hold an unknown one. */
const tokens = (keys: readonly string[]) => boundedRecord(z.record(z.string().max(64), z.string().min(1).max(128)).superRefine((record, context) => {
  for (const [key, token] of Object.entries(record)) {
    const def = keys.includes(key) ? optionDef(key) : undefined
    const problem = def ? tokenProblem(def, token) : 'Unknown option.'
    if (problem) context.addIssue({ code: 'custom', path: [key], message: problem })
  }
}), keys.length, 'Unknown option.')
const changesSchema = z.object({ owner: ident.optional(), options: tokens(settableOptionKeys).optional(), scoped: tokens(settableScopedKeys).optional() }).strict()
const exclusiveChange = (changes: DatabaseChanges) => Object.keys(changes.options ?? {}).some(key => optionDef(key)?.exclusive)
/** How many statements a change set plans at most: one per option (incremental statistics shares one) and scoped configuration, and the owner. */
export const plannedStatements = (changes: DatabaseChanges) => Object.keys(changes.options ?? {}).length + Object.keys(changes.scoped ?? {}).length + (changes.owner === undefined ? 0 : 1)

// A real calendar date and time from year 1, as the backend's parse (DatabaseAlter.CreatedValid) requires: Date rolls 2026-02-30 over, so compare it back.
const realDate = (text: string) => { const date = new Date(text + 'Z'); return !Number.isNaN(date.getTime()) && date.getUTCFullYear() >= 1 && date.toISOString().slice(0, 23) === text }
// create_date as the backend writes it (yyyy-MM-ddTHH:mm:ss.fff); without the m flag, $ refuses a final line break too.
const identitySchema = z.object({ id: z.number().int().min(1).max(2_147_483_647), created: z.string().max(23).regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}$/).refine(realDate, 'not a date') }).strict()
// One schema per action, one per line, so later actions append cleanly.
// sysjobs.job_id is a SQL uniqueidentifier.
export const agentIdentitySchema = z.object({ jobId: z.guid() }).strict() satisfies z.ZodType<AgentIdentity>
const renameSchema = z.object({ action: z.literal('rename'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, newName: ident, closeConnections: z.boolean().optional(), identity: identitySchema.optional(), agentIdentity: agentIdentitySchema.optional(),
  proxyId: proxyIdSchema.optional() }).strict()
const loginIdentitySchema = z.object({ sid: z.string().max(loginLimits.sidHex).regex(/^[0-9A-F]{2,172}$/), created: identitySchema.shape.created }).strict()
const deleteSchema = z.object({
  action: z.literal('delete'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, closeConnections: z.boolean(), deleteHistory: z.boolean(),
  dropMappedUsers: z.boolean().optional(), loginIdentity: loginIdentitySchema.optional(), identity: identitySchema.optional(), agentIdentity: agentIdentitySchema.optional(),
  deleteUnusedSchedule: z.boolean().optional(), agentObjectId: z.number().int().min(1).max(2_147_483_647).optional(), reassignTo: ident.optional(),
  proxyId: proxyIdSchema.optional()
}).strict()
const loginStateSchema = z.object({ action: z.enum(['disable', 'enable']), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, loginIdentity: loginIdentitySchema.optional(), agentIdentity: agentIdentitySchema.optional() }).strict()
// A step name: sysjobsteps.step_name is sysname.
const startJobSchema = z.object({ action: z.literal('startJob'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, agentIdentity: agentIdentitySchema.optional(), stepName: ident.optional() }).strict()
const stopJobSchema = z.object({ action: z.literal('stopJob'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, agentIdentity: agentIdentitySchema.optional() }).strict()
const agentJobRequestSchema = z.object({ action: z.literal('agentJob'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, agentIdentity: agentIdentitySchema.optional(), agentJob: agentJobSaveSchema }).strict()
// An alert's or operator's id (sysalerts.id, sysoperators.id are int).
const agentObjectIdSchema = z.number().int().min(1).max(2_147_483_647)
const agentAlertRequestSchema = z.object({ action: z.literal('agentAlert'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, agentObjectId: agentObjectIdSchema.optional(), agentAlert: agentAlertSaveSchema }).strict()
const agentOperatorRequestSchema = z.object({ action: z.literal('agentOperator'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, agentObjectId: agentObjectIdSchema.optional(), agentOperator: agentOperatorSaveSchema }).strict()
const agentScheduleRequestSchema = z.object({ action: z.literal('agentSchedule'), connectionId: z.uuid(), requestId: z.uuid(), target: z.object({ kind: z.literal('agent') }).strict(), agentSchedule: scheduleSaveSchema }).strict()
const agentProxyRequestSchema = z.object({
  action: z.literal('agentProxy'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, proxyId: proxyIdSchema.optional(), agentProxy: agentProxySaveSchema, secrets: credentialSecretsSchema.optional()
}).strict()
const credentialRequestSchema = z.object({
  action: z.literal('credential'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, credential: credentialSaveSchema, secrets: credentialSecretsSchema.optional()
}).strict()
export const agentServiceRequestSchema = z.object({
  action: z.enum(['startAgent', 'stopAgent', 'restartAgent']), connectionId: z.uuid(), requestId: z.uuid(), target: z.object({ kind: z.literal('agent') }).strict()
}).strict() satisfies z.ZodType<AgentServiceRequest>
const unlockSchema = z.object({ action: z.literal('unlock'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, mode: z.enum(unlockModes), loginIdentity: loginIdentitySchema.optional() }).strict()
const propertiesSchema = z.object({ action: z.literal('properties'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, closeConnections: z.boolean(), changes: changesSchema, identity: identitySchema.optional() }).strict()
const takeOfflineSchema = z.object({ action: z.literal('takeOffline'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, dropConnections: z.boolean(), identity: identitySchema.optional() }).strict()
const bringOnlineSchema = z.object({ action: z.literal('bringOnline'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, identity: identitySchema.optional() }).strict()
const detachSchema = z.object({
  action: z.literal('detach'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, dropConnections: z.boolean(), updateStatistics: z.boolean(), detachOffline: z.boolean().optional(),
  identity: identitySchema.optional()
}).strict()
// New Database's design; the rules that need the server (Linux, FILESTREAM, the version) wait for the backend's preflight.
const growthSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({ enabled: z.literal(true), unit: z.enum(['mb', 'percent']), by: z.number().int().min(1).max(actionLimits.growthMb), maxMb: z.number().int().min(1).max(actionLimits.dataFileMb).optional() }).strict()
])
const newFileSchema = z.object({
  name: ident, type: z.enum(['rows', 'log', 'filestream']), filegroup: ident.optional(), sizeMb: z.number().int().min(1).max(actionLimits.dataFileMb).optional(), growth: growthSchema,
  path: serverPathSchema, fileName: z.string().min(1).max(actionLimits.serverPath)
}).strict()
const newFilegroupSchema = z.object({
  name: ident, type: z.enum(['rows', 'filestream', 'memoryOptimized']), readOnly: z.boolean().optional(), isDefault: z.boolean().optional(), autogrowAllFiles: z.boolean().optional()
}).strict()
export const newDatabaseDesignSchema = z.object({
  owner: ident.optional(), files: z.array(newFileSchema).min(2).max(actionLimits.newDatabaseFiles), filegroups: z.array(newFilegroupSchema).min(1).max(actionLimits.newDatabaseFilegroups),
  collation: z.string().max(128).regex(collationPattern).optional(), containment: z.enum(containmentTypes), ledger: z.boolean().optional(),
  options: tokens(newDatabaseOptionKeys), scoped: tokens(newDatabaseScopedKeys)
}).strict() satisfies z.ZodType<NewDatabaseDesign>
const createDatabaseSchema = z.object({
  action: z.literal('createDatabase'), connectionId: z.uuid(), requestId: z.uuid(), target: z.object({ kind: z.literal('database'), name: ident }).strict(), design: newDatabaseDesignSchema
}).strict()
export const attachDatabaseSchema = z.object({
  name: ident, owner: ident.optional(), files: z.array(serverPathSchema).min(1).max(actionLimits.attachFiles), rebuildLog: z.boolean()
}).strict() satisfies z.ZodType<AttachDatabaseSpec>
const attachSchema = z.object({
  action: z.literal('attach'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, databases: z.array(attachDatabaseSchema).min(1).max(actionLimits.attachDatabases)
}).strict()
/** Why an attach's databases cannot run as listed (C#: ActionService.Validate's attach case): a name twice, or a file twice in one database. */
export function attachProblems(databases: readonly AttachDatabaseSpec[]): string[] {
  const problems: string[] = []
  if (new Set(databases.map(database => database.name)).size !== databases.length) problems.push('Two databases cannot be attached as the same name.')
  if (databases.some(database => new Set(database.files).size !== database.files.length)) problems.push('A database lists the same file twice.')
  return problems
}
/** A password: at most loginLimits.password UTF-16 code units (as C# counts them), no NUL, well formed. A quote is fine
 *  (SQL Server's builder doubles it); blank is allowed where the server's policy decides (newLoginProblem). */
export const loginPassword = z.string().refine(value => value.length <= loginLimits.password, `At most ${loginLimits.password} UTF-16 code units.`)
  .refine(value => !value.includes('\0'), 'The password cannot contain a NUL character.').refine(wellFormed, 'The password holds a broken character (half of a surrogate pair).')
const loginSecretsSchema = z.object({ password: loginPassword.optional(), oldPassword: loginPassword.optional() }).strict() satisfies z.ZodType<LoginSecrets>
const credentialNames = z.array(ident).max(loginLimits.credentials)
const newLoginGeneralSchema = z.object({
  auth: z.enum(newLoginAuths), name: ident, defaultDatabase: ident.optional(), defaultLanguage: ident.optional(), checkPolicy: z.boolean().optional(), checkExpiration: z.boolean().optional(),
  mustChange: z.boolean().optional(), certificate: ident.optional(), asymmetricKey: ident.optional(), credentials: credentialNames.optional()
}).strict() satisfies z.ZodType<NewLoginGeneral>
const userMappingSchema = z.object({ database: ident, user: ident, defaultSchema: ident.optional(), rolesAdd: z.array(ident).max(loginLimits.roles) }).strict() satisfies z.ZodType<UserMappingChoice>
/** One permission statement: a permission of the securable's class (from the catalogue, never free text) that the Status page does
 *  not own, and CASCADE only with DENY or REVOKE (REVOKE GRANT OPTION FOR always cascades). */
const permissionChoiceSchema = z.object({ securable: securableSchema, permission: z.string().max(128), state: z.enum(permissionVerbs), cascade: z.literal(true).optional() }).strict()
  .superRefine((choice, context) => {
    if (!securableSpecs[choice.securable.type].permissions.includes(choice.permission)) issue(context, 'permission', 'Not a permission of this securable.')
    else if (reservedPermission(choice.securable.type, choice.permission)) issue(context, 'permission', 'The Status page sets this permission.')
    if (choice.cascade && choice.state !== 'deny' && choice.state !== 'revoke') issue(context, 'cascade', 'Only DENY and REVOKE take CASCADE.')
  }) satisfies z.ZodType<PermissionChoice>
const permissionChoices = z.array(permissionChoiceSchema).max(loginLimits.permissions)
const distinctPermissions = (choices: readonly PermissionChoice[] | undefined) => new Set((choices ?? []).map(choice => securableKey(choice.securable) + '\n' + choice.permission)).size === (choices ?? []).length
const createLoginSchema = z.object({
  action: z.literal('createLogin'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, login: newLoginGeneralSchema,
  serverRoles: z.array(ident).max(loginLimits.serverRoles), mappings: z.array(userMappingSchema).max(loginLimits.mappings), permissions: permissionChoices.optional(), status: z.object({ connect: z.enum(['grant', 'deny']), enabled: z.boolean() }).strict(), secrets: loginSecretsSchema.optional()
}).strict()
const roleNames = (limit: number) => z.array(ident).max(limit)
const loginMappingChangeSchema = z.object({
  database: ident, change: z.enum(loginMappingChanges), user: ident, newName: ident.optional(), defaultSchema: ident.optional(), rolesAdd: roleNames(loginLimits.roles).optional(), rolesDrop: roleNames(loginLimits.roles).optional()
}).strict()
const loginChangesSchema = z.object({
  defaultDatabase: ident.optional(), defaultLanguage: ident.optional(), checkPolicy: z.boolean().optional(), checkExpiration: z.boolean().optional(),
  password: z.object({ oldPassword: z.boolean(), unlock: z.boolean(), mustChange: z.boolean() }).strict().optional(),
  rolesAdd: roleNames(loginLimits.serverRoles).optional(), rolesDrop: roleNames(loginLimits.serverRoles).optional(), mappings: z.array(loginMappingChangeSchema).max(loginLimits.mappings).optional(),
  permissions: permissionChoices.optional(), connect: z.enum(['grant', 'deny']).optional(), enabled: z.boolean().optional(),
  credentialsAdd: credentialNames.optional(), credentialsDrop: credentialNames.optional()
}).strict() satisfies z.ZodType<LoginChanges>
const loginPropertiesSchema = z.object({
  action: z.literal('loginProperties'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, loginIdentity: loginIdentitySchema.optional(), loginChanges: loginChangesSchema,
  secrets: loginSecretsSchema.optional()
}).strict()
// An extended property's value is text without NUL (a script writes it as an N'' literal), well formed, within sql_variant's bound.
const extendedPropertyValue = z.string().max(tableLimits.extendedPropertyValue).refine(value => !value.includes('\0'), 'The value cannot contain a NUL character.')
  .refine(wellFormed, 'The value holds a broken character (half of a surrogate pair).')
const tableChangesSchema = z.object({
  lockEscalation: z.enum(lockEscalationTokens).optional(),
  changeTracking: z.object({ enabled: z.boolean(), trackColumnsUpdated: z.boolean().optional() }).strict().optional(),
  extendedProperties: z.array(z.object({ op: z.enum(extendedPropertyOps), name: ident, value: extendedPropertyValue.optional() }).strict()).max(tableLimits.extendedPropertyChanges).optional()
}).strict() satisfies z.ZodType<TableChanges>
const tablePropertiesSchema = z.object({
  action: z.literal('tableProperties'), connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, tableChanges: tableChangesSchema, identity: identitySchema.optional()
}).strict()
/** Table Properties' rules beyond the shapes (C#: TableAlter.Validate): Track columns updated only with change tracking on, a value
 *  exactly with an add or an update, each extended property changed once, and between one and actionLimits.statements statements. */
function tablePropertiesIssues(request: z.infer<typeof tablePropertiesSchema>, context: z.RefinementCtx): void {
  const changes = request.tableChanges
  if (changes.changeTracking && !changes.changeTracking.enabled && changes.changeTracking.trackColumnsUpdated !== undefined) issue(context, 'tableChanges', 'Track columns updated goes only with change tracking on.')
  const properties = changes.extendedProperties ?? []
  if (properties.some(change => (change.op === 'drop') !== (change.value === undefined))) issue(context, 'tableChanges', 'An add or an update writes a value; a drop writes none.')
  if (new Set(properties.map(change => change.name)).size !== properties.length) issue(context, 'tableChanges', 'An extended property changes twice.')
  const count = tableStatements(changes)
  if (count === 0) issue(context, 'tableChanges', 'There is nothing to change.')
  if (count > actionLimits.statements) issue(context, 'tableChanges', 'Too many changes.')
}
const distinct = (values: readonly string[] | undefined) => !values || new Set(values).size === values.length
const overlap = (a: readonly string[] | undefined, b: readonly string[] | undefined) => !!a && !!b && a.some(value => b.includes(value))
/** Login Properties' rules beyond the shapes (C#: ActionService.ValidateLoginProperties): the policy chain where both are sent, the old
 *  password without UNLOCK and MUST_CHANGE, roles that are distinct, not public and never both added and dropped, each database once
 *  with a change of its kind, and between one and actionLimits.statements statements. */
function loginPropertiesIssues(request: z.infer<typeof loginPropertiesSchema>, context: z.RefinementCtx): void {
  const changes = request.loginChanges
  if (changes.checkExpiration === true && changes.checkPolicy === false) issue(context, 'loginChanges', 'Enforce password expiration needs Enforce password policy.')
  if (changes.password?.oldPassword && (changes.password.unlock || changes.password.mustChange)) issue(context, 'loginChanges', 'The old password goes without UNLOCK and MUST_CHANGE.')
  const roles = [changes.rolesAdd, changes.rolesDrop, ...(changes.mappings ?? []).flatMap(mapping => [mapping.rolesAdd, mapping.rolesDrop])]
  if (roles.some(list => list?.includes(publicRole))) issue(context, 'loginChanges', 'Every login and user is a member of public.')
  if (!roles.every(distinct)) issue(context, 'loginChanges', 'Duplicate role.')
  if (overlap(changes.rolesAdd, changes.rolesDrop) || (changes.mappings ?? []).some(mapping => overlap(mapping.rolesAdd, mapping.rolesDrop))) issue(context, 'loginChanges', 'A role is both added and dropped.')
  if (!distinct(changes.credentialsAdd) || !distinct(changes.credentialsDrop)) issue(context, 'loginChanges', 'Duplicate credential.')
  if (overlap(changes.credentialsAdd, changes.credentialsDrop)) issue(context, 'loginChanges', 'A credential is both added and removed.')
  if (!distinct((changes.mappings ?? []).map(mapping => mapping.database))) issue(context, 'loginChanges', 'A database changes twice.')
  if (!distinctPermissions(changes.permissions)) issue(context, 'loginChanges', 'A permission changes twice.')
  for (const mapping of changes.mappings ?? []) {
    const valid = mapping.change === 'unmap' ? mapping.newName === undefined && mapping.defaultSchema === undefined && mapping.rolesAdd === undefined && mapping.rolesDrop === undefined
      : mapping.change === 'map' ? mapping.newName === undefined && mapping.rolesDrop === undefined
        : mapping.newName !== mapping.user && (mapping.newName !== undefined || mapping.defaultSchema !== undefined || !!mapping.rolesAdd?.length || !!mapping.rolesDrop?.length)
    if (!valid) issue(context, 'loginChanges', `A ${mapping.change} change of a database carries what it does not take.`)
  }
  const count = loginPropertiesStatements(changes)
  if (count === 0) issue(context, 'loginChanges', 'There is nothing to change.')
  if (count > actionLimits.statements) issue(context, 'loginChanges', tooManyStatementsMessage(actionLimits.statements))
}
/** New Login's rules beyond the shapes: the server as its target, the auth's own fields and SQL Server's policy chain, the
 *  login name's backslash rule, roles that are unique and not public, each database mapped once with unique roles other than
 *  public, and a plan of at most actionLimits.statements statements. */
function createLoginIssues(request: z.infer<typeof createLoginSchema>, context: z.RefinementCtx): void {
  const { login } = request
  if (!isServer(request.target)) issue(context, 'target', 'A login is created on a server.')
  const options = [login.checkPolicy, login.checkExpiration, login.mustChange].filter(option => option !== undefined).length
  if (login.auth === 'sql') {
    // All three on SQL Server, none on Managed Instance, whose CREATE LOGIN has no such options (C# checks the engine).
    if (options !== 0 && options !== 3) issue(context, 'login', 'A SQL Server login states all its password policy options, or none on Managed Instance.')
    if (login.checkExpiration && !login.checkPolicy) issue(context, 'login', 'Enforce password expiration needs Enforce password policy.')
    if (login.mustChange && !login.checkExpiration) issue(context, 'login', 'User must change password at next login needs Enforce password expiration.')
    if (login.name.includes('\\')) issue(context, 'login', 'A SQL Server login name cannot contain a backslash.')
  } else if (options !== 0) issue(context, 'login', 'Only a SQL Server login has password policy options.')
  if (login.auth === 'windows' && !windowsLoginName.test(login.name)) issue(context, 'login', 'A Windows login is named DOMAIN\\name.')
  if ((login.certificate !== undefined) !== (login.auth === 'certificate')) issue(context, 'login', 'A certificate login, and only one, names its certificate.')
  if ((login.asymmetricKey !== undefined) !== (login.auth === 'asymmetricKey')) issue(context, 'login', 'An asymmetric key login, and only one, names its key.')
  if (defaultsAuths.includes(login.auth) ? login.defaultDatabase === undefined : login.defaultDatabase !== undefined || login.defaultLanguage !== undefined)
    issue(context, 'login', 'A certificate or asymmetric key login has no defaults; every other login names its default database.')
  if (login.credentials?.length && !credentialAuths.includes(login.auth)) issue(context, 'login', 'A Microsoft Entra login cannot be mapped to a credential here.')
  if (!distinct(login.credentials)) issue(context, 'login', 'Duplicate credential.')
  // Learn (CREATE USER): a user mapped to a certificate or an asymmetric key cannot have a default schema.
  if (!defaultsAuths.includes(login.auth) && request.mappings.some(mapping => mapping.defaultSchema !== undefined)) issue(context, 'mappings', 'A certificate or asymmetric key login\'s users have no default schema.')
  if (request.secrets?.oldPassword !== undefined) issue(context, 'secrets', 'A new login has no old password.')
  if (request.serverRoles.includes(publicRole)) issue(context, 'serverRoles', 'Every login is a member of public.')
  if (new Set(request.serverRoles).size !== request.serverRoles.length) issue(context, 'serverRoles', 'Duplicate server role.')
  if (new Set(request.mappings.map(mapping => mapping.database)).size !== request.mappings.length) issue(context, 'mappings', 'A database is mapped twice.')
  for (const mapping of request.mappings) {
    if (mapping.rolesAdd.includes(publicRole)) issue(context, 'mappings', 'Every database user is a member of public.')
    if (new Set(mapping.rolesAdd).size !== mapping.rolesAdd.length) issue(context, 'mappings', 'Duplicate database role.')
  }
  // A new login has nothing to revoke, and no grant option for a DENY to cascade from.
  if (request.permissions?.some(choice => choice.cascade || (choice.state !== 'grant' && choice.state !== 'withGrant' && choice.state !== 'deny'))) issue(context, 'permissions', 'A new login is only granted or denied permissions.')
  if (!distinctPermissions(request.permissions)) issue(context, 'permissions', 'A permission is chosen twice.')
  if (newLoginStatements(request) > actionLimits.statements) issue(context, 'mappings', tooManyStatementsMessage(actionLimits.statements))
}
export const actionRequestSchema = z.discriminatedUnion('action', [
  renameSchema,
  deleteSchema,
  propertiesSchema,
  createTableSchema,
  createDatabaseSchema,
  attachSchema,
  createLoginSchema,
  takeOfflineSchema,
  bringOnlineSchema,
  detachSchema,
  loginStateSchema,
  unlockSchema,
  loginPropertiesSchema,
  tablePropertiesSchema,
  startJobSchema,
  stopJobSchema,
  agentPropertiesRequestSchema,
  agentJobRequestSchema,
  agentAlertRequestSchema,
  agentOperatorRequestSchema,
  agentScheduleRequestSchema,
  agentProxyRequestSchema,
  credentialRequestSchema
]).superRefine((request, context) => {
  // A job's identity goes only with a job's verb.
  if ('agentIdentity' in request && request.agentIdentity !== undefined && request.target.kind !== 'agentJob') issue(context, 'agentIdentity', 'Only a SQL Server Agent job has an Agent identity.')
  // A new table, database or login is not an object row's action: its target is the database it goes in (SQL Server's own
  // included), the database it makes, or the server.
  // New Job is the job document's Save on the SQL Server Agent node.
  const newJob = request.action === 'agentJob' && request.target.kind === 'agent' && Object.keys(request.target).length === 1
  // New Alert and New Operator (AG-7) are their documents' Save on the SQL Server Agent node, with no id.
  const newAgentObject = (request.action === 'agentAlert' || request.action === 'agentOperator') && request.target.kind === 'agent' && Object.keys(request.target).length === 1
  if ((request.action === 'agentAlert' || request.action === 'agentOperator') && newAgentObject && request.agentObjectId !== undefined) issue(context, 'agentObjectId', 'A new alert or operator has no id.')
  // New Proxy is the proxy document's Save on the SQL Server Agent node, New Credential the credential document's on the server (AG-8b).
  const newProxy = request.action === 'agentProxy' && request.target.kind === 'agent' && Object.keys(request.target).length === 1
  const newCredential = request.action === 'credential' && request.target.kind === 'server' && Object.keys(request.target).length === 1
  // A schedule's save runs on the SQL Server Agent node, whose schema already allows nothing else.
  // A proxy's id goes only with a proxy's actions.
  if ('proxyId' in request && request.proxyId !== undefined && request.target.kind !== 'agentProxy') issue(context, 'proxyId', 'Only a SQL Server Agent proxy has a proxy id.')
  if (request.action !== 'createTable' && request.action !== 'createDatabase' && !isCreateAction(request.action) && !newJob && !newAgentObject && !newProxy && !newCredential && request.action !== 'agentSchedule') for (const message of dialogTargetProblems(request.target, request.action)) issue(context, 'target', message)
  switch (request.action) {
    case 'createDatabase':
      for (const problem of newDatabaseProblems(request.target.name, request.design)) issue(context, problem.field === 'name' ? 'target' : 'design', problem.message)
      break
    case 'rename':
      if (request.newName === request.target.name) issue(context, 'newName', 'The new name is the current name.')
      if (request.target.kind !== 'database' && (request.closeConnections !== undefined || request.identity)) issue(context, 'closeConnections', 'Only a database has connections to close and an identity.')
      if (request.target.kind === 'login' && isSystemLoginName(request.newName)) issue(context, 'newName', loginMessages.systemName)
      break
    case 'delete':
      if (request.target.kind === 'agentJob' ? request.closeConnections : kindSpecs[request.target.kind].scope !== 'database' && (request.closeConnections || request.deleteHistory)) issue(context, 'closeConnections', 'Only a database has connections to close, and only a database or a job history to delete.')
      if (request.target.kind !== 'agentJob' && request.deleteUnusedSchedule !== undefined) issue(context, 'deleteUnusedSchedule', 'Only a job has schedules to delete.')
      if (request.target.kind !== 'login' && (request.dropMappedUsers !== undefined || request.loginIdentity !== undefined)) issue(context, 'dropMappedUsers', 'Only a login has mapped users and an identity to check.')
      if (request.target.kind !== 'database' && request.identity !== undefined) issue(context, 'identity', 'Only a database has an identity its describe read.')
      if (request.agentObjectId !== undefined && request.target.kind !== 'agentAlert' && request.target.kind !== 'agentOperator') issue(context, 'agentObjectId', 'Only an alert or an operator has an Agent object id.')
      if (request.reassignTo !== undefined && (request.target.kind !== 'agentOperator' || request.reassignTo === request.target.name)) issue(context, 'reassignTo', 'An operator\'s notifications move to another operator.')
      break
    case 'properties': {
      const count = plannedStatements(request.changes)
      if (count === 0) issue(context, 'changes', 'There is nothing to change.')
      if (count > actionLimits.statements) issue(context, 'changes', 'Too many changes.')
      if (request.closeConnections && !exclusiveChange(request.changes)) issue(context, 'closeConnections', 'No change needs other connections closed.')
      break
    }
    case 'attach':
      for (const message of attachProblems(request.databases)) issue(context, 'databases', message)
      break
    case 'createLogin':
      createLoginIssues(request, context)
      break
    case 'loginProperties':
      loginPropertiesIssues(request, context)
      break
    case 'tableProperties':
      tablePropertiesIssues(request, context)
      break
    case 'agentProperties':
      for (const problem of agentPropertiesProblems(request)) issue(context, 'agentProperties', problem)
      break
    case 'agentJob':
      for (const problem of agentJobSaveProblems(request.agentJob, newJob)) issue(context, 'agentJob', problem)
      break
    case 'agentAlert':
      for (const problem of agentAlertSaveProblems(request.agentAlert, newAgentObject)) issue(context, 'agentAlert', problem)
      break
    case 'agentOperator':
      for (const problem of agentOperatorSaveProblems(request.agentOperator, newAgentObject)) issue(context, 'agentOperator', problem)
      break
    case 'agentSchedule':
      for (const problem of scheduleSaveProblems(request.agentSchedule)) issue(context, 'agentSchedule', problem)
      break
    case 'agentProxy':
      for (const problem of agentProxySaveProblems(request.agentProxy, newProxy)) issue(context, 'agentProxy', problem)
      break
    case 'credential':
      for (const problem of credentialSaveProblems(request.credential, newCredential)) issue(context, 'credential', problem)
      break
  }
}) satisfies z.ZodType<ActionRequest>
/** actions.execute: the same requests, a restore (critic A17: it runs from D1f, with the menu items that open it), or a file restore (D1g), with
 *  the secrets each needs and no others: New Login's password exactly for a SQL Server login (blank only with the password policy on, which
 *  lets the server decide), and none for a Windows login; and a login's Delete must name the login Delete Object read (`loginIdentity`),
 *  which binds DROP LOGIN and every DROP USER to that principal (Script runs nothing and may leave it out). C# Validate refuses the same. */
export const actionExecuteRequestSchema = z.union([actionRequestSchema, restoreRequestSchema, restoreFilesRequestSchema, agentServiceRequestSchema, deleteJobHistoryRequestSchema, addRecommendedAlertsRequestSchema, notifyOperatorRequestSchema, changeJobOwnerRequestSchema, changeJobCategoryRequestSchema, recycleAgentErrorLogRequestSchema, recycleServerErrorLogRequestSchema, queryStorePlanActionRequestSchema]).superRefine((request, context) => {
  // The Log File Viewer's Delete History (AG-5a), Add recommended alerts, Send test e-mail (AG-7), Recycle and Query Store plan actions check themselves.
  if (request.action === 'deleteJobHistory' || request.action === 'addRecommendedAlerts' || request.action === 'notifyOperator' || request.action === 'recycleAgentErrorLog' || request.action === 'recycleServerErrorLog' || request.action === 'queryStoreForcePlan' || request.action === 'queryStoreUnforcePlan' || request.action === 'queryStoreRemovePlan') return
  // Job Activity Monitor's Change owner (AG-3b) checks itself: its schema requires the job's identity.
  if (request.action === 'changeJobOwner' || request.action === 'changeJobCategory') return
  // An existing alert's or operator's Save and Delete name the one its describe read (Script runs nothing and may leave it out).
  if ((request.action === 'agentAlert' || request.action === 'agentOperator' || request.action === 'delete') && (request.target.kind === 'agentAlert' || request.target.kind === 'agentOperator')
    && (request as { agentObjectId?: number }).agentObjectId === undefined) issue(context, 'agentObjectId', 'Saving or deleting an alert or operator needs the id it read.')
  if (request.action === 'delete' && request.target.kind === 'login' && request.loginIdentity === undefined) issue(context, 'loginIdentity', "A login's Delete needs the identity of the login it read.")
  // Every job verb names the job it read (AG-2's identity guard); Script runs nothing and may leave it out.
  if (request.target.kind === 'agentJob' && (request as { agentIdentity?: AgentIdentity }).agentIdentity === undefined) issue(context, 'agentIdentity', "A job's verb needs the identity of the job it read.")
  // A proxy's Save and Delete name the proxy they read (AG-8b); Rename from the tree knows only the name, which the batch resolves.
  if (request.target.kind === 'agentProxy' && (request.action === 'agentProxy' || request.action === 'delete') && (request as { proxyId?: number }).proxyId === undefined) issue(context, 'proxyId', "A proxy's save and delete need the id of the proxy they read.")
  // The secret goes exactly with a credential it creates or alters, and only on actions.execute.
  if (request.action === 'agentProxy') { if ((request.secrets !== undefined) !== agentProxySaveSendsSecret(request.agentProxy)) issue(context, 'secrets', 'The secret goes exactly with a new credential.'); return }
  if (request.action === 'credential') { if (request.secrets === undefined) issue(context, 'secrets', 'A credential is saved with its secret.'); return }
  if (request.action === 'loginProperties') {
    // A new password exactly when the changes set one, never blank (blank keeps the current one); the old one exactly with Specify old password.
    const password = request.loginChanges.password
    if (request.loginIdentity === undefined) issue(context, 'loginIdentity', "Login Properties needs the identity of the login it read.")
    if (password ? !request.secrets?.password : request.secrets !== undefined) issue(context, 'secrets', 'The new password goes exactly with a password change.')
    if (password && (password.oldPassword ? request.secrets?.oldPassword === undefined : request.secrets?.oldPassword !== undefined)) issue(context, 'secrets', 'The old password goes exactly with Specify old password.')
    return
  }
  if (request.action !== 'createLogin') return
  if (request.login.auth === 'sql' && request.secrets?.password === undefined) issue(context, 'secrets', 'A SQL Server login needs a password.')
  if (request.login.auth !== 'sql' && request.secrets !== undefined) issue(context, 'secrets', 'Only a SQL Server login takes a password.')
  if (request.login.auth === 'sql' && request.secrets?.password === '' && !request.login.checkPolicy) issue(context, 'secrets', 'A blank password needs Enforce password policy.')
}) satisfies z.ZodType<ActionExecuteRequest>
/** actions.script: the same requests, never with `secrets` (critic A3). Script never needs a password, so none crosses for it
 *  even once an action (New Login) accepts one on actions.execute; C# Validate refuses Secrets on every script too. */
export const actionScriptRequestSchema = z.custom<unknown>(value => !(typeof value === 'object' && value !== null && Object.hasOwn(value, 'secrets')), 'Script never carries secrets.')
  .pipe(z.union([actionRequestSchema, restoreRequestSchema, restoreFilesRequestSchema, addRecommendedAlertsRequestSchema, queryStorePlanActionRequestSchema]))

/** The bounds of a step (C#: ActionSteps.Bound clips to them). */
export const actionStepSchema = z.object({
  status: z.enum(actionStepStatuses), title: z.string().max(loginLimits.stepTitle), message: z.string().max(actionLimits.messageChars).optional(),
  detail: z.string().max(loginLimits.stepDetail).optional(), compensates: z.boolean().optional(), progress: z.number().int().min(0).max(100).optional()
}).strict() satisfies z.ZodType<ActionStep>
const actionErrorSchema = z.object({ code: z.enum(actionErrorCodes), message: z.string().max(actionLimits.messageChars), retryable: z.boolean(), column: z.number().int().min(0).max(designerLimits.columns - 1).optional(),
  field: z.enum(actionErrorFields as [ActionErrorField, ...ActionErrorField[]]).optional() }).strict() satisfies z.ZodType<ActionError>
const fileRefSchema = z.object({
  fileId: z.number().int().min(1).max(32_767), name: z.string().max(128), type: z.enum(['rows', 'log', 'filestream']), path: z.string().max(actionLimits.filePath)
}).strict() satisfies z.ZodType<DatabaseFileRef>
/** The most steps a reply lists: one per planned statement (a restore plans one per backup set), the commit, and compensation and cleanup steps. */
export const actionStepLimit = Math.max(actionLimits.statements, restoreLimits.planSets) + 8
/** actions.execute's answer, which main checks before the renderer sees it: at most actionStepLimit steps; bounded messages; Detach's files kept. */
export const actionExecuteResultSchema = z.object({
  steps: z.array(actionStepSchema).max(actionStepLimit), messages: z.array(z.string().max(actionLimits.infoMessageChars)).max(actionLimits.infoMessages),
  elapsedMs: z.number().int().min(0), error: actionErrorSchema.optional(), filesKept: z.array(fileRefSchema).max(actionLimits.detachFiles).optional(),
  restored: z.union([
    z.object({ state: z.number().int().min(0).max(255), userAccess: z.number().int().min(0).max(255), filesRestoring: z.array(z.string().max(128)).max(restoredFilesLimit).optional() }).strict(),
    z.object({ absent: z.literal(true), filesLeft: z.array(z.string().max(actionLimits.serverPath)).max(restoredFilesLimit).optional(), filesUnknown: z.literal(true).optional() }).strict()
  ]).optional(), identity: identitySchema.optional(), sessions: z.number().int().min(0).max(1_000_000).optional(), agentService: z.enum(agentServiceStates).optional(),
  bindingChanges: z.array(backendConnectionBindingChangeSchema).max(256).optional(), bindingChangesComplete: z.boolean().optional()
}).strict().refine(value => (value.bindingChanges === undefined) === (value.bindingChangesComplete === undefined), 'Binding receipts require their completion flag.')
  .refine(value => !value.bindingChanges || new Set(value.bindingChanges.map(change => change.connectionId)).size === value.bindingChanges.length, 'A binding receipt lists each connection once.') satisfies z.ZodType<ActionExecuteResult>

/** The index a step takes in the reply, or the percent a long step reports. */
const stepIndex = z.number().int().min(0).max(actionStepLimit - 1)
const percent = z.number().int().min(0).max(100)
/** An actions.execute EVENT body (D1c): a long step's progress from SQL Server's STATS messages, droppable, the latest wins. Main
 *  drops the request's other EVENTs (the body is not one of these) without failing the request. */
export const actionProgressEventSchema = z.object({ type: z.literal('action.progress'), step: stepIndex, percent }).strict()
export type ActionProgressEvent = z.infer<typeof actionProgressEventSchema>
/** What main pushes on `varia:actions-progress` to the window that sent the request, at most actionLimits.progressPerSecond a second
 *  per request: the request's id, the step's index in its reply, and the percent. */
export interface ActionProgress { readonly requestId: string; readonly step: number; readonly percent: number }
export const actionProgressSchema = z.object({ requestId: z.uuid(), step: stepIndex, percent }).strict() satisfies z.ZodType<ActionProgress>

export const actionCancelSchema = z.object({
  requestIds: z.array(z.uuid()).min(1).max(actionLimits.cancelIds).refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict() satisfies z.ZodType<ActionCancelRequest>
