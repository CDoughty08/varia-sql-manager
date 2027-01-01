import { actionLimits, dialogSpecs, dialogTitle, isCreateAction, isKindDialogAction, isModalDialog, isServerAction, objectActionSpecs, unknownOutcomeMessage, type ModalDialogId, type ObjectActionSpec, type PageId } from '../../../shared/actions/catalog.ts'
import { noScriptNotice } from '../../../shared/actions/database.ts'
import { checkNamesText, loginDatabaseRolesDescribe, loginLimits, newLoginMessages, windowsLoginName, windowsPrincipalDescribe, type LoginDatabaseRoles, type NewLoginModel, type WindowsPrincipal } from '../../../shared/actions/logins.ts'
import { actionPrompts, promptTabFacts } from '../../../shared/actions/prompts.ts'
import { loginEffectiveDescribe, securableKey, type EffectivePermissions, type SecurableRef } from '../../../shared/actions/securables.ts'
import type { ActionDescribeRequest, ActionDescribeResult, ActionError, ActionExecuteResult, ActionRequest, ActionStep, DatabaseFileRef, DatabaseStateModel, DeleteTarget } from '../../../shared/actions/schema.ts'
import { agentBinding, type AgentJobStarts } from '../agent/AgentJobStarts'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { FolderId } from '../../../shared/explorer/catalog.ts'
import type { ExplorerNodeRef, ObjectRef } from '../../../shared/explorer/refs.ts'
import type { LongRunKind } from '../../../shared/long-runs.ts'
import { wellFormed } from '../../../shared/ssis/schema.ts'
import type { ScriptDestination } from '../../../shared/scripting/catalog.ts'
import { otherLoginConnections } from '../actions/ObjectActionService'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { ExplorerMenuNode } from '../menus/targets'
import { clipboardNotice, deliverScript, type DeliverScriptDeps } from '../scripting/deliver'
import { scriptFileName, scriptObjectLabel } from '../scripting/ScriptingService'
import type { LiveConnection } from '../services/connections'
import { isLiveConnection } from '../services/connection-availability'
import type { ServerFilePick } from '../server-files/ServerFilePickerService'
import { filePathsText } from './database-gone'
import type { PlannedStep } from './planned-steps'
import { definitionOf, type BuiltRequest, type DialogConfirmation, type DialogContext, type DialogDraft, type DialogEffects, type DialogModel, type DialogProblem } from './definitions'
import { emptySecrets, mappable, type NewLoginDraft, type SecretState } from './new-login'

/**
 * loading → ready, or loadFailed; OK → (confirming →) executing → closed (`succeeded` for a dialog that stays open on its
 * steps), or failed (or stopped); a lost server → disconnected. Check Again reads the object again (`loading` with the model kept).
 */
export type DialogPhase = 'loading' | 'ready' | 'loadFailed' | 'confirming' | 'scripting' | 'executing' | 'succeeded' | 'failed' | 'stopped' | 'disconnected'
export interface OpenObjectDialog {
  /** Changes with every dialog, so the frame remounts. */
  readonly id: number
  readonly dialog: ModalDialogId
  readonly connectionId: string
  /** The server it was opened on, which a new connection to it keeps: a dialog that resumes follows it (definition.resume). */
  readonly targetId?: string
  /** The tree node it was opened for, which focus returns to. */
  readonly nodeId: number
  /** It was opened on a folder (Databases › Attach…): the folder is its listing, and `target` is the folder's server. */
  readonly folder?: boolean
  readonly target: ObjectRef
  /** The object as Object Explorer shows it. */
  readonly label: string
  /** The title bar: "Delete Object", "Database Properties - AppData". */
  readonly title: string
  /** The Connection box: the server as connected to and the login. */
  readonly server: string
  readonly login?: string
  readonly page: PageId
  readonly phase: DialogPhase
  readonly model?: DialogModel
  readonly draft?: DialogDraft
  readonly error?: ActionError
  /** The id of the field `error` is about, when it is the draft's own problem: the field takes focus and is marked. */
  readonly problemField?: string
  /** What said that whether an OK completed is unknown (a lost server or backend, a Stop not confirmed): what it did may be there, so it stays said, whatever `error` says since, until another OK runs a step. */
  readonly unknownOutcome?: ActionError
  /** A lost run invalidates the session list until the next successful describe, even through an OK retry. */
  readonly sessionsStale?: true
  /** Copy paths is independent of the result of a Detach, even when the clipboard is unavailable. */
  readonly copyError?: ActionError
  readonly copyNotice?: string
  /** Why the last Reconnect did not work, beside `error`, which keeps what the lost connection means for the dialog. */
  readonly reconnectError?: string
  /** What the lost server's own connection is doing while the dialog waits for it: connecting, however that began, or no longer listed. */
  readonly reconnection?: Reconnection
  readonly steps?: readonly ActionStep[]
  /** The steps the run in progress takes, until its reply's `steps` replace them (definition.plannedSteps). */
  readonly planned?: readonly PlannedStep[]
  /** An info line for the message bar (a script delivered, informational messages). */
  readonly notice?: string
  /** Delete Object on a database: Varia's query tabs whose session holds an open transaction there (A7), named as `promptTabFacts` bounds them. */
  readonly tabsWithTransactions?: readonly string[]
  readonly moreTabsWithTransactions?: number
  /** What the password fields hold (never their values), for dialogs with any (`definition.secrets`). */
  readonly secretState?: SecretState
  /** Why a window close, Disconnect or Restart was just refused while the dialog's long run runs: the dialog covers the banner. */
  readonly refusal?: string
  /** User Mapping's reads of the databases selected so far (`loadDatabaseRoles`), by database name. */
  readonly databaseRoles?: ReadonlyMap<string, DatabaseRolesLookup>
  /** Check Names' last answer (D2e, `checkNames`), for the name it checked: Select User or Group shows it while that name is typed. */
  readonly checkNames?: CheckNamesLookup
  /** Securables' Effective tab reads (Login Properties, `loadEffective`), by securableKey. */
  readonly effective?: ReadonlyMap<string, EffectiveLookup>
  /** Delete Object on a login: Varia's other connections that sign in as it (critic D4-3), by their labels. */
  readonly loginConnections?: readonly string[]
  /** Counts the times the secret slot was emptied while the dialog stayed open (`spentSecrets`): the password fields, which keep their
   *  text themselves, remount on it and come back empty. */
  readonly secretEpoch?: number
  /** How the last of a page's own runs apart from OK went (`runInline`: SQL Server Agent Properties' Delete old history now). */
  readonly inline?: InlineRun
}

/** The lost reply can arrive before the disconnect. A later, unrelated refusal keeps the old warning beside its own error. */
export function unknownRun({ phase, error, unknownOutcome }: Pick<OpenObjectDialog, 'phase' | 'error' | 'unknownOutcome'>): boolean {
  return !!unknownOutcome && (phase === 'disconnected' || ((phase === 'failed' || phase === 'stopped') && error === unknownOutcome))
}

/** A lost connection or unconfirmed run invalidates the old count until Check Again reads it afresh. */
export function staleSessions(open: Pick<OpenObjectDialog, 'phase' | 'sessionsStale'>): boolean {
  return open.phase === 'disconnected' || !!open.sessionsStale
}

/** A page's own run apart from OK, once it answered: its informational messages, or why it failed. */
export type InlineRun = { readonly state: 'done'; readonly messages: readonly string[] } | { readonly state: 'failed'; readonly error: ActionError }
/** One database's roles, guest state and schemas, as User Mapping reads them when its row is selected. */
export type DatabaseRolesLookup = { readonly state: 'loading' } | { readonly state: 'ready'; readonly value: LoginDatabaseRoles } | { readonly state: 'failed'; readonly error: ActionError }
/** Check Names' answer for one typed name: checking, what xp_logininfo said, or why it could not say. */
export type CheckNamesLookup = { readonly name: string } & ({ readonly state: 'checking' } | { readonly state: 'ready'; readonly value: WindowsPrincipal } | { readonly state: 'failed'; readonly error: ActionError })
/** One securable's effective permissions for the login, as the Effective tab reads them when it shows that securable. */
export type EffectiveLookup = { readonly state: 'loading' } | { readonly state: 'ready'; readonly value: EffectivePermissions } | { readonly state: 'failed'; readonly error: ActionError }
/**
 * A database an action removed (D3 §8): the server as connected to, so its Properties documents can say where it was. A
 * detached one (D3b) carries the files it left on the server (`filesKept`, possibly none listed), which a deleted one never has.
 */
export interface DatabaseGone { readonly connectionId: string; readonly server: string; readonly database: string; readonly filesKept?: readonly DatabaseFileRef[] }
export type Reconnection = 'connecting' | 'gone'
export interface ObjectDialogSnapshot { readonly open?: OpenObjectDialog }
export interface ObjectDialogServiceOptions {
  readonly starts?: AgentJobStarts
  readonly api: Pick<VariaApi, 'describeObject' | 'scriptObjectAction' | 'executeObjectAction' | 'cancelObjectActions' | 'writeClipboardText' | 'confirmOpenConnections' | 'confirmAction'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly explorer: {
    listingFolderOf(nodeId: number): number | undefined
    reconcile(nodeId: number, options?: { readonly select?: ExplorerNodeRef }): void
    /** The tree's node for a server's folder, if it has been listed. */
    folderNode?(connectionId: string, owner: ObjectRef, folder: FolderId): number | undefined
    /** Prunes matching Object Explorer pins when an object is deleted or detached. */
    objectDeleted?(connectionId: string, target: ObjectRef): void
  }
  /** The server file picker a dialog's Add… and "…" buttons open (Attach Databases). */
  readonly serverFiles?: { pick(request: ServerFilePick): Promise<string | undefined> }
  /** The long-run registry: a dialog whose definition names a kind (Attach, New Login) registers its run while OK runs, so
   *  closing the window, disconnecting its server and Restart are refused meanwhile. */
  readonly longRuns?: { begin(run: { readonly kind: LongRunKind; readonly connectionId: string; readonly server: string; refused?(message: string): void }): Disposable }
  readonly documents: DeliverScriptDeps['documents']
  readonly files: DeliverScriptDeps['files']
  readonly focusEditor?: () => void
  /** A database a dialog took offline or brought online (DatabasePropertiesService follows it). */
  readonly databaseState?: (connectionId: string, database: string, offline: boolean) => void
  readonly newId?: () => string
  /** A success notice (Unlock Login's), as the object actions' toast; none without it. */
  readonly notify?: (message: string) => void
  /** Object Explorer's status samples the connection at once (ExplorerStatusService.refresh). */
  readonly refreshStatus?: (connectionId: string) => void
  /** Reconcile affected idle query tabs if the action could have closed connections. */
  readonly recheckSessions?: (connectionId: string, database: string, transactionTabs?: readonly string[]) => void
  /** An action removed a database: its Properties documents turn orphan and a toast counts the query windows that used it. */
  readonly databaseGone?: (gone: DatabaseGone) => void
  /** The names of the open query tabs among these ids (query session ids), in tab order: Delete Object names those its describe found
   *  holding an open transaction in the database (A7), whatever database each tab is in. */
  readonly tabNames?: (ids: readonly string[]) => readonly string[]
}

/** A password field of an object dialog. Their values live only in the service's secret slot, never in its snapshot. The old
 *  password is Login Properties' (Specify old password). */
export type SecretField = 'password' | 'confirm' | 'oldPassword'

export const dialogMessages = {
  /** A dialog on an object, which may change while its server is away, starts again; one that resumes keeps what was typed. */
  disconnected: 'The server was disconnected. Close this dialog, reconnect, and open it again.',
  resumable: (secrets: boolean) => `The server was disconnected. Reconnect to continue: what you entered is kept${secrets ? ', except passwords' : ''}.`,
  waitingForBackend: 'Waiting for the SQL backend to restart…',
  reconnecting: 'Reconnecting…',
  cannotReconnect: 'This server cannot be reconnected from here. Close this dialog and connect again.',
  resumed: 'Reconnected. What you entered was kept.',
  resumedSecrets: 'Reconnected. What you entered was kept, except the password: enter it again.',
  /** Stop, when the backend could not confirm in time that SQL Server ended the statement. */
  stopped: 'The action was stopped, but SQL Server did not confirm it in time, so whether it completed is unknown. Refresh Object Explorer to check.',
  busy: 'Wait for the action to finish, or stop it first.'
} as const
/** Draft members that say which row a page shows, which is no edit. */
const selectionKeys: ReadonlySet<string> = new Set(['selected', 'selectedFile', 'securable', 'mappingDatabase'])
const error = (code: ActionError['code'], message: string): ActionError => ({ code, message, retryable: true })

/**
 * The modal object dialogs (SSMS's Delete Object; Database Properties is a document, DatabasePropertiesService): at most one open. Opening describes the
 * object in the backend; OK builds the definition's request and executes it, closing on success; the Script button
 * scripts the same request to a new query, a file or the clipboard and leaves the dialog open, as SSMS does. Stop
 * cancels a running action in SQL Server. Failures are values in the snapshot; nothing throws into React.
 */
export class ObjectDialogService extends SnapshotStore<ObjectDialogSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly unsubscribe: () => void
  private dialogs = 0
  /** The request in flight (describe, script or execute), so Stop and a disconnect can cancel it. */
  private request?: { readonly id: string; readonly dialog: number }
  /** User Mapping's read in flight, apart from `request`: OK and Script run while it reads, and Stop never cancels it. */
  private lookup?: { readonly id: string; readonly dialog: number; readonly database: string }
  /** Check Names' read in flight (D2e), apart from both: a new check cancels it. */
  private check?: { readonly id: string; readonly dialog: number }
  /** The latest read after a page's own run (readAgain); an earlier one's answer is stale. */
  private reread?: string
  /** The Effective tab's read in flight, apart from both: it never waits for User Mapping's, nor cancels it. */
  private effectiveLookup?: { readonly id: string; readonly dialog: number; readonly key: string }
  /** A page's own describes (Attach's Add, a path check), which Close and a disconnect cancel. */
  private readonly extra = new Set<string>()
  private disposed = false
  /** The open dialog's password fields (New Login's Password and Confirm password): never published, cleared when the dialog
   *  closes, opens anew, succeeds or loses its server, and on dispose. Only ok() reads them. */
  private readonly secrets = new Map<SecretField, string>()
  /** The error showProblem put up, so an edit that resolves it can take it down. */
  private problem?: ActionError
  /** The lost connection took a typed password with it, which the resumed dialog asks for again. */
  private secretsLost = false
  /** The tree node the open dialog was opened for, which a hand-off (Unlock's Set a new password…) opens the next dialog on. */
  private node?: ExplorerMenuNode
  private startBinding?: ReturnType<typeof agentBinding>
  /** What a hand-off sets over the next dialog's first draft (Login Properties: Login is locked out cleared), by that dialog's id. */
  private patch?: { readonly dialog: number; readonly value: Readonly<Record<string, unknown>> }

  constructor(private readonly options: ObjectDialogServiceOptions) {
    super({})
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.unsubscribe = options.connections.subscribe(() => { try { this.connectionsChanged() } catch (failure) { onUnexpectedError(failure) } })
  }

  get current(): OpenObjectDialog | undefined { return this.getSnapshot().open }

  /** Opens `dialog` for an Object Explorer node and describes it; refused while another dialog is open. A folder's action
   *  (Attach) opens on its folder, with the folder's server as the target. `patch` goes over its first draft (a hand-off's). */
  open(dialog: ModalDialogId, node: ExplorerMenuNode, patch?: Readonly<Record<string, unknown>>): void {
    if (this.disposed) return
    if (!isModalDialog(dialog)) throw new Error('That dialog opens as a document.')
    if (this.current) throw new Error('Close the open dialog first.')
    const definition = definitionOf(dialog)
    // A folder's action (Attach) opens on its folder and targets the folder's server; a create action (New Login) names its own
    // target; any other acts on its node's object.
    const action = dialogSpecs[dialog].action
    const folder = isServerAction(action) || isCreateAction(action) || isKindDialogAction(action) ? undefined : objectActionSpecs[action].folder
    const target = definition.targetOf ? definition.targetOf(node)
      : node.ref.type === 'object' ? (folder ? undefined : node.ref.object) : folder && node.ref.folder === folder ? node.ref.owner : undefined
    const connection = this.options.connections.getSnapshot().find(item => item.id === node.connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
    if (!target || !connection) throw new Error('Connect to the server first.')
    const label = folder ? connection.server : scriptObjectLabel(target)
    const open: OpenObjectDialog = {
      id: ++this.dialogs, dialog, connectionId: node.connectionId, ...connection.targetId ? { targetId: connection.targetId } : {}, nodeId: node.id, ...folder ? { folder: true } : {}, target, label, title: dialogTitle(dialog, label), server: connection.server,
      ...(connection.login ? { login: connection.login } : {}), page: dialogSpecs[dialog].pages[0].id, phase: 'loading', ...(definition.secrets ? { secretState: emptySecrets } : {})
    }
    this.secrets.clear()
    this.secretsLost = false
    this.node = node
    this.startBinding = dialog === 'startJobAtStep' ? agentBinding(this.options.connections, node.connectionId) : undefined
    this.patch = patch ? { dialog: open.id, value: patch } : undefined
    this.publish({ open })
    void this.describe(open)
  }
  setPage(page: PageId): void {
    const open = this.current
    if (open && dialogSpecs[open.dialog].pages.some(item => item.id === page)) this.update(open, { page })
  }
  /** Changes the draft, from a patch or from the draft as it is now (a page's async step, Attach's Add, reads the latest). */
  updateDraft(patch: Partial<DialogDraft> | ((draft: DialogDraft) => Partial<DialogDraft>)): void {
    const open = this.current
    if (!open?.draft || open.phase === 'executing' || open.phase === 'disconnected' || open.phase === 'succeeded') return
    const draft = open.draft as unknown as Readonly<Record<string, unknown>>, changes = (typeof patch === 'function' ? patch(open.draft) : patch) as Readonly<Record<string, unknown>>
    // What the notice said was about the draft before this edit (a script with nothing in it, the entries a reconnection kept).
    const edited = Object.keys(changes).some(key => !selectionKeys.has(key) && changes[key] !== draft[key])
    this.update(open, { draft: { ...draft, ...changes } as unknown as DialogDraft, ...edited ? { notice: undefined } : {} })
    this.recheckProblem()
  }
  /** Why OK cannot run now with the dialog's draft (its definition's `blocked`: Attach's missing data file, Take Offline's
   *  sessions), beside OK, which it disables; none once the dialog cannot run anything. */
  blockedReason(open: OpenObjectDialog | undefined = this.current): string | undefined {
    return open?.model && open.draft && open.phase !== 'succeeded' && open.phase !== 'loadFailed' && open.phase !== 'disconnected' ? definitionOf(open.dialog).blocked?.(open.model, open.draft, staleSessions(open)) : undefined
  }
  /** Check Again: reads the object again, keeping the draft, as SSMS counts connections when its dialog opens. */
  reload(): void {
    const open = this.current
    if (!open || !open.model || (open.phase !== 'ready' && open.phase !== 'failed' && open.phase !== 'stopped')) return
    this.update(open, { phase: 'loading', error: undefined, notice: undefined })
    void this.describe(open)
  }
  /** A password field changed: its value goes to the secret slot, and the snapshot learns only whether it is empty, matches its
   *  confirmation and is well formed. Ignored while OK runs, after the server is lost, or in a dialog without password fields. */
  setSecret(field: SecretField, value: string): void {
    const open = this.current
    if (!open?.secretState || open.phase === 'executing' || open.phase === 'disconnected') return
    if (value) this.secrets.set(field, value)
    else this.secrets.delete(field)
    if (value && field === 'password') this.secretsLost = false
    if (open.notice !== undefined) this.update(open, { notice: undefined })
    const password = this.secrets.get('password') ?? ''
    const secretState: SecretState = {
      password: password ? 'set' : 'empty', matches: password === (this.secrets.get('confirm') ?? ''), wellFormed: wellFormed(password), tooLong: password.length > loginLimits.password
    }
    const current = open.secretState
    if (current.password !== secretState.password || current.matches !== secretState.matches || current.wellFormed !== secretState.wellFormed || current.tooLong !== secretState.tooLong) this.update(open, { secretState })
    this.recheckProblem()
  }
  /**
   * User Mapping selected a database: reads its roles, whether guest can connect and its schemas, once per dialog (again after a
   * failure), as SSMS's InitializeRoleMembership does when a row is selected. A read still running for another database is
   * cancelled and forgotten, so moving through the grid never queues reads behind the read gates.
   */
  loadDatabaseRoles(database: string): void {
    const open = this.current
    if (!open?.model || open.phase === 'loadFailed' || open.phase === 'disconnected' || !dialogSpecs[open.dialog].pages.some(page => page.id === 'userMapping')) return
    // A database that cannot be mapped (offline, or closed to this login) is not read: its page says why instead.
    const listed = (open.model as NewLoginModel).databases.find(item => item.name === database)
    if (listed && !mappable(listed)) return
    const known = open.databaseRoles?.get(database)
    if (known && known.state !== 'failed') return
    const stale = this.lookup
    let lookups = new Map(open.databaseRoles ?? [])
    if (stale) {
      this.lookup = undefined
      this.cancel([stale.id])
      if (stale.dialog === open.id) lookups.delete(stale.database)
    }
    const requestId = this.newId()
    this.lookup = { id: requestId, dialog: open.id, database }
    lookups = lookups.set(database, { state: 'loading' })
    this.update(open, { databaseRoles: lookups })
    void this.readDatabaseRoles(open, database, requestId)
  }
  /** Reads one database for User Mapping; Login Properties' read names its login, whose user and roles there it reads too, and the
   *  definition takes them into its model and draft (`lookedUp`). */
  private async readDatabaseRoles(open: OpenObjectDialog, database: string, requestId: string): Promise<void> {
    const definition = definitionOf(open.dialog), login = definition.rolesLogin?.(open.target)
    const result = await this.call(() => this.options.api.describeObject({
      connectionId: open.connectionId, requestId, dialog: loginDatabaseRolesDescribe, target: { kind: 'database', name: database }, ...(login !== undefined ? { login } : {})
    }))
    if (this.lookup?.id !== requestId) return
    this.lookup = undefined
    const current = this.current
    if (this.disposed || current?.id !== open.id || current.phase === 'disconnected') return
    const value = result.ok ? result.value.loginDatabaseRoles : undefined
    const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error ?? (value ? undefined : error('NOT_FOUND', 'The database could not be read.'))
    const looked = !failure && value && current.model && current.draft && definition.lookedUp ? definition.lookedUp(current.model, current.draft, database, value) : undefined
    this.update(current, {
      databaseRoles: new Map(current.databaseRoles ?? []).set(database, failure || !value ? { state: 'failed', error: failure! } : { state: 'ready', value }),
      ...(looked ? { model: looked.model, draft: looked.draft } : {})
    })
  }
  /** Cancels the dialog's reads apart from its request: User Mapping's, Check Names' and the Effective tab's. */
  private cancelLookup(): void {
    if (this.lookup) this.cancel([this.lookup.id])
    this.lookup = undefined
    if (this.check) this.cancel([this.check.id])
    this.check = undefined
    if (this.effectiveLookup) this.cancel([this.effectiveLookup.id])
    this.effectiveLookup = undefined
  }

  /**
   * Check Names (D2e, Select User or Group): asks the server about a Windows account through xp_logininfo (the windowsPrincipal
   * describe), as CREATE LOGIN … FROM WINDOWS resolves it. A name that is not DOMAIN\name is refused here without a request; a check
   * still running is cancelled. Only New Login's open, ready dialog checks.
   */
  checkNames(name: string): void {
    const open = this.current
    if (!open?.model || open.dialog !== 'newLogin' || open.phase === 'loading' || open.phase === 'loadFailed' || open.phase === 'disconnected' || open.phase === 'executing') return
    if (this.check) { this.cancel([this.check.id]); this.check = undefined }
    if (!windowsLoginName.test(name) || name.length > actionLimits.newName) { this.update(open, { checkNames: { name, state: 'failed', error: error('NOT_SUPPORTED', newLoginMessages.windowsName) } }); return }
    const requestId = this.newId()
    this.check = { id: requestId, dialog: open.id }
    this.update(open, { checkNames: { name, state: 'checking' } })
    void (async () => {
      const result = await this.call(() => this.options.api.describeObject({ connectionId: open.connectionId, requestId, dialog: windowsPrincipalDescribe, target: { kind: 'login', name } }))
      if (this.check?.id !== requestId) return
      this.check = undefined
      const current = this.current
      if (this.disposed || current?.id !== open.id || current.phase === 'disconnected') return
      const value = result.ok ? result.value.windowsPrincipal : undefined
      const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error ?? (value ? undefined : error('NOT_FOUND', checkNamesText.notFound))
      this.update(current, { checkNames: failure || !value ? { name, state: 'failed', error: failure! } : { name, state: 'ready', value } })
    })().catch(onUnexpectedError)
  }

  /**
   * Securables' Effective tab shows a securable (Login Properties only): reads what the login may do there, as the login, once per
   * dialog (again after a failure, and after a partial run's reload, which forgets them all). A read still running for another
   * securable is cancelled and forgotten, so moving through the grid never queues reads.
   */
  loadEffective(securable: SecurableRef): void {
    const open = this.current
    if (open?.dialog !== 'loginProperties' || !open.model || open.phase === 'loadFailed' || open.phase === 'disconnected' || open.target.name === undefined) return
    const key = securableKey(securable), known = open.effective?.get(key)
    if (known && known.state !== 'failed') return
    const stale = this.effectiveLookup
    let lookups = new Map(open.effective ?? [])
    if (stale) {
      this.effectiveLookup = undefined
      this.cancel([stale.id])
      if (stale.dialog === open.id) lookups.delete(stale.key)
    }
    const requestId = this.newId()
    this.effectiveLookup = { id: requestId, dialog: open.id, key }
    lookups = lookups.set(key, { state: 'loading' })
    this.update(open, { effective: lookups })
    void this.readEffective(open, securable, key, requestId)
  }
  private async readEffective(open: OpenObjectDialog, securable: SecurableRef, key: string, requestId: string): Promise<void> {
    const result = await this.call(() => this.options.api.describeObject({
      connectionId: open.connectionId, requestId, dialog: loginEffectiveDescribe, target: open.target, securable: securable.type === 'server' ? { type: 'server' } : { type: securable.type, name: securable.name! }
    }))
    if (this.effectiveLookup?.id !== requestId) return
    this.effectiveLookup = undefined
    const current = this.current
    if (this.disposed || current?.id !== open.id || current.phase === 'disconnected') return
    const value = result.ok ? result.value.effectivePermissions : undefined
    const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error ?? (value ? undefined : error('NOT_FOUND', 'The effective permissions could not be read.'))
    this.update(current, { effective: new Map(current.effective ?? []).set(key, failure || !value ? { state: 'failed', error: failure! } : { state: 'ready', value }) })
  }

  /** The server file picker for the open dialog's server (Attach's Add… and "…"): the chosen path, or undefined. */
  async pickServerFile(request: Omit<ServerFilePick, 'connectionId'>): Promise<string | undefined> {
    const open = this.current
    if (!open || !this.options.serverFiles || open.phase === 'executing' || open.phase === 'disconnected') return undefined
    const path = await this.options.serverFiles.pick({ ...request, connectionId: open.connectionId })
    return this.current?.id === open.id && this.current.phase !== 'disconnected' ? path : undefined
  }

  /**
   * A describe beyond the dialog's first, for its page (Attach's Add reads one .mdf; a typed path is checked with the server
   * file picker's `exists`): on the dialog's server and target. Its answer, or undefined when the dialog closed or its server
   * went meanwhile; Close and a disconnect cancel it in the backend.
   */
  async describeMore(request: Pick<ActionDescribeRequest, 'attach' | 'files'> & { readonly dialog?: ActionDescribeRequest['dialog'] }): Promise<ApiResult<ActionDescribeResult> | undefined> {
    const open = this.current
    if (!open || this.disposed || open.phase === 'disconnected') return undefined
    const requestId = this.newId()
    this.extra.add(requestId)
    const result = await this.call(() => this.options.api.describeObject({ connectionId: open.connectionId, requestId, dialog: request.dialog ?? open.dialog, target: open.target,
      ...request.attach ? { attach: request.attach } : {}, ...request.files ? { files: request.files } : {} }))
    // A disconnect cancelled it: its answer is about the lost connection, even once the dialog has resumed on another.
    const wanted = this.extra.delete(requestId)
    const current = this.current
    return wanted && !this.disposed && current?.id === open.id && current.phase !== 'disconnected' ? result : undefined
  }
  /** For tests: whether the secret slot holds a value, which only an open dialog's password fields put there. */
  get holdsSecrets(): boolean { return this.secrets.size > 0 }

  /** The Script button: the action's script to `destination`; the dialog stays open. */
  async script(destination: ScriptDestination): Promise<void> {
    const open = this.current
    if (!open || !open.model || !open.draft || (open.phase !== 'ready' && open.phase !== 'failed' && open.phase !== 'stopped')) return
    const definition = definitionOf(open.dialog)
    // A dialog that runs no T-SQL has nothing to script (SQL Server Agent's service).
    if (definition.noScript) return
    const built = definition.request(open.target, open.model, open.draft, open.secretState ?? emptySecrets)
    // As SSMS says when nothing changed in a properties dialog.
    if (!built) { this.update(open, { error: undefined, notice: noScriptNotice }); return }
    if ('problem' in built) { this.showProblem(open, built); return }
    const requestId = this.begin(open)
    this.update(open, { phase: 'scripting', error: undefined, notice: undefined })
    const result = await this.call(() => this.options.api.scriptObjectAction({ ...built, connectionId: open.connectionId, requestId } as ActionRequest))
    if (!this.end(open, requestId)) return
    const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error
    if (failure || !result.ok || result.value.text === undefined) { this.update(open, { phase: 'ready', error: failure ?? error('SQL_ERROR', 'No script was produced.') }); return }
    try {
      const notice = await deliverScript({ destination, text: result.value.text, database: result.value.database, connectionId: open.connectionId, fileName: definition.fileName?.(open.draft) ?? scriptFileName(open.target) }, this.options)
      if (this.disposed || this.current?.id !== open.id || this.current.phase !== 'scripting') return
      this.update(open, { phase: 'ready', ...(notice ? { notice } : {}) })
    } catch (failure) {
      if (this.disposed || this.current?.id !== open.id || this.current.phase !== 'scripting') return
      this.update(open, { phase: 'ready', error: error('SQL_ERROR', failure instanceof Error ? failure.message : 'The script could not be delivered.') })
    }
  }

  /** OK: nothing to do closes; otherwise the action runs, and success closes and runs the definition's afterSuccess. */
  async ok(): Promise<void> {
    const open = this.current
    if (!open || open.phase === 'executing' || open.phase === 'scripting' || open.phase === 'loading' || open.phase === 'confirming') return
    // Closing would lose what was typed: Reconnect is the way on, and Close the way out.
    if (open.phase === 'disconnected' && this.resumes(open)) return
    if (open.phase === 'disconnected' || open.phase === 'loadFailed' || open.phase === 'succeeded' || !open.model || !open.draft) { this.close(); return }
    const definition = definitionOf(open.dialog)
    // A read-only dialog (definition.readOnly) has only Close.
    if (definition.readOnly?.(open.model)) { this.close(); return }
    // A hand-off (Unlock's Set a new password…) runs nothing here: unless OK is blocked, this dialog closes and the next one opens.
    const handOff = definition.handOff?.(open.model, open.draft)
    if (handOff) { if (!this.blockedReason(open)) this.handOver(handOff); return }
    let built = definition.request(open.target, open.model, open.draft, open.secretState ?? emptySecrets)
    if (!built) { this.close(); return }
    // A draft's own problem (Attach: a data file not found) shows in the message bar; a definition's other reasons (Take Offline:
    // sessions still connected) keep OK disabled with the reason beside it, so Enter does nothing either.
    if ('problem' in built) { this.showProblem(open, built); return }
    if (this.blockedReason(open)) return
    const context = this.context(open)
    const confirmation = definition.confirm?.(open.model, built, context)
    if (confirmation) {
      // Main's message box; a failure or a dialog that closed meanwhile counts as No, and No sends nothing.
      this.update(open, { phase: 'confirming', error: undefined, notice: undefined })
      const answer = await this.confirmed(confirmation)
      // Cancel, a lost server or a disposed service while the box was up: nothing runs.
      if (this.disposed || this.current?.id !== open.id || this.current.phase !== 'confirming') return
      if (!answer) { this.update(open, { phase: 'ready' }); return }
      if (confirmation === 'openConnections') built = definition.withConfirmation?.(built, confirmation) ?? built
    }
    const requestId = this.begin(open)
    this.update(open, { phase: 'executing', error: undefined, unknownOutcome: undefined, notice: undefined, steps: undefined, planned: definition.plannedSteps?.(built, open.model) })
    const sent: BuiltRequest = built, draft = open.draft
    // A long run (Attach, New Login): closing the window, disconnecting its server and Restart are refused until it ends, and
    // the dialog, which covers the command banner, says so.
    const run = definition.longRun ? this.options.longRuns?.begin({ kind: definition.longRun, connectionId: open.connectionId, server: open.server, refused: refusal => this.update(open, { refusal }) }) : undefined
    let result: ApiResult<ActionExecuteResult>
    try {
      // The passwords join only this request, read from the slot as it is sent; the request object is not kept.
      const attach = !!definition.secrets?.(draft, sent), old = attach && !!definition.oldPassword?.(sent)
      const request = {
        ...sent, ...(attach ? { secrets: { password: this.secrets.get('password') ?? '', ...(old ? { oldPassword: this.secrets.get('oldPassword') ?? '' } : {}) } } : {}),
        connectionId: open.connectionId, requestId
      } as ActionRequest
      result = await this.call(() => request.action === 'startJob'
        ? this.options.starts?.start(request) ?? Promise.resolve({ ok: false as const, error: 'Agent starts are unavailable.' })
        : this.options.api.executeObjectAction(request))
    } finally { run?.dispose(); this.update(open, { refusal: undefined }) }
    if (!this.end(open, requestId)) return
    const value: ActionExecuteResult | undefined = result.ok ? result.value : undefined
    // A later step can fail after SQL Server has already closed connections.
    if (open.target.kind === 'database' && open.target.name !== undefined &&
      (('closeConnections' in sent && sent.closeConnections) || ('dropConnections' in sent && sent.dropConnections))) {
      const tabs = open.dialog === 'deleteObject' ? (open.model as DeleteTarget | undefined)?.transactionTabs : undefined
      try { this.options.recheckSessions?.(open.connectionId, open.target.name, tabs) } catch (failure) { onUnexpectedError(failure) }
    }
    let deletedNotified = false
    if (value && definition.removesDatabase?.(open.target, value.steps, !value.error) && open.target.name !== undefined) {
      const gone = { connectionId: open.connectionId, server: open.server, database: open.target.name, ...open.dialog === 'detachDatabase' ? { filesKept: value.filesKept ?? [] } : {} }
      try { this.options.databaseGone?.(gone) } catch (failure) { onUnexpectedError(failure) }
      try { this.options.explorer.objectDeleted?.(open.connectionId, open.target) } catch (failure) { onUnexpectedError(failure) }
      deletedNotified = true
    }
    if (value && !value.error) {
      if (!deletedNotified && open.dialog === 'deleteObject') {
        try { this.options.explorer.objectDeleted?.(open.connectionId, open.target) } catch (failure) { onUnexpectedError(failure) }
      }
      this.secrets.clear()
      this.cancelLookup()
      // SQL Server's informational messages (a database left SINGLE_USER) stay readable in a dialog that stays open.
      const agentModel = value.agentService && open.model && 'service' in open.model && 'state' in open.model ? { ...open.model, state: value.agentService } : undefined
      if (definition.keepOpen) this.update(open, { phase: 'succeeded', steps: value.steps, ...(agentModel ? { model: agentModel } : {}), ...(value.messages.length ? { notice: value.messages.join(' ') } : {}) })
      else { this.cancelExtra(); this.publish({}) }
      try { definition.afterSuccess(this.effectsOf(open), sent, { target: open.target, label: open.label }, open.model, context) } catch (failure) { onUnexpectedError(failure) }
      this.reconcileChanged(open, open.model, value.steps)
      return
    }
    // Steps that completed before a failure or Stop changed the object (a database dropped, then its history step
    // stopped), so the listing shows what is there now; so may a step Stop reached after SQL Server finished it (an attach). A
    // dialog that creates an object shows it where it is listed.
    const partial = !!value?.steps.some(step => step.status === 'done' || step.status === 'cancelled')
    if (partial) {
      const effects = this.effectsOf(open)
      try { if (definition.afterPartial) definition.afterPartial(effects, sent); else effects.refreshListing() } catch (failure) { onUnexpectedError(failure) }
      this.reconcileChanged(open, open.model, value!.steps)
    }
    // Completed steps that used the secret slot (Login Properties' password change): a retry must not send it again.
    const spent = partial ? this.spend(open, value!.steps) : undefined
    const withNote = (failure: ActionError): ActionError => spent ? { ...failure, message: failure.message + ' ' + spent.note } : failure
    // A reply without a step that ran (the server could not be reached, other actions kept it busy) says nothing about an earlier run
    // whose outcome is unknown, so that stays said.
    const earlier = value?.steps.some(step => step.status !== 'skipped') ? undefined : open.unknownOutcome
    // Stop: the backend answers once SQL Server has ended the statement, saying what completed before it.
    if (value?.error?.code === 'CANCELLED') { this.update(open, { phase: 'stopped', error: withNote(value.error), unknownOutcome: earlier, steps: value.steps, ...spent?.patch }); if (partial) this.reloadAfterPartial(open); return }
    if (!result.ok && result.code === 'CANCELLED') { const unconfirmed = error('CANCELLED', dialogMessages.stopped); this.update(open, { phase: 'stopped', error: unconfirmed, unknownOutcome: unconfirmed, sessionsStale: true }); return }
    const lost = !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST')
    const failure = value?.error ?? (lost ? error('CONNECTION_LOST', unknownOutcomeMessage) : error('SQL_ERROR', result.ok ? 'The action failed.' : result.error))
    // SQL Server's connection alone may go while the backend stays and answers. Only a failed step then means that something ran: the
    // same code without one is a server that could not be reached, or a check before the first step, and nothing changed.
    const unknown = lost || (value?.error?.code === 'CONNECTION_LOST' && value.steps.some(step => step.status === 'failed'))
    // The model as it is now: a read after a page's own run (readAgain) may have landed while OK ran.
    const known = (this.current?.id === open.id ? this.current.model : undefined) ?? open.model
    const withAgentState = value?.agentService && known && 'service' in known && 'state' in known ? { ...known, state: value.agentService } : known
    const model = spent?.patch.model ?? definition.afterFailure?.(withAgentState, failure) ?? withAgentState
    const said = withNote(failure)
    const passwordProblem = failure.code === 'PASSWORD_POLICY' && definition.secrets && !spent
      ? { page: 'general' as PageId, problemField: 'new-login-password' } : {}
    this.update(open, { phase: 'failed', error: said, unknownOutcome: unknown ? said : earlier, sessionsStale: unknown || open.sessionsStale, ...(value ? { steps: value.steps } : {}), ...spent?.patch, ...passwordProblem, model })
    if (partial) { this.reloadAfterPartial(open); return }
    // SSMS counts other connections when OK is pressed: when nothing ran and the fresh model needs the question this OK
    // did not ask, it is asked at once rather than on the next OK.
    if (!confirmation && model !== known && !value?.steps.some(step => step.status === 'done') && definition.confirm?.(model, built, this.context(open))) await this.ok()
  }

  /**
   * A page's own action apart from OK (SQL Server Agent Properties' Delete old history now, which runs once and is never stored): it runs as OK
   * runs, in the executing phase with Stop, and the dialog stays open on `ready` with how it went in `inline`; a success reads the object
   * again (readAgain), so the page shows what is there now, keeping what it showed if that read fails. Never while another request runs or in a read-only dialog.
   */
  async runInline(request: BuiltRequest): Promise<void> {
    const open = this.current
    if (!open?.model || (open.phase !== 'ready' && open.phase !== 'failed' && open.phase !== 'stopped') || definitionOf(open.dialog).readOnly?.(open.model)) return
    const requestId = this.begin(open)
    this.update(open, { phase: 'executing', error: undefined, notice: undefined, steps: undefined, planned: undefined, inline: undefined })
    const result = await this.call(() => this.options.api.executeObjectAction({ ...request, connectionId: open.connectionId, requestId } as ActionRequest))
    if (!this.end(open, requestId)) return
    const value = result.ok ? result.value : undefined
    if (value && !value.error) { this.update(open, { phase: 'ready', inline: { state: 'done', messages: value.messages } }); void this.readAgain(open); return }
    const failure = value?.error ?? (!result.ok && result.code === 'CANCELLED' ? error('CANCELLED', dialogMessages.stopped)
      : !result.ok && (result.code === 'BACKEND_LOST' || result.code === 'CONNECTION_LOST') ? error('CONNECTION_LOST', unknownOutcomeMessage) : error('SQL_ERROR', result.ok ? 'The action failed.' : result.error))
    this.update(open, { phase: 'ready', inline: { state: 'failed', error: failure } })
  }

  /** After a page's own run: reads the model again and swaps it in, keeping the phase, the draft and, if the read fails, the model it had. It is
   *  one of the page's own describes (`extra`), not `request`, so OK may run beside it and Close, a disconnect and dispose still cancel it. */
  private async readAgain(open: OpenObjectDialog): Promise<void> {
    const requestId = this.newId()
    this.extra.add(requestId)
    // Only the latest read lands: an earlier one, slower on a large msdb, counted rows a later run has since deleted, so it is cancelled.
    if (this.reread && this.extra.delete(this.reread)) this.cancel([this.reread])
    this.reread = requestId
    const result = await this.call(() => this.options.api.describeObject({ connectionId: open.connectionId, requestId, dialog: open.dialog, target: open.target }))
    this.extra.delete(requestId)
    if (this.reread !== requestId || this.disposed || this.current?.id !== open.id || this.current.phase === 'disconnected') return
    const model = result.ok && !result.value.error ? definitionOf(open.dialog).modelOf(result.value) : undefined
    const current = this.current
    if (model && current && current.phase !== 'loading' && current.phase !== 'loadFailed') this.update(current, { model })
  }

  /** Main's box for a confirmation: Open Connections' Yes, or any action prompt answer but its cancel one. A failure counts as No. */
  private async confirmed(confirmation: DialogConfirmation): Promise<boolean> {
    if (confirmation === 'openConnections') {
      const answer = await this.call(() => this.options.api.confirmOpenConnections())
      return answer.ok && answer.value
    }
    const answer = await this.call(() => this.options.api.confirmAction(confirmation))
    return answer.ok && answer.value !== actionPrompts[confirmation.prompt].cancelAnswer
  }
  /** What a definition knows besides its model: Varia's other connections that sign in as a login target, as they are now. */
  private context(open: OpenObjectDialog): DialogContext {
    if (open.target.kind !== 'login') return {}
    const labels = otherLoginConnections(this.options.connections.getSnapshot(), open.connectionId, open.target.name)
    return labels.length ? { loginConnections: labels } : {}
  }
  /** After a partial run whose done steps used the secret slot: empties the slot and the password fields (`secretEpoch` remounts
   *  them), and takes the definition's model and draft; the note joins the failure. */
  private spend(open: OpenObjectDialog, steps: readonly ActionStep[]): { readonly patch: Partial<OpenObjectDialog> & { readonly model: DialogModel }; readonly note: string } | undefined {
    const spent = open.model && open.draft ? definitionOf(open.dialog).spentSecrets?.(open.model, open.draft, steps) : undefined
    if (!spent) return undefined
    this.secrets.clear()
    return { note: spent.note, patch: { model: spent.model, draft: spent.draft, secretState: emptySecrets, secretEpoch: (open.secretEpoch ?? 0) + 1 } }
  }

  /** Detach Database's Copy paths: the files that stay on the server, one path per line, to the clipboard; the message bar says how it went. */
  async copyPaths(): Promise<void> {
    const open = this.current
    const files = open?.dialog === 'detachDatabase' ? (open.model as DatabaseStateModel | undefined)?.files ?? [] : []
    if (!open || files.length === 0) return
    const result = await this.call(() => this.options.api.writeClipboardText(filePathsText(files)))
    if (this.disposed || this.current?.id !== open.id || this.current.phase !== open.phase) return
    if (!result.ok) {
      this.update(open, { copyError: error('SQL_ERROR', result.error), copyNotice: undefined })
      return
    }
    // A successful copy replaces a script on the clipboard, never the server’s Detach result.
    const replacedScript = this.current.phase === 'ready' && this.current.notice === clipboardNotice
    this.update(open, {
      copyError: undefined, copyNotice: files.length === 1 ? 'Copied 1 path.' : `Copied ${files.length.toLocaleString('en-US')} paths.`,
      ...replacedScript ? { notice: undefined } : {}
    })
  }

  /** Stop: cancels the running action in SQL Server; the dialog reports Stopped, with what completed, when its answer comes. */
  stop(): void {
    const open = this.current, request = this.request
    if (!open || !request || request.dialog !== open.id) return
    this.cancel([request.id])
  }

  /** A hand-off: this dialog closes and the next opens on the same node, with the patch over its first draft. */
  private handOver(next: { readonly dialog: ModalDialogId; readonly patch: Readonly<Record<string, unknown>> }): void {
    const node = this.node
    if (!node || !this.close()) return
    try { this.open(next.dialog, node, next.patch) } catch (failure) { onUnexpectedError(failure) }
  }

  /** Cancel or Escape. Refused while an action runs (Stop first); returns whether the dialog closed. */
  close(): boolean {
    const open = this.current
    if (!open) return true
    if (open.phase === 'executing') return false
    if (this.request?.dialog === open.id) { this.cancel([this.request.id]); this.request = undefined }
    this.cancelLookup()
    this.secrets.clear()
    this.cancelExtra()
    this.publish({})
    return true
  }

  dispose(): void {
    if (this.disposed) return
    this.secrets.clear()
    if (this.request) this.cancel([this.request.id])
    this.request = undefined
    this.cancelLookup()
    this.cancelExtra()
    this.disposed = true
    this.unsubscribe()
    this.clearListeners()
  }

  private async describe(open: OpenObjectDialog, resumed = false): Promise<void> {
    // `open` is the dialog as it was when the read began: with a model only for Check Again and after a reconnect.
    const requestId = this.begin(open)
    const result = await this.call(() => this.options.api.describeObject({ connectionId: open.connectionId, requestId, dialog: open.dialog, target: open.target }))
    if (!this.end(open, requestId)) return
    const failure = !result.ok ? error('SQL_ERROR', result.error) : result.value.error
    const definition = definitionOf(open.dialog)
    const model = result.ok ? definition.modelOf(result.value) : undefined
    const kept = open.draft && resumed && definition.resume ? definition.resume(open.draft) : open.draft
    // A resumed dialog keeps the draft over the facts it had: OK's own checks run on the server.
    if (resumed && open.model && (failure || !model)) { this.update(open, { phase: 'failed', draft: kept, error: failure ?? error('NOT_FOUND', 'The object could not be read.') }); return }
    if (failure || !model) { this.update(open, { phase: 'loadFailed', error: failure ?? error('NOT_FOUND', 'The object could not be read.') }); return }
    // Check Again keeps what the user chose; a hand-off's patch goes over the first draft.
    const patch = this.patch?.dialog === open.id ? this.patch.value : undefined
    this.patch = undefined
    this.update(open, { phase: 'ready', model, sessionsStale: undefined, draft: kept ?? { ...definition.initialDraft(model, open.target), ...patch } as DialogDraft,
      ...resumed && kept ? { notice: this.passwordLost ? dialogMessages.resumedSecrets : dialogMessages.resumed } : {} })
    if (resumed && kept) {
      const selected = (kept as Partial<NewLoginDraft>).mappingDatabase
      if (selected !== undefined) this.loadDatabaseRoles(selected)
    }
    if (open.dialog === 'deleteObject' && open.target.kind === 'database') this.nameTabTransactions(open, (model as DeleteTarget).transactionTabs ?? [])
    if ((definition.runOnOpen === true || (typeof definition.runOnOpen === 'function' && definition.runOnOpen(model))) && !open.model) await this.ok()
    if (open.dialog === 'deleteObject' && open.target.kind === 'login') {
      const labels = this.context(open).loginConnections
      if (labels) this.update(open, { loginConnections: labels })
    }
  }
  /**
   * Reads the model again once steps completed before a failure or Stop changed what the page lists (definition.reloadsAfterPartial:
   * a login's Delete that dropped users and then failed would go on listing them as mapped). The failure and its steps stay shown;
   * a read that fails keeps the old model, and an answer that comes once OK runs again is dropped.
   */
  private reloadAfterPartial(open: OpenObjectDialog): void {
    const definition = definitionOf(open.dialog)
    if (!definition.reloadsAfterPartial?.(open.target)) return
    void (async () => {
      const requestId = this.begin(open)
      const result = await this.call(() => this.options.api.describeObject({ connectionId: open.connectionId, requestId, dialog: open.dialog, target: open.target }))
      if (!this.end(open, requestId)) return
      const current = this.current
      const model = result.ok && !result.value.error ? definition.modelOf(result.value) : undefined
      if (!model || !current || (current.phase !== 'failed' && current.phase !== 'stopped')) return
      // The fresh describe holds nothing User Mapping read (roles, users past its scan): those databases are read again, one at a time,
      // and until each answers, its changed rows count as not read, so OK refuses rather than dropping their changes.
      const again = current.model && current.draft ? definition.readAgain?.(current.model, current.draft) ?? [] : []
      const roles = new Map(current.databaseRoles ?? [])
      for (const database of again) roles.delete(database)
      // What the login may do changed with the steps that completed, so the Effective tab reads each securable again.
      if (this.effectiveLookup?.dialog === open.id) { this.cancel([this.effectiveLookup.id]); this.effectiveLookup = undefined }
      this.update(current, { model, effective: undefined, ...(again.length ? { databaseRoles: roles } : {}) })
      for (const database of again) {
        const now = this.current
        // A database the user selected meanwhile is read by that selection; one left out while it reads stays unread until selected.
        if (this.disposed || now?.id !== open.id || (now.phase !== 'failed' && now.phase !== 'stopped') || now.databaseRoles?.has(database) || this.lookup) continue
        const lookupId = this.newId()
        this.lookup = { id: lookupId, dialog: open.id, database }
        this.update(now, { databaseRoles: new Map(now.databaseRoles ?? []).set(database, { state: 'loading' }) })
        await this.readDatabaseRoles(now, database, lookupId)
      }
    })().catch(onUnexpectedError)
  }
  /** Reloads the folders a reply's done steps changed besides the listing (definition.changedFolders), where the tree has listed them. */
  private reconcileChanged(open: OpenObjectDialog, model: DialogModel | undefined, steps: readonly ActionStep[]): void {
    try {
      const changed = model && definitionOf(open.dialog).changedFolders?.(model, steps)
      if (!changed) return
      for (const database of changed.databases) this.reloadFolder(open, { kind: 'database', name: database }, changed.folder)
    } catch (failure) { onUnexpectedError(failure) }
  }
  /** Names Varia's query tabs whose session the describe found holding an open transaction in the database (A7). */
  private nameTabTransactions(open: OpenObjectDialog, ids: readonly string[]): void {
    const names = ids.length && this.options.tabNames ? this.options.tabNames(ids) : []
    if (names.length) this.update(open, promptTabFacts(names))
  }
  private async call<T>(send: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    try { return await send() } catch (failure) { return { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
  }
  private begin(open: OpenObjectDialog): string {
    const id = this.newId()
    this.request = { id, dialog: open.id }
    return id
  }
  /** Whether the answer still matters: its dialog is open and not disconnected. */
  private end(open: OpenObjectDialog, requestId: string): boolean {
    // A request a disconnect cancelled is no longer this one, even once the dialog has resumed.
    const wanted = this.request?.id === requestId
    if (wanted) this.request = undefined
    const current = this.current
    return wanted && !this.disposed && current?.id === open.id && current.phase !== 'disconnected'
  }
  private update(open: OpenObjectDialog, patch: Partial<OpenObjectDialog>): void {
    const current = this.current
    if (this.disposed || current?.id !== open.id) return
    const clearCopy = patch.phase && patch.phase !== current.phase ? { copyError: undefined, copyNotice: undefined } : {}
    const next = { ...current, ...clearCopy, ...'error' in patch ? { problemField: undefined } : {}, ...patch } as OpenObjectDialog & Record<string, unknown>
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
    this.publish({ open: next })
  }
  /** A problem OK or Script found in the draft: its page opens at the field to correct, and it shows until an edit resolves it (recheckProblem)
   *  or the next OK or Script. */
  private showProblem(open: OpenObjectDialog, { problem, page, field }: DialogProblem): void {
    const shown = error('NOT_SUPPORTED', problem)
    this.problem = shown
    this.update(open, { error: shown, notice: undefined, ...page ? { page } : {}, ...field ? { problemField: field } : {} })
  }
  /** After an edit: a problem the draft showed goes once the draft no longer has it (a server's error stays until the next OK). */
  private recheckProblem(): void {
    const open = this.current
    if (!open?.error || open.error !== this.problem || !open.model || !open.draft) return
    const built = definitionOf(open.dialog).request(open.target, open.model, open.draft, open.secretState ?? emptySecrets)
    if (built && 'problem' in built && built.problem === open.error.message) return
    this.problem = undefined
    this.update(open, { error: undefined })
  }
  /** Reloads the folder the object is listed in, or the folder the dialog opened on, selecting `select` once it is listed. */
  private refreshListing(open: OpenObjectDialog, select?: ExplorerNodeRef): void {
    // A dialog that resumed is on a new connection, whose folder is a new node.
    const spec = (objectActionSpecs as Readonly<Record<string, ObjectActionSpec | undefined>>)[dialogSpecs[open.dialog].action], kind = open.folder ? spec?.folder : undefined
    const folder = open.folder ? (kind && this.options.explorer.folderNode?.(open.connectionId, { kind: 'server' }, kind)) ?? open.nodeId : this.options.explorer.listingFolderOf(open.nodeId)
    if (folder === undefined) return
    if (select) this.options.explorer.reconcile(folder, { select })
    else this.options.explorer.reconcile(folder)
  }
  private cancelExtra(): void {
    if (!this.extra.size) return
    this.cancel([...this.extra])
    this.extra.clear()
  }
  /** What a definition's afterSuccess and afterPartial may do for this dialog. */
  private effectsOf(open: OpenObjectDialog): DialogEffects {
    return {
      refreshListing: select => this.refreshListing(open, select),
      reveal: (folder, object) => this.reveal(open, folder, object),
      reload: (owner, folder) => this.reloadFolder(open, owner, folder),
      databaseState: offline => { if (open.target.kind === 'database' && open.target.name !== undefined) this.options.databaseState?.(open.connectionId, open.target.name, offline) },
      notify: message => this.options.notify?.(message),
      refreshStatus: () => this.options.refreshStatus?.(open.connectionId)
    }
  }
  /** Reloads the server's folder a new object is listed in and selects it there; a folder never listed loads fresh when opened. */
  private reveal(open: OpenObjectDialog, folder: FolderId, object: ObjectRef): void {
    const node = this.options.explorer.folderNode?.(open.connectionId, { kind: 'server' }, folder)
    if (node !== undefined) this.options.explorer.reconcile(node, { select: { type: 'object', object } })
  }
  /** Reloads an owner's folder (a database's Users) when the tree has listed it. */
  private reloadFolder(open: OpenObjectDialog, owner: ObjectRef, folder: FolderId): void {
    const node = this.options.explorer.folderNode?.(open.connectionId, owner, folder)
    if (node !== undefined) this.options.explorer.reconcile(node)
  }
  /** The open dialog waits for its lost server, and Reconnect brings it back. */
  get canResume(): boolean { return this.current?.phase === 'disconnected' && this.resumes(this.current) }
  /** A lost connection emptied a password the draft uses (a Windows login has none), and nothing has been typed there since. */
  get passwordLost(): boolean {
    const open = this.current
    return this.secretsLost && !!open?.draft && !!definitionOf(open.dialog).secrets?.(open.draft)
  }
  /** A Reconnect that failed says so in the dialog that waits for that connection (undefined clears it); false when none does. */
  reconnectFailed(connectionId: string, message: string | undefined): boolean {
    const open = this.current
    if (!open || !this.canResume || open.connectionId !== connectionId) return false
    this.update(open, { reconnectError: message })
    return true
  }
  /** Whether a lost connection leaves the dialog waiting for its server, with what was typed. */
  private resumes(open: OpenObjectDialog): boolean { return !!open.targetId && !!definitionOf(open.dialog).resume }
  private reconnection(open: OpenObjectDialog): Reconnection | undefined {
    const connection = this.options.connections.getSnapshot().find(item => item.targetId === open.targetId)
    return !connection || connection.inExplorer === false ? 'gone' : connection.lifecycle?.state === 'connecting' ? 'connecting' : undefined
  }
  /** Connect found that the server it reconnected is one Varia knew under another target. */
  coalesceTarget(from: string, to: string): void {
    const open = this.current
    if (open?.targetId !== from) return
    this.update(open, { targetId: to })
    this.connectionsChanged()
  }
  /** The server is connected again: the dialog moves to the new connection and reads the server's lists again, keeping the draft. */
  private resume(open: OpenObjectDialog, connection: LiveConnection): void {
    this.update(open, { connectionId: connection.id, server: connection.server, login: connection.login || undefined, phase: 'loading', error: undefined, reconnectError: undefined, reconnection: undefined, notice: undefined, steps: undefined, databaseRoles: undefined, checkNames: undefined })
    const current = this.current
    if (current) void this.describe(current, true).catch(onUnexpectedError)
  }
  /** A server that disconnects cancels the dialog's request and leaves Close, with Reconnect where the dialog resumes. */
  private connectionsChanged(): void {
    const open = this.current
    if (open?.phase === 'disconnected' && this.resumes(open)) {
      const connection = this.options.connections.getSnapshot().find(item => item.targetId === open.targetId && isLiveConnection(item))
      if (connection) this.resume(open, connection)
      else if (open.reconnection !== this.reconnection(open)) this.update(open, { reconnection: this.reconnection(open) })
      return
    }
    if (!open || open.phase === 'disconnected' || (this.startBinding ? this.startBinding.current()
      : this.options.connections.getSnapshot().some(item => item.id === open.connectionId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected')))) return
    if (this.request?.dialog === open.id) { this.cancel([this.request.id]); this.request = undefined }
    this.cancelLookup()
    const secrets = !!definitionOf(open.dialog).secrets
    this.secretsLost ||= this.secrets.size > 0
    this.secrets.clear()
    this.cancelExtra()
    // An action that is running may or may not have finished: that is said beside what the disconnect means for the dialog.
    this.update(open, {
      phase: 'disconnected', sessionsStale: true, notice: undefined, ...open.phase === 'executing' ? { unknownOutcome: error('CONNECTION_LOST', unknownOutcomeMessage) } : {}, ...this.resumes(open) ? { reconnection: this.reconnection(open) } : {}, error: error('CONNECTION_LOST', this.resumes(open) ? dialogMessages.resumable(secrets) : dialogMessages.disconnected),
      // The fields empty with the slot, so none shows a password OK would not send.
      ...open.secretState ? { secretState: emptySecrets, secretEpoch: (open.secretEpoch ?? 0) + 1 } : {}
    })
  }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += actionLimits.cancelIds) {
      try { void this.options.api.cancelObjectActions(ids.slice(start, start + actionLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
