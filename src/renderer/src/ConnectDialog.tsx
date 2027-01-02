import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { AdvancedConnectionOptions, ApiResult, BigQueryConnectionOptions, ConnectionInfo, ConnectionOptions, DatabaseInfo, DiscoveredServer, ErrorDetails, ProviderConnectionOptions } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import type { ConnectionDetailField, ConnectionDetails, ConnectionTarget } from '../../shared/connection-targets'
import { detailsOf, type ConnectionAttempt } from './services/connections'
import type { ReconnectFailure } from './services/startup-reconnect'
import { liveGeneration } from './services/backend'
import { isLiveConnection } from './services/connection-availability'
import { advancedDefaults, advancedToStore, canRememberPassword, connectionDefaults, credentialBinding, rememberedProfile, type ConnectionLibrary, type ConnectionLibraryView, type ConnectionProfile, type ConnectionProfileInput, type ConnectionSaveView, type SecretStorageState } from '../../shared/connections'
import { bigQueryTargetOptions, connectionTargetOptions } from '../../shared/connection-targets'
import { connectionKey, matchingAlias, unlabelled } from '../../shared/connections'
import { connectionDropSlot, connectionFolderMemberKey, connectionFolderNameErrors, groupConnectionsByFolder, type DropEdge, type RemovedConnectionFolder } from '../../shared/connection-folders'
import type { BigQueryConnectionProfile, BigQueryLibraryView, PickedKeyFile } from '../../shared/bigquery-connections'
import type { ProviderId } from '../../shared/providers'
import type { BigQueryAuthenticationMode } from '../../shared/auth'
import { BigQueryAdvanced, BigQueryConnectFields, accountText, bigQueryAdvancedCount, bigQueryAdvancedDraftFrom, bigQueryAdvancedSummary, bigQueryAdvancedValidationError, typedProjectProblem, useBigQueryLists, type BigQueryAdvancedDraft } from './BigQueryConnectFields'
import { bigQueryConnectProblem, bigQueryCredentialReady, bigQueryDefaults, bigQueryFormOptions, bigQueryReady, bigQueryRowDetail, bigQueryRowText, lastServerType, savedCostPrompt, savedCostThreshold, serverTypeLabels, switchServerType, undoServerType, withAuthentication, withoutCostPreferences, shownCostThreshold, type ServerTypeState, bigQueryFormShape } from './bigquery-connect-form'
import { connectionPresets } from '../../shared/theme/connection-colors'
import { dialogWindowKinds } from '../../shared/popouts'
import Icon from './Icon'
import CustomConnectionColor from './kit/CustomConnectionColor'
import DialogFooter from './kit/DialogFooter'
import InlineError, { type ErrorAction } from './kit/InlineError'
import { SplitSash } from './kit/ResizableSplit'
import SearchField from './kit/SearchField'
import MiddleEllipsis from './kit/MiddleEllipsis'
import Segmented from './kit/Segmented'
import TabLabel from './kit/TabLabel'
import Summary from './kit/Summary'
import { connectFix } from './connect-fix'
import { advancedCount, advancedSummary, applyParsedConnectionString, busyRequestNotice, clampConnectRailWidth, connectRailLimits, listStep, parseConnectionString, rowTitle, validateSqlAdvancedNumber, type ConnectIncomingRequest } from './connect-form'
import { ConnectLabels, entryLabels, labelPlace, type FormBeginning, type FormLabel, type FormLabels } from './connect-labels'
export type { ConnectIncomingRequest }
import { EnvironmentField } from './EnvironmentDialog'
import EnvironmentTag from './EnvironmentTag'
import { environmentTag } from '../../shared/environments'
import { nameEnds, serverNameParts } from '../../shared/server-name'
import { entryKey, parseEnvironment, savedEntry } from './services/environments'
import { trapFocus } from './trap-focus'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { IntegratedIdentityLookup } from './services/integrated-identity'
import { authenticationCatalog, authenticationModes, requiresUser, showsIdentity, usesPassword, type AuthenticationMode } from '../../shared/auth'
import { focusToReturn, isElement, isNode, returnFocusBeside } from './core/focus'
import { observeResize } from './core/windows'
import SubDialog from './dialogs/SubDialog'
import { useKeepFocus } from './dialogs/keep-focus'
import { applySavedDetails } from './services/saved-connection-details'
import { LoadStatus, noLoadNote, NoteSpace, withIcon, type LoadNote, type RoomFor } from './connect-notes'
import DialogWindow, { closesDialogWindow, DialogHeading, useDialogWindow } from './popouts/DialogWindow'

/** What Cancel compares: settings and labels (the environment as stored), never the password. */
function labels(from: ConnectionOptions, autoReconnect: ConnectionDetails['autoReconnect']) {
  const environment = parseEnvironment(from.environment)
  return JSON.stringify([from.displayName ?? '', from.color ?? '', environment.ok ? environment.environment ?? '' : from.environment, autoReconnect, !!from.readOnly])
}
/** The details a form would give a connection, with the environment as stored. */
function detailsFrom(from: ConnectionOptions, autoReconnect: ConnectionDetails['autoReconnect']): ConnectionDetails {
  const environment = parseEnvironment(from.environment)
  return detailsOf({ ...from, environment: environment.ok ? environment.environment : from.environment }, autoReconnect)
}
const historyNotSaved = 'Connected, but the changed name, color or environment could not be saved to History.'
const connectingLabel = 'Connecting…'
const testConnectionLabel = 'Test Connection'
const cancelLabel = 'Cancel'
const changePasswordLabel = 'Change Password & Connect'
const changingPasswordLabel = 'Changing password…'
const shape = (from: ConnectionOptions, autoReconnect: ConnectionDetails['autoReconnect']) => JSON.stringify([entryKey(from) ?? null, labels(from, autoReconnect)])
function unwrap<T>(result: ApiResult<T>): T { if (!result.ok) throw new Error(result.error); return result.value }
function message(error: unknown) { return error instanceof Error ? error.message : 'The operation failed.' }
/** Whether a drag over the rail is in the empty space under its last list, not a gap between lists. */
function belowRail(event: DragEvent<HTMLElement>): boolean {
  const last = event.currentTarget.lastElementChild
  return event.target === event.currentTarget && !!last && event.clientY >= last.getBoundingClientRect().bottom
}
/** A dragged connection drops before a folder row over its upper half and after it over its lower half, so the last row has a slot below it. */
function rowDropEdge(event: DragEvent<HTMLElement>): DropEdge {
  const box = event.currentTarget.getBoundingClientRect()
  return event.clientY < box.top + box.height / 2 ? 'before' : 'after'
}
/** What the connection filter matches for a SQL Server entry (including environment label/badge and engine). */
export function sqlRowText(profile: Pick<ConnectionProfile, 'options'>): string {
  return [profile.options.displayName, profile.options.server, profile.options.database, profile.options.username, profile.options.environment, environmentTag(profile.options.environment)?.text, 'SQL Server'].filter(Boolean).join(' ')
}
// Profiles store the preset's value, which the theme maps to its own color for that preset.
const palette: readonly (readonly [string, string])[] = [['Default', ''], ...connectionPresets.map(preset => [preset.label, preset.stored] as const)]
/** A History row of either engine. */
type HistoryRow = { readonly sql: ConnectionProfile } | { readonly bigQuery: BigQueryConnectionProfile }
const entryOf = (row: HistoryRow) => 'sql' in row ? row.sql : row.bigQuery
const memberKeyOf = (row: HistoryRow) => connectionFolderMemberKey({ options: entryOf(row).options })
/** A saved connection to load into the form, and to connect with (a double-click or Enter). */
interface RowChoice { readonly row: HistoryRow; readonly connect: boolean }
/** What waits for the question about unsaved edits: closing, an incoming Reconnect target, or another saved connection. */
type AfterForm = 'close' | ConnectIncomingRequest | RowChoice
const isRowChoice = (next: AfterForm): next is RowChoice => next !== 'close' && 'row' in next
/** What Undo puts back. `resume`: the form was about the entry, and is again, with its edits; what the form shows never changes. */
type RemovedEntry =
  | { readonly kind: 'sql'; readonly profile: ConnectionProfile; readonly hadPassword: boolean; readonly resume?: (id: string) => void; readonly folderId?: string }
  | { readonly kind: 'bigquery'; readonly profile: BigQueryConnectionProfile; readonly resume?: (id: string) => void; readonly folderId?: string }
  | { readonly kind: 'folder'; readonly removed: RemovedConnectionFolder; readonly sqlDraft: boolean; readonly bigQueryDraft: boolean }
const rowTime = (row: HistoryRow) => entryOf(row).lastConnected ?? ''
const bigQueryShape = bigQueryFormShape
const bigQueryKey = (from: BigQueryConnectionOptions) => { try { return connectionKey(bigQueryFormOptions(unlabelled(from))) } catch { return undefined } }
const railStorageKey = 'varia.connect.railWidth'
function loadRailWidth(dialogWidth: number): number {
  try {
    const raw = localStorage.getItem(railStorageKey)
    if (raw !== null) return clampConnectRailWidth(Number(raw), dialogWidth)
  } catch {}
  return clampConnectRailWidth(undefined, dialogWidth)
}
function saveRailWidth(width: number): void {
  try { localStorage.setItem(railStorageKey, String(Math.round(width))) } catch {}
}

const serverTypeSegments = (['sqlserver', 'bigquery'] as const).map(type => ({ value: type, label: serverTypeLabels[type] }))

interface Props {
  initial: ProviderConnectionOptions
  initialFailure?: ReconnectFailure
  initialTargetId?: string
  raise?: number
  incomingRequest?: ConnectIncomingRequest
  onAcceptRequest?(request: ConnectIncomingRequest): void
  reviewOpen?: boolean
  review?: ReactNode
  initialAutoReconnect?: ConnectionDetails['autoReconnect']
  /** The engine the dialog was opened for (F5 on a query tab, Activity Monitor): it stays on that Server type. */
  initialEngine?: ProviderId
  onConnected(info: ConnectionInfo, options: ProviderConnectionOptions, autoReconnect: ConnectionDetails['autoReconnect'], attempt: ConnectionAttempt, requestId: string, signal: AbortSignal, changedDetails: readonly ConnectionDetailField[]): Promise<void>
  onStop?(): void
  onClose(): void
}
type Field = { key: keyof AdvancedConnectionOptions; label: string; choices?: readonly string[]; min?: number; max?: number; boolean?: boolean; maxLength?: number }
type SqlAdvancedDraft = Partial<Record<keyof AdvancedConnectionOptions, { readonly raw: string; readonly badInput?: boolean }>>
const sections: { title: string; fields: Field[] }[] = [
  { title: 'Common', fields: [{ key: 'commandTimeout', label: 'Command Timeout (seconds)', min: 0, max: 86400 }, { key: 'connectTimeout', label: 'Connect Timeout (seconds)', min: 0, max: 3600 }] },
  { title: 'Always Encrypted', fields: [{ key: 'columnEncryption', label: 'Enable Always Encrypted', boolean: true }, { key: 'secureEnclaves', label: 'Enable Secure Enclaves', boolean: true }, { key: 'attestationProtocol', label: 'Attestation Protocol', choices: ['None', 'HGS', 'AAS'] }, { key: 'enclaveAttestationUrl', label: 'Enclave Attestation URL', maxLength: 2048 }] },
  { title: 'Advanced', fields: [{ key: 'multipleActiveResultSets', label: 'Multiple Active Result Sets', boolean: true }, { key: 'networkProtocol', label: 'Network Library', choices: ['default', 'tcp', 'np', 'lpc'] }, { key: 'packetSize', label: 'Packet Size', min: 512, max: 32767 }, { key: 'transactionBinding', label: 'Transaction Binding', choices: ['Implicit Unbind', 'Explicit Unbind'] }, { key: 'typeSystemVersion', label: 'Type System Version', choices: ['Latest', 'SQL Server 2008', 'SQL Server 2005', 'SQL Server 2000'] }] },
  { title: 'Connection resiliency', fields: [{ key: 'connectRetryCount', label: 'Connect Retry Count', min: 0, max: 255 }, { key: 'connectRetryInterval', label: 'Connect Retry Interval (seconds)', min: 1, max: 60 }] },
  { title: 'Context', fields: [{ key: 'applicationName', label: 'Application Name' }, { key: 'workstationId', label: 'Workstation ID' }] },
  { title: 'Initialization', fields: [{ key: 'applicationIntent', label: 'Application Intent', choices: ['ReadWrite', 'ReadOnly'] }, { key: 'currentLanguage', label: 'Current Language' }] },
  { title: 'Replication', fields: [{ key: 'replication', label: 'Replication', boolean: true }] },
  { title: 'Security', fields: [{ key: 'ipAddressPreference', label: 'IP Address Preference', choices: ['IPv4First', 'IPv6First', 'UsePlatformDefault'] }, { key: 'serverCertificate', label: 'Server Certificate (file path)', maxLength: 1024 }] },
  { title: 'Source', fields: [{ key: 'attachDbFilename', label: 'Attach DB Filename', maxLength: 1024 }, { key: 'failoverPartner', label: 'Failover Partner', maxLength: 256 }, { key: 'failoverPartnerSpn', label: 'Failover Partner SPN', maxLength: 512 }, { key: 'multiSubnetFailover', label: 'Multi Subnet Failover', boolean: true }, { key: 'serverSpn', label: 'Server SPN', maxLength: 512 }, { key: 'userInstance', label: 'User Instance', boolean: true }] }
]

/**
 * SQL Server's facts about a failed connection, as SSMS shows them under its error; absent facts are left out, and with
 * none (a BACKEND_ERROR carries only its exception types, which Copy details has) there is no expander at all.
 */
export function FailureDetails({ details }: { details: ErrorDetails }) {
  const rows = ([['Error number', details.number], ['Severity', details.class], ['State', details.state], ['Server', details.server]] as const).filter(([, value]) => value !== undefined && value !== '')
  if (!rows.length) return null
  return <details className="connect-error-details"><Summary>Error details</Summary><dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></details>
}
const storageNotes: Record<NonNullable<SecretStorageState['reason']>, string> = {
  'no-keyring': 'Remember password needs a system keyring (GNOME Keyring or KWallet), and none was detected. On Linux window managers that Chromium does not auto-detect, start Varia with --password-store=gnome-libsecret or --password-store=kwallet6. Passwords are used for this connection only.',
  'unknown-backend': 'Remember password is unavailable because the operating system could not encrypt passwords. Passwords are used for this connection only.',
  unavailable: 'Remember password is unavailable because the operating system could not encrypt passwords. Passwords are used for this connection only.'
}
const forgottenNotice = 'The saved password was rejected, so it has been removed. Enter the password.'
const rejectedNotice = 'The saved password was rejected. Enter the password to try again.'
function passwordChangeRequired(from: ConnectionOptions, details?: ErrorDetails): 18487 | 18488 | undefined {
  if (from.authentication !== 'sql') return undefined
  return details?.number === 18487 || details?.number === 18488 ? details.number : undefined
}
// SSMS's hints for the Entra types whose user name is optional or is not a person's.
const userPlaceholders: Partial<Record<AuthenticationMode, string>> = {
  entraMfa: 'user@contoso.com (optional)', entraServicePrincipal: 'Application (client) ID', entraManagedIdentity: 'Client ID (blank: system-assigned)', entraDefault: 'Optional'
}
const mfaWaiting = 'Complete the sign-in in your web browser. Waiting up to 3 minutes…'
const cancelledNotice = 'Connection canceled.'
const testCancelledNotice = 'Test canceled.'
const settingsDroppedPassword = 'Saved to History. The saved password was for the old settings, so it was forgotten; enter it with Remember password checked and save to keep it.'
const settingsDroppedPasswordFor = 'Saved to History. The saved password was for the old login settings, so it was forgotten.'
const saveCancelledNotice = 'Save canceled. Nothing was saved.'
const cancelledNotices: readonly string[] = [cancelledNotice, testCancelledNotice, saveCancelledNotice]
const saveTitle = 'Save settings and labels to History. Opens no session.'
/** What Save will do with a typed password: check it with the server and remember it, or keep only the settings. Each fits
 *  one line under Remember password at the dialog's usual size. */
const keepsPassword = 'Save checks this password with the server, then remembers it.'
const dropsPassword = 'Save keeps the settings, not this password. Check the box to keep it.'
const forgetsTyped = 'Save forgets the saved password and does not keep this one.'
const forgetsSaved = 'Save or Connect forgets the saved password.'
/** Object Explorer targets that reconnect with the remembered password for this login: Save cannot replace it under them. */
const inUseNote = 'Save remembers it. Connections that use the old one will ask for it.'
const passwordSaved = 'Password saved (leave empty to keep using)'
const passwordNotes: readonly RoomFor[] = [keepsPassword, dropsPassword, forgetsTyped, forgetsSaved, inUseNote, [rejectedNotice, 'icon'], [passwordSaved, 'pill']]
const changeNeeds = { current: 'Enter the current password.', new: 'Enter a new password.', confirm: 'Confirm the new password.', long: 'Password cannot exceed 128 characters.', mismatch: 'The new passwords do not match.' }
const changeCancelled = 'Password change canceled.'
const changeNotes: readonly RoomFor[] = [...withIcon(changeNeeds), changeCancelled]
const folderNameNotes = withIcon(connectionFolderNameErrors)
const databasesLoading = 'Loading databases…'
const databasesSignIn = 'Loading databases… Complete the sign-in in your web browser.'
const databasesCancelled = 'Loading databases canceled.'
const noDatabases = 'No databases are visible to this login. You can still enter a database name.'
/** The one Advanced value that is out of range, said above the footer on every tab. */
const advancedErrorId = 'connect-advanced-error'
const labelsFrom = ({ displayName, color, environment, readOnly }: FormLabels): FormLabels => ({ displayName, color, environment, readOnly })
/** What a form begins with; without `autoReconnect` its Reconnect on startup is the saved entry's. */
const beginSql = (from: ConnectionOptions, autoReconnect?: ConnectionDetails['autoReconnect']): FormBeginning => ({ key: entryKey(from), place: labelPlace(from.server), labels: { ...labelsFrom(from), autoReconnect } })
const beginBigQuery = (from: BigQueryConnectionOptions, autoReconnect?: ConnectionDetails['autoReconnect']): FormBeginning => ({ key: bigQueryKey(from), place: labelPlace(from.project), labels: { ...labelsFrom(from), autoReconnect } })
/** The key a Load databases result belongs to: the form without its database and labels. */
const databasesKey = (from: ConnectionOptions) => JSON.stringify({ ...from, database: '', displayName: '', color: '', environment: '' })
const trustLabel = 'Trust server certificate and connect'
/** Strict encryption validates the certificate whatever Trust server certificate says, so the dialog can only explain. */
const strictCertificate = "Strict encryption always validates the server's certificate. Install a certificate this computer trusts, set Host Name in Certificate to the name the certificate was issued for, or choose Mandatory encryption and Trust server certificate."
/** A pinned certificate or name is a check the person chose: trusting would skip it, so the dialog only explains. */
const pinnedCertificate = "The server's certificate did not match the Server Certificate or the Host Name in Certificate set for this connection, so it was not trusted. Check that this is the server you meant and that those settings are current; Trust server certificate would skip that check."
const trustNeedsPassword = (action = 'connect') => `Trust server certificate is now checked. The saved password is kept for the old settings only, so enter the password, then ${action}.`
const choiceLabels: Record<string, string> = { default: '<default>', tcp: 'TCP/IP', np: 'Named pipes', lpc: 'Shared memory', IPv4First: 'IPv4 first', IPv6First: 'IPv6 first', UsePlatformDefault: 'Platform default' }

/**
 * Inline SQL Server Advanced Properties tab: filterable sections applying valid changes live via `advancedToStore`.
 * Invalid numeric drafts stay in `draft` (never written into `options.advanced`) so zod errors never leak out of Connect
 * and switching tabs keeps the field's text and error intact. A command timeout the profile does not set is left empty,
 * showing Tools › Options' Execution time-out.
 */
function SqlAdvancedPanel({ value, draft: invalidDraft, edited, errors, shownError, executionTimeout, locked, onChange, onReset }: {
  value: Partial<AdvancedConnectionOptions>
  draft: SqlAdvancedDraft
  edited: Set<string>
  errors: Partial<Record<keyof AdvancedConnectionOptions, string>>
  /** The field whose error is the one shown above the footer. */
  shownError?: keyof AdvancedConnectionOptions
  executionTimeout: number
  locked: boolean
  onChange(value: Partial<AdvancedConnectionOptions> | undefined, nextDraft: SqlAdvancedDraft): void
  onReset(): void
}) {
  const [filter, setFilter] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  const baseDraft = useMemo(() => ({ ...advancedDefaults, ...value.commandTimeout === undefined ? { commandTimeout: '' as unknown as number } : {}, ...value }), [value])
  const count = advancedCount(value)
  const query = filter.trim().toLowerCase()
  const edit = (key: keyof AdvancedConnectionOptions, patch: Partial<AdvancedConnectionOptions>, nextDraft: SqlAdvancedDraft = invalidDraft) => {
    edited.add(key)
    const next = { ...baseDraft, ...patch }
    onChange(advancedToStore(next, edited, value), nextDraft)
  }
  const editNumber = (key: keyof AdvancedConnectionOptions, raw: string, badInput: boolean) => {
    const check = validateSqlAdvancedNumber(key, raw, badInput)
    if (!check.ok) {
      onChange(undefined, { ...invalidDraft, [key]: { raw, badInput } })
      return
    }
    const { [key]: _removed, ...rest } = invalidDraft
    edit(key, { [key]: check.value === undefined ? '' : check.value } as Partial<AdvancedConnectionOptions>, rest)
  }
  const isFieldModified = (key: keyof AdvancedConnectionOptions) =>
    key === 'commandTimeout' ? value.commandTimeout !== undefined : value[key] !== undefined && value[key] !== advancedDefaults[key]
  const visibleSections = sections.map(section => ({
    ...section,
    fields: section.fields.filter(field => {
      if (modifiedOnly && !isFieldModified(field.key) && !(field.key in invalidDraft)) return false
      if (!query) return true
      return field.label.toLowerCase().includes(query) || section.title.toLowerCase().includes(query)
    })
  })).filter(section => section.fields.length > 0)

  return <div className="connect-advanced-panel">
    <div className="connect-advanced-toolbar">
      <SearchField className="connect-advanced-filter" label="Filter Advanced Properties" placeholder="Filter Advanced Properties" value={filter} disabled={locked} onChange={setFilter} />
      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" aria-pressed={modifiedOnly} disabled={locked} onClick={() => setModifiedOnly(current => !current)}>Modified {count}</button>
      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={locked || (count === 0 && Object.keys(invalidDraft).length === 0)} onClick={onReset}>Reset</button>
    </div>
    {visibleSections.length === 0
      ? <p className="field-note">{modifiedOnly && count === 0 ? 'No advanced properties differ from their defaults.' : 'No advanced properties match your filter.'}</p>
      : visibleSections.map(section => <fieldset className="property-section" key={section.title}><legend>{section.title}</legend><div className="property-grid">{section.fields.map(field => {
        const id = 'advanced-' + field.key
        const disabled = locked || (field.key === 'secureEnclaves' && !baseDraft.columnEncryption || ['attestationProtocol', 'enclaveAttestationUrl'].includes(field.key) && (!baseDraft.columnEncryption || !baseDraft.secureEnclaves) || field.key === 'enclaveAttestationUrl' && baseDraft.attestationProtocol === 'None')
        const fieldValue = field.min !== undefined && field.key in invalidDraft ? invalidDraft[field.key]!.raw : baseDraft[field.key] as string | number
        return <div className="property-row" key={id}><label htmlFor={id}>{field.label}</label>{field.boolean || field.choices
          ? <select className="ui-field" id={id} disabled={disabled} value={String(baseDraft[field.key])} onChange={event => edit(field.key, { [field.key]: field.boolean ? event.target.value === 'true' : event.target.value, ...(field.key === 'columnEncryption' && event.target.value === 'false' ? { secureEnclaves: false } : {}) } as Partial<AdvancedConnectionOptions>)}>{(field.boolean ? ['false', 'true'] : field.choices!).map(choice => <option key={choice} value={choice}>{field.boolean ? choice === 'true' ? 'True' : 'False' : choiceLabels[choice] ?? choice}</option>)}</select>
          : <input className="ui-field" id={id} disabled={disabled} type={field.min !== undefined ? 'number' : 'text'} required={field.min !== undefined && field.key !== 'commandTimeout'} min={field.min}
            aria-invalid={!!errors[field.key] || undefined}
            aria-describedby={[shownError === field.key ? advancedErrorId : '', field.key === 'commandTimeout' ? 'advanced-timeout-note' : ''].filter(Boolean).join(' ') || undefined}
            placeholder={field.key === 'commandTimeout' ? `${executionTimeout} (Tools › Options)` : undefined} max={field.max} step={field.min !== undefined ? 1 : undefined} maxLength={field.maxLength ?? 128} value={fieldValue} onChange={event => field.min !== undefined ? editNumber(field.key, event.target.value, !!event.target.validity?.badInput) : edit(field.key, { [field.key]: event.target.value } as Partial<AdvancedConnectionOptions>)} />}</div>
      })}</div></fieldset>)}
    <p className="field-note" id="advanced-timeout-note">Leave Command timeout empty to use Tools › Options › Query Execution › SQL Server › General (default {executionTimeout}s). Timeout 0 means no timeout. Query tabs require an explicit reconnect after a lost session; automatic connection recovery retries apply to metadata connections.</p>
  </div>
}

/** Renders Reset Form inside the footer only when showing over the main-window backdrop instead of a DialogWindow. */
function ConnectFooterReset({ disabled, onReset }: { readonly disabled: boolean; onReset(): void }) {
  return useDialogWindow().inWindow ? null : <button className="ui-button" data-control-variant="secondary" type="button" disabled={disabled} onClick={onReset}>Reset Form</button>
}

export default function ConnectDialog({ initial, initialFailure, initialTargetId, raise, incomingRequest, onAcceptRequest, reviewOpen, review, initialAutoReconnect, initialEngine, onConnected, onStop, onClose }: Props) {
  const { theme, platform, gestures, connections, connectionFolders, backend, connectionReady, startupReconnect, settings, documents, bigQueryCost } = useWorkbench()
  const foldersState = useServiceSnapshot(connectionFolders)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  /** Why a new or changed folder name was refused, under its field; `folderError` is about a connection moved to a folder. */
  const [folderNameError, setFolderNameError] = useState('')
  const [folderError, setFolderError] = useState('')
  const [renamingFolderId, setRenamingFolderId] = useState<string>()
  const [renameFolderName, setRenameFolderName] = useState('')
  const [draggingFolderId, setDraggingFolderId] = useState<string>()
  const [draggingMemberKey, setDraggingMemberKey] = useState<string>()
  const [sqlFolderDraft, setSqlFolderDraft] = useState<string | undefined>(undefined)
  const [bigQueryFolderDraft, setBigQueryFolderDraft] = useState<string | undefined>(undefined)
  const newFolderButtonRef = useRef<HTMLButtonElement | null>(null)
  const pendingFolderFocus = useRef<{ readonly kind: 'newButton' } | { readonly kind: 'folder'; readonly id: string } | undefined>(undefined)
  const [folderDropTarget, setFolderDropTarget] = useState<string>()
  const defaultCostThreshold = useServiceSnapshot(settings).values['queryExecution.bigQuery.costThreshold']
  const executionTimeout = settings.get('queryExecution.executionTimeout')
  const { active } = useServiceSnapshot(theme)
  const liveConnections = useServiceSnapshot(connections)
  const connectionTargets = useServiceSnapshot(connections.connectionTargets)
  // The SQL Server form, and BigQuery's beside it: switching Server type keeps each type's fields.
  const [sqlInitial] = useState<ConnectionOptions>(() => initial.provider === 'bigquery' ? connectionDefaults(platform) : initial)
  const [options, setOptions] = useState<ConnectionOptions>({ ...sqlInitial, password: '' })
  const [serverType, setServerType] = useState<ServerTypeState>({ type: initial.provider === 'bigquery' ? 'bigquery' : 'sqlserver' })
  const isBigQuery = serverType.type === 'bigquery'
  // The cost-prompt choice is the saved entry's (savedCostPrompt below): the form names one only once Advanced Properties
  // changes it, so a remembered or stale value never overwrites "Don't ask again".
  const [bigQuery, setBigQuery] = useState<BigQueryConnectionOptions>(() => initial.provider === 'bigquery' ? withoutCostPreferences(initial) : bigQueryDefaults())
  const currentBigQuery = useRef(bigQuery)
  currentBigQuery.current = bigQuery
  const [bigQueryLibrary, setBigQueryLibrary] = useState<BigQueryLibraryView>({ profiles: [] })
  const [bigQuerySelectedId, setBigQuerySelectedId] = useState<string>()
  // The picked key file's name; a saved profile's comes with the library.
  const [pickedKeyName, setPickedKeyName] = useState<{ keyFile: string; name: string }>()
  // A federation configuration whose token file the user has not confirmed yet.
  const [sourcePrompt, setSourcePrompt] = useState<PickedKeyFile>()
  const bigQueryEdited = useRef(false)
  // Of the settings that do not say which connection this is (`connectionKey`), the ones the user set in this form.
  const bigQueryOwn = useRef(new Set<'location' | 'maximumBytesBilled'>())
  // Those settings as the form began, shown again whenever its settings name no other saved entry.
  const bigQueryBegan = useRef<Pick<BigQueryConnectionOptions, 'location' | 'maximumBytesBilled'>>(bigQuery)
  // The form as editing began; its shape is taken when compared, against the saved choices as they are then.
  const bigQueryBaseline = useRef<{ readonly options: BigQueryConnectionOptions; readonly autoReconnect: ConnectionDetails['autoReconnect'] } | undefined>(undefined)
  // A dialog opened with nothing chosen (no target, the default form) takes the type of the connection used last.
  const fresh = useRef(!initialTargetId && initialAutoReconnect === undefined && !initialEngine && initial.provider !== 'bigquery' && shape({ ...initial, password: '' }, 'inherit') === shape(connectionDefaults(platform), 'inherit'))
  const [autoReconnect, setAutoReconnect] = useState(initial.provider === 'bigquery' ? 'inherit' : initialAutoReconnect ?? 'inherit')
  // BigQuery's Reconnect on startup, apart from SQL Server's: switching Server type keeps each type's own.
  const [bigQueryReconnect, setBigQueryReconnect] = useState<ConnectionDetails['autoReconnect']>(initial.provider === 'bigquery' ? initialAutoReconnect ?? 'inherit' : 'inherit')
  const [library, setLibrary] = useState<ConnectionLibrary>({ version: 1, profiles: [] })
  // The entries with a remembered password (ids only: the password stays in main), and whether the OS can protect one.
  const [savedIds, setSavedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [persistedRejectedIds, setPersistedRejectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [storage, setStorage] = useState<SecretStorageState>()
  const [remember, setRemember] = useState(false)
  const rememberEdited = useRef(false)
  const [showPassword, setShowPassword] = useState(false)
  const [identity, setIdentity] = useState('Current Windows user')
  // Off Windows: the Kerberos principal Windows Authentication signs in with, while there is a valid ticket.
  const [principal, setPrincipal] = useState<string>()
  const [loaded, setLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const [tab, setTab] = useState<'history' | 'browse'>('history')
  const [scope, setScope] = useState<'local' | 'network' | 'registered'>('local')
  const [filter, setFilter] = useState('')
  const [servers, setServers] = useState<DiscoveredServer[]>([])
  const [browseBusy, setBrowseBusy] = useState(false)
  const [browseNote, setBrowseNote] = useState('')
  const [pendingConnectLabel, setPendingConnectLabel] = useState<string>()
  const busy = pendingConnectLabel !== undefined
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(initialFailure?.error ?? '')
  // The failed connection's code and details, shown only while its message is the dialog's error.
  // `options` is SQL Server's form, which the certificate fixes change; a BigQuery failure has none.
  const [failure, setFailure] = useState<{ error: string; code?: ErrorCode; details?: ErrorDetails; server: string; options?: ConnectionOptions; checking?: 'test' | 'save' } | undefined>(() =>
    initialFailure && { ...initialFailure, ...(initial.provider === 'bigquery' ? { server: initial.project } : { server: initial.server, options: initial }) })
  // Test Connection, or Save checking a typed password before it remembers it: the form locks as for Connect.
  const [testing, setTesting] = useState<{ kind: 'test' | 'save'; server: string }>()
  const testRequest = useRef<string | undefined>(undefined)
  // A passed test's report, shown at Connect until the form changes.
  const [tested, setTested] = useState<{ text: string; warning?: string }>()
  const failureBox = useRef<HTMLDivElement>(null)
  const [said, setSaid] = useState<{ readonly text: string; readonly warning?: boolean }>({ text: initialFailure?.passwordForgotten ? forgottenNotice : initialFailure?.credentialRejected ? rejectedNotice : '', warning: true })
  const notice = said.text
  const setNotice = (text: string) => setSaid({ text })
  /** Something was refused, lost or left to do. */
  const warn = (text: string) => setSaid({ text, warning: true })
  const [rejectedBindings, setRejectedBindings] = useState<ReadonlySet<string>>(() =>
    initialFailure?.credentialRejected && !initialFailure.passwordForgotten && initial.provider !== 'bigquery'
      ? new Set([credentialBinding(initial)])
      : new Set())
  // Inline Change Password panel when SQL Server returns 18487 (expired) or 18488 (must change at first login).
  const [changePasswordPrompt, setChangePasswordPrompt] = useState<{
    readonly code: 18487 | 18488
    readonly options: ConnectionOptions
    readonly hadSavedPassword: boolean
    readonly profileId?: string
    readonly targetId?: string
  } | undefined>(() => {
    if (initial.provider === 'bigquery') return undefined
    const code = passwordChangeRequired(initial, initialFailure?.details)
    return code ? { code, options: { ...initial, password: '' }, hadSavedPassword: false, targetId: initialTargetId } : undefined
  })
  const [currentPasswordInput, setCurrentPasswordInput] = useState('')
  const [newPasswordInput, setNewPasswordInput] = useState('')
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('')
  const [showCurrentPassword, setShowCurrentPassword] = useState(false)
  const [showNewPassword, setShowNewPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  /** What the panel's fields still need, in the one line kept for it, or that its change was stopped. */
  const [changePasswordNote, setChangePasswordNote] = useState<{ readonly field?: 'current' | 'new' | 'confirm'; readonly text: string }>()
  const [changePasswordError, setChangePasswordError] = useState('')
  const [changePasswordDetails, setChangePasswordDetails] = useState<ErrorDetails>()
  const changePasswordRequest = useRef<string | undefined>(undefined)
  const changePasswordBox = useRef<HTMLElement>(null)
  /** The field a refused or stopped change goes back to. */
  const passwordFieldAfter = useRef<string>(undefined)
  const changePasswordStopButton = useRef<HTMLButtonElement>(null)
  const [busyNotice, setBusyNotice] = useState('')
  const [lastRemoved, setLastRemoved] = useState<RemovedEntry>()
  const [databases, setDatabases] = useState<DatabaseInfo[]>([])
  const [dbBusy, setDbBusy] = useState(false)
  const [dbNote, setDbNote] = useState<LoadNote>(noLoadNote)
  // A failed Load databases' details, shown under its note as a failed Connect shows them under its error.
  const [dbDetails, setDbDetails] = useState<ErrorDetails>()
  const [properties, setProperties] = useState<'properties' | 'advanced' | 'string'>('properties')
  const [preview, setPreview] = useState('')
  const [copiedString, setCopiedString] = useState(false)
  const [pasteInput, setPasteInput] = useState('')
  // What Cancel or an incoming target switch asks about (Save / Don't Save / Cancel): unsaved edits to a saved entry, or (no target) a new connection.
  const [confirmClose, setConfirmClose] = useState<{ target?: ConnectionProfile; bigQueryTarget?: BigQueryConnectionProfile; type: ProviderId; next: AfterForm }>()
  /** A saved connection chosen in an answered question, loaded once what the answer saved shows. */
  const [rowNext, setRowNext] = useState<RowChoice & { readonly loaded?: boolean }>()
  // The user changed the form since it was opened, chosen, saved, reset or pointed at another server.
  const edited = useRef(false)
  // The saved entry the form named, and the form itself, just before the first edit since it was opened, chosen, saved,
  // reset or pointed at another server.
  const editBase = useRef<string | undefined>(undefined)
  const baseline = useRef<{ options: ConnectionOptions; autoReconnect: ConnectionDetails['autoReconnect'] } | undefined>(undefined)
  // The form as it was opened, chosen, saved or reset, and whether the user changed it since (pointing it at another
  // server included): a new connection with changes is not closed without asking either.
  const [opened] = useState(() => shape({ ...sqlInitial, password: '' }, initialAutoReconnect ?? 'inherit'))
  const pristine = useRef(opened)
  const touched = useRef(false)
  const [dialogWidth, setDialogWidth] = useState<number>(dialogWindowKinds.connect.width)
  const [railWidth, setRailWidth] = useState(() => loadRailWidth(dialogWindowKinds.connect.width))
  const [dragRailWidth, setDragRailWidth] = useState<number | undefined>(undefined)
  // Lifted Advanced drafts so switching tabs preserves invalid values and errors.
  const [sqlAdvancedDraft, setSqlAdvancedDraft] = useState<SqlAdvancedDraft>({})
  const sqlAdvancedEdited = useRef(new Set<string>())
  const [bigQueryAdvancedDraft, setBigQueryAdvancedDraft] = useState<BigQueryAdvancedDraft>(() => bigQueryAdvancedDraftFrom(initial.provider === 'bigquery' ? initial : bigQueryDefaults()))
  const prevRequestSeq = useRef(incomingRequest?.seq ?? 0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pendingFavoriteFocus = useRef<string | undefined>(undefined)
  const dialog = useRef<HTMLFormElement | null>(null)
  const [formElement, setFormElement] = useState<HTMLFormElement | null>(null)
  const setDialogRef = useCallback((el: HTMLFormElement | null) => { dialog.current = el; setFormElement(el) }, [])
  const focusedInitial = useRef(false)
  const [returnFocus] = useState(focusToReturn)
  const sourcesPane = useRef<HTMLDivElement>(null)
  const filterInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const currentOptions = useRef(options)
  currentOptions.current = options
  const dbRequest = useRef(0)
  const browseRequest = useRef(0)
  const dbLoadedKey = useRef('')
  // Which labels are the user's, and what the others follow as the settings change. A target or an explicit preference owns
  // Reconnect on startup: a late library read cannot replace it.
  const [labelsOf] = useState(() => new ConnectLabels(beginSql(sqlInitial, initial.provider !== 'bigquery' && (!!initialTargetId || initialAutoReconnect !== undefined) ? initialAutoReconnect ?? 'inherit' : undefined)))
  const [bigQueryLabelsOf] = useState(() => new ConnectLabels(beginBigQuery(bigQuery, initial.provider === 'bigquery' && (!!initialTargetId || initialAutoReconnect !== undefined) ? initialAutoReconnect ?? 'inherit' : undefined)))
  // The server for which the user set (or cleared) Environment; for any other server the saved entry the form names
  // supplies it, so a typed server keeps its label, and a connect without one keeps the entry's (setsEnvironment).
  const ownsEnvironment = () => labelsOf.owns('environment', labelPlace(currentOptions.current.server))
  const entryKeys = useMemo(() => new Map(library.profiles.map(profile => [profile.id, entryKey(profile.options)])), [library])
  const entry = useMemo(() => savedEntry(library.profiles, entryKeys, options, selectedId), [library, entryKeys, options, selectedId])
  // The chosen row, until the settings name another entry: the form then shows that one, and Save or Connect is about it.
  const selected = entry && entry.id !== selectedId ? undefined : library.profiles.find(profile => profile.id === selectedId)
  const locked = busy || saving || !!testing || changingPassword || !!reviewOpen
  const auth = authenticationCatalog[options.authentication]
  const [missingServerAttempts, setMissingServerAttempts] = useState(0)
  // Focus after switching back from Advanced or Connection String, including on repeated attempts.
  useLayoutEffect(() => {
    if (missingServerAttempts) dialog.current?.querySelector<HTMLInputElement>('#connect-server')?.focus()
  }, [missingServerAttempts])
  const authReady = !requiresUser(options.authentication) || !!options.username?.trim()
  // The request Stop cancels: the running connect's, and the running Load databases' (cancelled when the form changes).
  const connectRequest = useRef<string | undefined>(undefined)
  const targetAttempt = useRef<ConnectionAttempt | undefined>(undefined)
  const connectAbort = useRef<AbortController | undefined>(undefined)
  const databasesRequest = useRef<string | undefined>(undefined)
  // The running Load databases, which Test Connection and Save's check wait for rather than signing in beside it.
  const databasesRun = useRef<Promise<void> | undefined>(undefined)
  // Remembered passwords the server rejected while the dialog was open; a check waiting on Load databases reads it.
  const rejections = useRef(0)
  // Checks Stop ended before they sent their request.
  const stopped = useRef(new Set<string>())
  const stopButton = useRef<HTMLButtonElement>(null)
  const connectButton = useRef<HTMLButtonElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const wasReviewOpen = useRef(false)
  const stopFocusedForReview = useRef(false)
  const redirectStopToConnect = useRef(false)
  const focusPasswordAfter = useRef(false)
  const passwordReturnButton = useRef<'connect' | 'save'>('connect')
  const databasesButton = useRef<HTMLButtonElement>(null)
  // The entry whose remembered password main would use for this form: Password left empty sends that entry's id.
  const match = rememberedProfile(library.profiles, savedIds, options, selectedId)
  const passwordShown = usesPassword(options.authentication)
  const savedPasswordRejected = !!match && (persistedRejectedIds.has(match.id) || rejectedBindings.has(credentialBinding(options)))
  const hasSavedPassword = !options.password && !!match && !savedPasswordRejected
  const rememberable = canRememberPassword(options.authentication) && !!storage?.available
  const storageNote = canRememberPassword(options.authentication) && storage && !storage.available ? storageNotes[storage.reason ?? 'unavailable'] : ''
  function showLibrary(view: ConnectionLibraryView & { bigQuery?: BigQueryLibraryView; bigQueryUnreadable?: true }) {
    connectionFolders.setSaved(view)
    setLibrary(view.library)
    setSavedIds(new Set(view.savedPasswords))
    setPersistedRejectedIds(new Set(view.rejectedPasswords ?? []))
    if (view.bigQuery) setBigQueryLibrary(view.bigQuery)
  }
  // The saved entry the form names: the chosen one, or the one whose project, dataset and credential were typed.
  const bigQueryMatches = useMemo(() => {
    const key = bigQueryKey(bigQuery)
    return key === undefined ? [] : bigQueryLibrary.profiles.filter(profile => bigQueryKey(profile.options) === key)
  }, [bigQueryLibrary, bigQuery])
  const bigQueryEntry = matchingAlias(bigQueryMatches, bigQuery, bigQuerySelectedId)
  const bigQuerySelected = bigQueryEntry && bigQueryEntry.id !== bigQuerySelectedId ? undefined : bigQueryLibrary.profiles.find(profile => profile.id === bigQuerySelectedId)
  const bigQuerySavedCostPrompt = savedCostPrompt(bigQueryLibrary.profiles, bigQuery)
  const bigQuerySavedCostThreshold = savedCostThreshold(bigQueryLibrary.profiles, bigQuery)
  const bigQueryKeyName = bigQuery.keyFile ? pickedKeyName?.keyFile === bigQuery.keyFile ? pickedKeyName.name : bigQueryLibrary.profiles.find(profile => profile.options.keyFile === bigQuery.keyFile)?.keyFileName : undefined
  const bigQueryLists = useBigQueryLists(bigQuery, alive, isBigQuery)
  const sqlAdvancedErrors = useMemo(() => {
    const errors: Partial<Record<keyof AdvancedConnectionOptions, string>> = {}
    for (const [key, item] of Object.entries(sqlAdvancedDraft) as [keyof AdvancedConnectionOptions, { readonly raw: string; readonly badInput?: boolean }][]) {
      if (!item) continue
      const checked = validateSqlAdvancedNumber(key, item.raw, item.badInput)
      if (!checked.ok) errors[key] = checked.error
    }
    return errors
  }, [sqlAdvancedDraft])
  const sqlAdvancedErrorEntry = (Object.entries(sqlAdvancedErrors) as [keyof AdvancedConnectionOptions, string][])[0]
  const sqlAdvancedError = sqlAdvancedErrorEntry?.[1] ?? ''
  const bigQueryAdvancedError = useMemo(() => bigQueryAdvancedValidationError(bigQueryAdvancedDraft), [bigQueryAdvancedDraft])
  const activeAdvancedError = isBigQuery ? bigQueryAdvancedError : sqlAdvancedError
  const bigQueryProblem = isBigQuery ? bigQueryConnectProblem(bigQuery) : undefined
  const ready = isBigQuery ? !bigQueryProblem && !bigQueryAdvancedError : authReady && !sqlAdvancedError
  const unavailableReasonId = useId()
  const connectUnavailableReason = activeAdvancedError
    || (changePasswordPrompt ? 'Finish changing the password first.' : '')
    || (!loaded ? 'Loading saved connections…' : '')
    || bigQueryProblem
    || (!isBigQuery && !authReady ? 'Enter a login name to connect.' : '')

  /** The open connections: the entries they were made from, and their labels by the settings they were made with. */
  const liveTargets = useMemo(() => {
    const profileIds = new Set<string>(), labels = new Map<string, FormLabels | undefined>()
    const liveTargetIds = new Set(liveConnections.filter(c => isLiveConnection(c) && c.targetId).map(c => c.targetId!))
    for (const target of connectionTargets) {
      if (!liveTargetIds.has(target.id)) continue
      if (target.credential?.profileId) profileIds.add(target.credential.profileId)
      const k = entryKey(target.options as ProviderConnectionOptions)
      if (k && !labels.has(k)) labels.set(k, connections.details(target.id))
    }
    return { profileIds, labels }
  }, [connections, liveConnections, connectionTargets])

  /** Main forgot every remembered password for these credentials, which SQL Server rejected. `moveFocus`: to the Password field, once it is enabled. */
  function passwordRejected(moveFocus = true) {
    rejections.current++
    const binding = credentialBinding(currentOptions.current)
    setSavedIds(current => new Set([...current].filter(id => { const profile = library.profiles.find(item => item.id === id); return !!profile && credentialBinding(profile.options) !== binding })))
    setPersistedRejectedIds(current => new Set([...current].filter(id => { const profile = library.profiles.find(item => item.id === id); return !!profile && credentialBinding(profile.options) !== binding })))
    setRejectedBindings(current => { if (!current.has(binding)) return current; const next = new Set(current); next.delete(binding); return next })
    setRemember(false); warn(forgottenNotice)
    if (moveFocus && !changePasswordPrompt) focusPasswordAfter.current = true
  }
  /** Main quarantined this remembered credential without erasing ciphertext (SQL 18456). */
  function credentialQuarantined(target: ConnectionOptions = currentOptions.current, moveFocus = true) {
    rejections.current++
    const binding = credentialBinding(target)
    setRejectedBindings(current => new Set([...current, binding]))
    warn(rejectedNotice)
    if (moveFocus && !changePasswordPrompt) focusPasswordAfter.current = true
  }
  function stopChangePassword() {
    const id = changePasswordRequest.current
    changePasswordRequest.current = undefined
    if (id) void window.varia.cancelConnectionRequests([id]).catch(() => {})
  }
  function openChangePassword(code: 18487 | 18488, targetOptions: ConnectionOptions, savedProfileId?: string, targetId?: string) {
    setProperties('properties')
    setChangePasswordPrompt({ code, options: targetOptions, hadSavedPassword: !targetOptions.password && !!savedProfileId, profileId: savedProfileId, targetId })
    setCurrentPasswordInput(''); setNewPasswordInput(''); setConfirmPasswordInput('')
    setShowCurrentPassword(false); setShowNewPassword(false); setShowConfirmPassword(false)
    setChangePasswordNote(undefined); setChangePasswordError(''); setChangePasswordDetails(undefined)
    setTimeout(() => {
      changePasswordBox.current?.scrollIntoView({ block: 'nearest' })
      const selector = !targetOptions.password && !savedProfileId ? '#connect-current-password' : '#connect-new-password'
      dialog.current?.querySelector<HTMLInputElement>(selector)?.focus()
    }, 0)
  }
  function closeChangePassword(restoreFocus = false) {
    stopChangePassword()
    setChangePasswordPrompt(undefined)
    setCurrentPasswordInput(''); setNewPasswordInput(''); setConfirmPasswordInput('')
    setShowCurrentPassword(false); setShowNewPassword(false); setShowConfirmPassword(false)
    setChangePasswordNote(undefined); setChangePasswordError(''); setChangePasswordDetails(undefined)
    if (restoreFocus) setTimeout(() => dialog.current?.querySelector<HTMLInputElement>('#connect-password')?.focus(), 0)
  }
  // SSMS shows the identity integrated authentication uses: DOMAIN\user on Windows, the ticket's principal elsewhere
  // (the OS user name without one). Microsoft Entra Integrated signs in as the Windows user.
  const integratedUser = principal ?? identity
  const identityOf = (authentication: AuthenticationMode) => authentication === 'windows' ? integratedUser : identity
  const authNote = options.authentication === 'entraMfa' ? 'Sign in with your web browser when you connect.'
    : options.authentication === 'entraIntegrated' && platform !== 'win32' ? 'Microsoft Entra Integrated needs Windows. On Linux and macOS use Microsoft Entra MFA or Microsoft Entra Default.' : ''
  /** Stops a Load databases that no longer matches the form, or whose dialog closed. */
  function cancelDatabases() {
    const id = databasesRequest.current
    databasesRequest.current = undefined
    if (id) void window.varia.cancelConnectionRequests([id]).catch(() => {})
  }
  /** Loading the list opens a browser sign-in, so only the button starts it, and it can be stopped. */
  const databasesNeedBrowser = options.authentication === 'entraMfa'
  const databasesSigningIn = dbBusy && databasesNeedBrowser && !isBigQuery
  function stopDatabases() { dbRequest.current++; cancelDatabases(); setDbBusy(false); setDbNote({ text: databasesCancelled }) }
  /** Stops Test Connection, or Save's password check. */
  function stopTest() {
    const id = testRequest.current
    if (!id) return
    stopped.current.add(id)
    // A Load databases the check waits for ends too, quietly: it is not a failure, and focusing the field loads again.
    if (databasesRequest.current) { dbRequest.current++; cancelDatabases(); setDbBusy(false) }
    void window.varia.cancelConnectionRequests([id]).catch(() => {})
  }
  /** Stop: the connect ends at once, even while it waits for a Microsoft Entra sign-in in the web browser. */
  function stop() {
    if (alive.current && connectAbort.current) onStop?.()
    connectAbort.current?.abort()
    if (targetAttempt.current) connections.cancelAttempt(targetAttempt.current)
    const id = connectRequest.current
    if (id) void window.varia.cancelConnectionRequests([id]).catch(() => {})
  }
  const [identityLookup] = useState(() => new IntegratedIdentityLookup(platform, () => window.varia.integratedIdentity(), value => { if (alive.current) setPrincipal(value) }))

  useEffect(() => {
    alive.current = true
    void window.varia.loadConnectionLibrary().then(result => {
      if (!alive.current) return
      const value = unwrap(result)
      showLibrary(value); setStorage(value.passwordStorage); setIdentity(value.windowsIdentity)
      setSaid(current => ({ text: [current.text === forgottenNotice || current.text === rejectedNotice ? current.text : '', value.warning, value.passwordWarning].filter(Boolean).join(' '), warning: true })); setLoaded(true)
      if (fresh.current && !touched.current) setServerType({ type: lastServerType(value.library.profiles, value.bigQuery.profiles) })
    }).catch(reason => { if (alive.current) { setError(message(reason)); setLoaded(true) } })
    return () => {
      alive.current = false; dbRequest.current++; browseRequest.current++
      clearTimeout(copyTimer.current)
      cancelDatabases(); stopTest(); stopChangePassword(); stop()
    }
  }, [])
  // A prefilled login may still have a usable password in History. Wait for that answer before placing focus.
  const passwordMissing = !initialFailure && !isBigQuery && passwordShown && !!options.server.trim() && !!options.username?.trim()
    && !options.password && !hasSavedPassword
  useEffect(() => {
    if (!formElement || focusedInitial.current) return
    if ((changePasswordPrompt || fresh.current || passwordMissing) && !loaded) return
    focusedInitial.current = true
    const activeEl = formElement.ownerDocument.activeElement
    if (activeEl && activeEl !== formElement && formElement.contains(activeEl)) return
    const selector = changePasswordPrompt
      ? (formElement.querySelector('#connect-current-password') ? '#connect-current-password' : '#connect-new-password')
      : isBigQuery ? '#connect-bq-project'
        : (passwordMissing || initialFailure?.credentialRejected || initialFailure?.passwordForgotten) && formElement.querySelector('#connect-password') ? '#connect-password' : '#connect-server'
    formElement.querySelector<HTMLInputElement>(selector)?.focus()
  }, [formElement, isBigQuery, changePasswordPrompt, loaded, passwordMissing])
  useEffect(() => () => returnFocusBeside(returnFocus, '[data-connect-dialog]', () => documents.focusActive()), [returnFocus, documents])

  // Track dialog width before first paint for safe rail clamping and responsive stacking inside resized OS window.
  useLayoutEffect(() => {
    if (!formElement) return
    const updateWidth = () => {
      const next = formElement.clientWidth
      if (next > 0) setDialogWidth(next)
    }
    updateWidth()
    const observer = observeResize(formElement, updateWidth)
    return () => observer.dispose()
  }, [formElement])

  function applyIncomingRequest(request: ConnectIncomingRequest) {
    onAcceptRequest?.(request)
    const nextOptions = request.options
    if (!nextOptions) return
    if (nextOptions.provider === 'bigquery') {
      const nextBq = withoutCostPreferences(nextOptions)
      setServerType({ type: 'bigquery' })
      setBigQuery(nextBq)
      setBigQueryReconnect(request.autoReconnect ?? 'inherit')
      setBigQuerySelectedId(undefined)
      setBigQueryFolderDraft(undefined)
      setBigQueryAdvancedDraft(bigQueryAdvancedDraftFrom(nextBq))
      beginBigQueryForm(nextBq, request.targetId || request.autoReconnect !== undefined ? request.autoReconnect ?? 'inherit' : undefined)
    } else {
      const nextSql: ConnectionOptions = { ...nextOptions, password: '' }
      const nextReconnect = request.autoReconnect ?? 'inherit'
      setServerType({ type: 'sqlserver' })
      setOptions(nextSql)
      setAutoReconnect(nextReconnect)
      setSelectedId(undefined)
      setSqlFolderDraft(undefined)
      rememberEdited.current = false
      setShowPassword(false)
      setSqlAdvancedDraft({})
      sqlAdvancedEdited.current.clear()
      labelsOf.begin(beginSql(nextSql, request.targetId || request.autoReconnect !== undefined ? nextReconnect : undefined))
      startAfresh()
      settle(nextSql, nextReconnect)
      setRemember(!!rememberedProfile(library.profiles, savedIds, nextSql))
    }
    setProperties('properties')
    setError(''); setNotice(''); setBusyNotice(''); setTested(undefined); setFailure(undefined); setLastRemoved(undefined)
    setTimeout(() => { dialog.current?.querySelector<HTMLInputElement>(nextOptions.provider === 'bigquery' ? '#connect-bq-project' : '#connect-server')?.focus() }, 0)
  }

  // Handle Reconnect / F5 / Activity Monitor requests while the Connect OS window is already open:
  // report a short notice when busy or awaiting confirmation so an ignored request never vanishes silently,
  // and ask before dropping unsaved edits only for the server type whose fields will be overwritten.
  useEffect(() => {
    if (!incomingRequest || incomingRequest.seq === prevRequestSeq.current) return
    prevRequestSeq.current = incomingRequest.seq
    if (locked || reviewOpen || !!sourcePrompt || !!confirmClose || !!changePasswordPrompt || !!connectRequest.current || !!testRequest.current) {
      setBusyNotice(busyRequestNotice(incomingRequest.kind))
      return
    }
    setBusyNotice('')
    if (incomingRequest.options) proceedAfter(incomingRequest, incomingRequest.options.provider === 'bigquery' ? 'bigquery' : 'sqlserver')
    else onAcceptRequest?.(incomingRequest)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingRequest])

  useEffect(() => { identityLookup.authenticationChanged(options.authentication) }, [identityLookup, options.authentication])
  // After every render, and before it is painted: whatever changed the settings, no label of another connection stays. Settings
  // no longer in History are still an open connection's, which Connect would reuse: its labels are the ones to show.
  useLayoutEffect(() => {
    const key = entryKey(options), recorded = entry ?? (key === undefined ? undefined : library.profiles.find(profile => entryKeys.get(profile.id) === key))
    const { autoReconnect: reconnect, ...patch } = labelsOf.follow({ ...options, autoReconnect }, { key, place: labelPlace(options.server), entry: entryLabels(entry), recorded: entryLabels(recorded) ?? (key === undefined ? undefined : liveTargets.labels.get(key)), opened: !!initialTarget(options) })
    if (reconnect) setAutoReconnect(reconnect)
    if (Object.keys(patch).length) setOptions(current => ({ ...current, ...patch }))
  })
  useLayoutEffect(() => {
    const key = bigQueryKey(bigQuery)
    const { autoReconnect: reconnect, ...patch } = bigQueryLabelsOf.follow({ ...bigQuery, autoReconnect: bigQueryReconnect }, { key, place: labelPlace(bigQuery.project), entry: entryLabels(bigQueryEntry), recorded: entryLabels(bigQueryEntry ?? bigQueryMatches[0]) ?? (key === undefined ? undefined : liveTargets.labels.get(key)), opened: !!initialBigQueryTarget(bigQuery) })
    if (reconnect) setBigQueryReconnect(reconnect)
    // Location and Maximum bytes billed follow the entry too, so what Connect sends is always what the form shows.
    const { location, maximumBytesBilled } = bigQueryLabelsOf.beganAt(key) ? bigQueryBegan.current : (bigQueryEntry ?? bigQueryMatches[0])?.options ?? bigQueryBegan.current
    if (!bigQueryOwn.current.has('location') && location !== bigQuery.location) Object.assign(patch, { location })
    if (!bigQueryOwn.current.has('maximumBytesBilled') && maximumBytesBilled !== bigQuery.maximumBytesBilled) { Object.assign(patch, { maximumBytesBilled }); showBigQueryCap(maximumBytesBilled) }
    if (Object.keys(patch).length) setBigQuery(current => ({ ...current, ...patch }))
  })
  // Connect disables the form, so focus moves to Stop, where Escape and Enter still reach the dialog, and back to Connect after.
  useEffect(() => {
    if (busy) { passwordReturnButton.current = 'connect'; stopButton.current?.focus() }
    else if (focusPasswordAfter.current) return
    else if ((dialog.current?.ownerDocument.activeElement ?? null) === stopButton.current) connectButton.current?.focus()
  }, [busy])
  // ConnectionDetailsDialog opens while focus is on Stop, which turns back into Cancel before review closes.
  // Redirect focus from Cancel back to Connect when review closes with Connect still open.
  useLayoutEffect(() => {
    const opened = !wasReviewOpen.current && !!reviewOpen
    const closed = wasReviewOpen.current && !reviewOpen
    wasReviewOpen.current = !!reviewOpen
    if (opened) {
      stopFocusedForReview.current = busy || (dialog.current?.ownerDocument.activeElement ?? null) === stopButton.current
      return
    }
    if (!closed) return
    const shouldRedirect = stopFocusedForReview.current
    stopFocusedForReview.current = false
    if (!shouldRedirect || busy || testing?.kind === 'save') return
    // Focus Connect before useKeepFocus runs, then catch ConnectionDetailsDialog's single returnFocusTo(stopButton) after flushSync.
    connectButton.current?.focus()
    redirectStopToConnect.current = true
    const timer = setTimeout(() => { redirectStopToConnect.current = false }, 0)
    return () => { redirectStopToConnect.current = false; clearTimeout(timer) }
  }, [reviewOpen, busy, testing?.kind])
  // When a saved password is refused during Connect, Test, or Load databases, focus the now-empty Password field once enabled,
  // or restore focus off Cancel when on another tab where the Password field is not mounted.
  useEffect(() => {
    if (!focusPasswordAfter.current || locked || changePasswordPrompt || reviewOpen) return
    focusPasswordAfter.current = false
    const input = dialog.current?.querySelector<HTMLInputElement>('#connect-password')
    if (input && !input.disabled) { input.focus(); return }
    if ((dialog.current?.ownerDocument.activeElement ?? null) === stopButton.current) {
      (passwordReturnButton.current === 'save' ? saveButton : connectButton).current?.focus()
    }
  }, [locked, changePasswordPrompt, reviewOpen, rejections.current])
  // After the answer's own render, so the entry just saved and its password are the ones used; Connect then submits the loaded form.
  useEffect(() => {
    if (!rowNext) return
    if (rowNext.loaded) { setRowNext(undefined); connectButton.current?.click(); return }
    const id = entryOf(rowNext.row).id, row = allRows.find(item => entryOf(item).id === id)
    if (row) loadRow(row)
    setRowNext(row && rowNext.connect ? { ...rowNext, loaded: true } : undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowNext])
  // The question opens on the first press of a double-click: the second one lands on it, where it must not answer, and
  // makes the answer connect.
  const rowAsked = !!confirmClose && isRowChoice(confirmClose.next) && !confirmClose.next.connect
  useEffect(() => {
    const doc = formElement?.ownerDocument
    if (!doc || !rowAsked) return
    const press = (event: MouseEvent) => { if (event.detail > 1) event.preventDefault(); else stopWatching() }
    const click = (event: MouseEvent) => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation() } }
    const doubleClick = (event: MouseEvent) => {
      stopWatching()
      event.stopPropagation()
      if (gestures.matches('connections.connect', event)) setConfirmClose(current => current && isRowChoice(current.next) ? { ...current, next: { ...current.next, connect: true } } : current)
    }
    const stopWatching = () => { doc.removeEventListener('mousedown', press, true); doc.removeEventListener('click', click, true); doc.removeEventListener('dblclick', doubleClick, true) }
    doc.addEventListener('mousedown', press, true); doc.addEventListener('click', click, true); doc.addEventListener('dblclick', doubleClick, true)
    return stopWatching
  }, [formElement, rowAsked, gestures])
  // Save's password check disables Save. Focus moves to Cancel, which stops the check, at once: left to the next frame, an
  // Escape pressed meanwhile reaches the page instead of the dialog.
  const checkingSave = testing?.kind === 'save'
  useEffect(() => {
    if (checkingSave) { passwordReturnButton.current = 'save'; stopButton.current?.focus() }
    else if (focusPasswordAfter.current) return
    else if ((dialog.current?.ownerDocument.activeElement ?? null) === stopButton.current && !busy) saveButton.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkingSave])
  // The server's answer takes rows above the panel's buttons, which stay in view.
  useEffect(() => {
    if (changePasswordError) changePasswordBox.current?.lastElementChild?.scrollIntoView?.({ block: 'nearest' })
  }, [changePasswordError])
  // Changing password disables the inline fields and submit button; move focus to Stop so Escape/Enter still reach it,
  // and to the field to correct once they are back.
  useEffect(() => {
    if (changingPassword) { changePasswordStopButton.current?.focus(); return }
    const field = passwordFieldAfter.current
    passwordFieldAfter.current = undefined
    if (field) dialog.current?.querySelector<HTMLInputElement>(field)?.focus()
  }, [changingPassword])
  // Saving disables the button pressed, Remove takes its row away, and a press on the dialog's text would focus the page:
  // focus stays in the dialog, where Escape and Tab reach it.
  useKeepFocus(formElement, !!sourcePrompt || !!reviewOpen || !!confirmClose)
  useEffect(() => {
    const id = pendingFavoriteFocus.current
    if (!id || saving) return
    pendingFavoriteFocus.current = undefined
    const root = dialog.current, doc = root?.ownerDocument
    if (!root || !doc) return
    if (doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== root) return
    const button = [...root.querySelectorAll<HTMLButtonElement>('.favorite-button[data-profile-id]')].find(item => item.dataset.profileId === id)
    button?.focus({ preventScroll: true })
  }, [saving, library, bigQueryLibrary])
  // Choosing an entry with a remembered password checks Remember password, as SSMS does; a typed password keeps the choice.
  useEffect(() => {
    if (!currentOptions.current.password && !rememberEdited.current) setRemember(!!match)
  }, [match?.id])
  useEffect(() => {
    dbRequest.current++; cancelDatabases(); dbLoadedKey.current = ''; setDatabases([]); setDbNote(noLoadNote); setDbDetails(undefined); setDbBusy(false)
  }, [options.server, options.authentication, options.username, options.password, options.encrypt, options.trustServerCertificate, options.hostNameInCertificate, options.advanced])
  useEffect(() => {
    if (tab !== 'browse') return
    // BigQuery's Browse lists projects, loaded once when the tab opens.
    if (serverType.type === 'bigquery') { if (!bigQueryLists.projects.length && !bigQueryLists.projectsBusy) void bigQueryLists.loadProjects(); return }
    if (scope === 'registered') return
    void browse(scope)
    // Only a deliberate tab/scope change or Refresh starts server enumeration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, scope, serverType.type])
  useEffect(() => {
    if (properties !== 'string' || isBigQuery) return
    let cancelled = false
    setPreview(''); setCopiedString(false)
    const timer = setTimeout(() => {
      if (sqlAdvancedError) { setPreview(sqlAdvancedError); return }
      if (!authReady || !options.server.trim()) { setPreview('Enter a server and authentication details to preview the connection string.'); return }
      void window.varia.previewConnection(options).then(result => { if (!cancelled) setPreview(result.ok ? result.value.connectionString : result.error) }).catch(reason => { if (!cancelled) setPreview(message(reason)) })
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [properties, options, authReady, isBigQuery, sqlAdvancedError])

  function changeServer(server: string, patch: Partial<ConnectionOptions> = {}) {
    setSelectedId(undefined)
    if (server.trim()) setMissingServerAttempts(0)
    update({ server, ...patch })
    // Edits so far described another server: neither Cancel nor Connect may carry them to this one's entry. The labels know
    // for themselves which connection they are for.
    startAfresh()
  }
  function markEdited() {
    touched.current = true
    if (!edited.current) { editBase.current = (selected ?? entry)?.id; baseline.current = { options: currentOptions.current, autoReconnect } }
    edited.current = true
  }
  /** The form now matches what was opened, chosen, saved or reset: closing it loses nothing. */
  function settle(from: ConnectionOptions, reconnect: ConnectionDetails['autoReconnect']) {
    pristine.current = shape(from, reconnect); touched.current = false; setMissingServerAttempts(0)
  }
  function startAfresh() { edited.current = false; editBase.current = undefined; baseline.current = undefined }
  /** The saved entry the edits concern: the chosen row, else the starting entry while its settings stand, else (when
   *  editing began on none) the one the form names. Cancel asks about it and Save writes to it. */
  function editedEntry(from: ConnectionOptions = currentOptions.current): ConnectionProfile | undefined { return selected ?? (editBase.current ? baseEntry(from) : entry) }
  /** The entry the edits began on, while the form still has its server, database, login and settings (an alias whose
   *  labels changed is no longer found by them). Other settings make it another entry. */
  function baseEntry(from: ConnectionOptions = currentOptions.current): ConnectionProfile | undefined {
    const base = library.profiles.find(profile => profile.id === editBase.current)
    return base && entryKey(base.options) === entryKey(from) ? base : undefined
  }
  /** What the last action said, once the form or History has moved on from it. */
  function clearOutcome() {
    setError(''); setNotice(''); setBusyNotice(''); setLastRemoved(undefined); setTested(undefined); dropServerTypeNote()
  }
  /** An action that starts, or changes no setting, leaves what else the notice says: a save keeps its answer. */
  function dropCancelledNotice() { setSaid(current => cancelledNotices.includes(current.text) ? { text: '' } : current) }
  /** Undo goes back only from the switch just made. */
  function dropServerTypeNote() { setServerType(current => current.previous ? { type: current.type } : current) }
  function update(patch: Partial<ConnectionOptions>) {
    markEdited()
    setOptions(current => ({ ...current, ...patch }))
    if (changePasswordPrompt && ('server' in patch || 'authentication' in patch || 'username' in patch || 'password' in patch || 'encrypt' in patch || 'trustServerCertificate' in patch || 'hostNameInCertificate' in patch || 'advanced' in patch)) closeChangePassword()
    clearOutcome()
  }
  function editDetails(patch: Partial<Pick<ConnectionOptions, 'displayName' | 'color' | 'environment' | 'readOnly'>>) {
    ownLabels(Object.keys(patch) as FormLabel[])
    update(patch)
  }
  /** The user set or cleared these labels of the SQL Server form. */
  function ownLabels(fields: readonly FormLabel[]) {
    const place = labelPlace(currentOptions.current.server)
    labelsOf.edit(fields, place, !entry && place === connectionDefaults(platform).server)
  }
  function choose(profile: ConnectionProfile) {
    closeChangePassword()
    const chosen = { ...profile.options, password: '' }
    setServerType({ type: 'sqlserver' }); setBigQuerySelectedId(undefined)
    labelsOf.begin(beginSql(chosen, profile.autoReconnect ?? 'inherit')); setSelectedId(profile.id); setOptions(chosen); setAutoReconnect(profile.autoReconnect ?? 'inherit'); setSqlFolderDraft(undefined)
    // Enter selects and submits in one event; remembered credentials must follow the row before the form submits.
    rememberEdited.current = false; setShowPassword(false); setSqlAdvancedDraft({}); sqlAdvancedEdited.current.clear(); startAfresh(); settle(chosen, profile.autoReconnect ?? 'inherit')
    setRemember(!!rememberedProfile(library.profiles, savedIds, chosen, profile.id))
    clearOutcome()
  }
  async function browse(next: 'local' | 'network') {
    const request = ++browseRequest.current
    setBrowseBusy(true); setServers([]); setBrowseNote('')
    try {
      const result = unwrap(await window.varia.discoverServers(next))
      if (!alive.current || request !== browseRequest.current) return
      setServers(result.servers); setBrowseNote(result.warning ?? '')
    } catch (reason) { if (alive.current && request === browseRequest.current) setBrowseNote(message(reason)) }
    finally { if (alive.current && request === browseRequest.current) setBrowseBusy(false) }
  }
  function requireServer(from: ConnectionOptions, trigger: 'action' | 'focus' = 'action'): boolean {
    if (from.server.trim()) return true
    // Tabbing through Database Name should neither flag the server nor pull focus back to it.
    if (trigger === 'action') {
      setProperties('properties')
      setMissingServerAttempts(count => count + 1)
    }
    return false
  }
  async function loadDatabases(trigger: 'action' | 'focus') {
    if (dbBusy || !authReady || sqlAdvancedError || !requireServer(options, trigger)) return
    const key = databasesKey(options), request = ++dbRequest.current, requestId = crypto.randomUUID()
    databasesRequest.current = requestId
    let finished!: () => void
    const run = databasesRun.current = new Promise<void>(resolve => { finished = resolve })
    // Focusing the field is enough to load, so a save's answer and a removal's Undo stay.
    dropCancelledNotice()
    setDbBusy(true); setDbNote(noLoadNote); setDbDetails(undefined)
    // Remember failures too: focusing the field again must not retry a rejected login (lockout policies). Refresh retries.
    const failed = (reason: string, details?: ErrorDetails) => {
      dbLoadedKey.current = key
      setDbNote({ text: 'Could not load databases: ' + reason + ' You can enter a database name manually.', failed: true }); setDbDetails(details)
    }
    try {
      const result = await window.varia.discoverDatabases(options, { ...match ? { profileId: match.id } : {}, requestId })
      if (!alive.current || request !== dbRequest.current) return
      if (!result.ok) {
        failed(result.error, result.details)
        // Focusing Database Name loads the list too, with the form unlocked: the focus must not leave a field being typed in.
        // The button is disabled while it loads, so a press of it leaves the focus on it, or parked on the dialog or the page.
        const doc = dialog.current?.ownerDocument, active = doc?.activeElement ?? null
        const idle = !active || active === doc?.body || active === dialog.current || active === databasesButton.current
        if (result.passwordForgotten) passwordRejected(idle)
        else if (result.credentialRejected) credentialQuarantined(undefined, idle)
        return
      }
      const values = result.value
      setDatabases(values); dbLoadedKey.current = key
      setDbNote({ text: values.length ? values.length === 1 ? '1 database available.' : `${values.length} databases available.` : noDatabases })
    } catch (reason) {
      if (!alive.current || request !== dbRequest.current) return
      failed(message(reason))
    } finally {
      if (databasesRequest.current === requestId) databasesRequest.current = undefined
      if (alive.current && request === dbRequest.current) setDbBusy(false)
      if (databasesRun.current === run) databasesRun.current = undefined
      finished()
    }
  }
  /** The form's options with the environment as stored (a preset by its own name), or undefined after saying why a server,
   *  Custom label or Advanced field cannot be used. */
  function labelledOptions(from: ConnectionOptions = options): ConnectionOptions | undefined {
    if (!requireServer(from)) return undefined
    if (sqlAdvancedErrorEntry) {
      setError(''); setProperties('advanced')
      setTimeout(() => dialog.current?.querySelector<HTMLInputElement>('#advanced-' + sqlAdvancedErrorEntry[0])?.focus(), 0)
      return undefined
    }
    const environment = parseEnvironment(from.environment)
    if (!environment.ok) {
      // The label to fix may be on the Connection Properties tab: switch there and focus it.
      setError(environment.error); setProperties('properties')
      setTimeout(() => dialog.current?.querySelector<HTMLInputElement>('#connect-environment-custom')?.focus(), 0)
      return undefined
    }
    return { ...from, environment: environment.environment }
  }
  /** Writes to History and gives the saved entry's changed labels to the Explorer connections it describes. */
  async function persist(input: ConnectionProfileInput, labelled: ConnectionOptions, id?: string) {
    // Without an id main updates the first entry with these settings: that one's labels are the ones being replaced.
    const previous = input.id ? library.profiles.find(item => item.id === input.id) : library.profiles.find(item => entryKey(item.options) === entryKey(labelled))
    const value = unwrap(await window.varia.saveConnectionProfile(input))
    const saved = id ? value.library.profiles.find(item => item.id === id) : savedEntry(value.library.profiles, new Map(value.library.profiles.map(item => [item.id, entryKey(item.options)])), labelled, input.id)
    if (saved) applySavedDetails(connections, value.library.profiles, saved, previous && detailsOf(previous.options, previous.autoReconnect ?? 'inherit'))
    return { value, savedId: saved?.id }
  }
  /** Saves the form (or a History row's star) to History, and its labels to the Explorer connections it describes. With
   *  `how`, this is Save: the entry stays in History though it never connected, and may remember the checked password. */
  async function saveProfile(favorite?: boolean, registered?: boolean, profile?: ConnectionProfile, how?: { labelled: ConnectionOptions; rememberPassword: boolean; forgetPassword?: boolean }): Promise<ConnectionSaveView | undefined> {
    const labelled = profile ? profile.options : how?.labelled ?? labelledOptions()
    if (!labelled) return undefined
    setSaving(true); clearOutcome()
    try {
      const previous = !profile ? editedEntry(labelled) : undefined
      const previousKey = previous ? connectionFolderMemberKey({ options: previous.options }) : undefined
      const { value, savedId } = await persist({ id: profile?.id ?? previous?.id, options: labelled, favorite, registered, autoReconnect: profile ? profile.autoReconnect ?? 'inherit' : autoReconnect, ...how ? { saved: true, ...how.rememberPassword ? { rememberPassword: true } : how.forgetPassword ? { forgetPassword: true } : {} } : {} }, labelled, profile?.id)
      if (!alive.current) return value
      showLibrary(value)
      if (!profile) {
        const savedProfile = savedId ? value.library.profiles.find(item => item.id === savedId) : undefined
        const nextKey = connectionFolderMemberKey({ options: savedProfile?.options ?? labelled })
        applyDraftFolder(nextKey, sqlFolderDraft, previousKey, value.library.profiles, value.bigQuery?.profiles ?? bigQueryLibrary.profiles)
        setSqlFolderDraft(undefined)
        setSelectedId(savedId); startAfresh(); settle(labelled, autoReconnect); labelsOf.begin(beginSql(labelled, autoReconnect))
      }
      return value
    } catch (reason) { if (alive.current) setError(message(reason)); return undefined }
    finally { if (alive.current) setSaving(false) }
  }
  /**
   * Signs in with the form as it is, as Load databases does, without saving anything or opening a session; the result is
   * the databases the login sees, or undefined after showing why not. For Save (`remember`), main notes the typed
   * password as checked, so the Save that follows may remember it.
   */
  async function check(labelled: ConnectionOptions, kind: 'test' | 'save'): Promise<DatabaseInfo[] | undefined> {
    const requestId = crypto.randomUUID()
    testRequest.current = requestId
    setTesting({ kind, server: labelled.server }); setError(''); setFailure(undefined); setTested(undefined); setBusyNotice(''); setLastRemoved(undefined)
    dropCancelledNotice(); dropServerTypeNote()
    try {
      // One sign-in at a time: a Load databases still running finishes first, so a password it found rejected is
      // forgotten here too and its list cannot overwrite this one. Stop while waiting cancels both.
      if (databasesRun.current) {
        const rejected = rejections.current
        await databasesRun.current
        if (!alive.current) return undefined
        if (testRequest.current !== requestId || stopped.current.has(requestId)) { setNotice(kind === 'save' ? saveCancelledNotice : testCancelledNotice); return undefined }
        // The remembered password this check would use was just rejected and forgotten: signing in again without it
        // would only add a failed login (lockout policies). The notice asks for the password.
        if (rejections.current !== rejected && !labelled.password) { focusPasswordAfter.current = true; return undefined }
      }
      // The entry remembered for these settings, not the form's as rendered: a certificate retry changes them in the same
      // click, and a stale id would sign in with no password.
      const saved = rememberedProfile(library.profiles, savedIds, labelled, selectedId)
      const result = await window.varia.discoverDatabases(labelled, { ...saved ? { profileId: saved.id } : {}, requestId, ...kind === 'save' ? { remember: true } : {} })
      if (!alive.current) return undefined
      if (result.ok) return result.value
      if (result.code === 'CANCELLED') { setNotice(kind === 'save' ? saveCancelledNotice : testCancelledNotice); return undefined }
      setError(result.error); setFailure({ error: result.error, code: result.code, details: result.details, server: labelled.server, options: labelled, checking: kind })
      const changeCode = passwordChangeRequired(labelled, result.details)
      if (changeCode) openChangePassword(changeCode, labelled, saved?.id, matchingTarget(labelled))
      if (result.passwordForgotten) passwordRejected()
      else if (result.credentialRejected) credentialQuarantined(labelled)
    } catch (reason) { if (alive.current) { setError(message(reason)); setFailure(undefined) } }
    finally {
      // Only the check still running owns the lock: a stale one finishing must not unlock the form under it.
      stopped.current.delete(requestId)
      if (testRequest.current === requestId) { testRequest.current = undefined; if (alive.current) setTesting(undefined) }
    }
    return undefined
  }
  /** Test Connection: reports at Connect whether the form signs in, and fills the database list as Load databases does. */
  async function testConnection(chosen: ConnectionOptions = options) {
    if (locked || !loaded || !authReady || sqlAdvancedError) return
    const labelled = labelledOptions(chosen)
    if (!labelled) return
    const values = await check(labelled, 'test')
    if (!values || !alive.current) return
    setDatabases(values); setDbNote(noLoadNote); setDbDetails(undefined); dbLoadedKey.current = databasesKey(labelled)
    const login = labelled.authentication === 'windows' ? integratedUser : labelled.authentication === 'sql' || labelled.authentication === 'entraPassword' ? labelled.username : undefined
    const visible = values.length === 1 ? '1 database is visible.' : `${values.length} databases are visible.`
    const database = labelled.database.trim()
    const missing = database && !values.some(value => value.name.toLowerCase() === database.toLowerCase())
    setTested({ text: `Connected to ${labelled.server}${login ? ` as ${login}` : ''}. ${visible}`, ...missing ? { warning: `${database} is not among the databases this login can see.` } : {} })
  }
  /** Save: settings and labels to History. A typed password with Remember password checked is checked with the server
   *  first and remembered; if the check fails nothing is saved. Resolves 'saved', 'warned' when the settings were saved
   *  but a password could not be kept or forgotten as asked, the new settings dropped the remembered one, or Object
   *  Explorer connections need the new one (the notice says so), or false when nothing was saved. */
  async function save(chosen: ConnectionOptions = options): Promise<'saved' | 'warned' | false> {
    if (locked || !loaded) return false
    if (isBigQuery) return bigQueryReady(bigQuery) ? saveBigQuery(undefined, undefined, 'save') : false
    const labelled = labelledOptions(chosen)
    if (!labelled) return false
    const typed = usesPassword(labelled.authentication) && !!labelled.password
    const rememberPassword = typed && remember && rememberable
    // Unchecking Remember password and saving forgets the saved one, as Connect does (a typed one is not kept either).
    const forgetPassword = rememberEdited.current && !remember && rememberable && !!match
    // A new password gets a new revision: Object Explorer targets holding the old one ask for it again, as after Connect.
    const target = editedEntry(labelled)
    const inUse = rememberPassword && passwordInUse(labelled, target?.id)
    // The entry's remembered password is for its old login settings: other ones (Trust server certificate, Encrypt, ...)
    // leave it behind, so Save says so rather than dropping it silently.
    const hadPassword = !!target && savedIds.has(target.id) && !forgetPassword && credentialBinding(target.options) !== credentialBinding(labelled)
    if (rememberPassword && !await check(labelled, 'save')) return false
    const value = await saveProfile(undefined, undefined, undefined, { labelled, rememberPassword, forgetPassword })
    if (!value || !alive.current) return value ? 'saved' : false
    if (value.passwordSaved) {
      const binding = credentialBinding(labelled)
      setRejectedBindings(current => { if (!current.has(binding)) return current; const next = new Set(current); next.delete(binding); return next })
      setOptions(current => ({ ...current, password: '' })); rememberEdited.current = false; setShowPassword(false)
      if (inUse && value.passwordReplaced) { warn('Saved to History. The new password is remembered; Object Explorer connections that used the old one will need it entered when they next connect.'); return 'warned' }
      setNotice(value.passwordReplaced ? 'Saved to History. The new password is remembered.' : 'Saved to History. The password is remembered.')
      return 'saved'
    }
    if (rememberPassword) { warn('Saved to History, but the password could not be remembered.'); return 'warned' }
    if (hadPassword && !value.savedPasswords.includes(target!.id)) { warn(canRememberPassword(labelled.authentication) ? settingsDroppedPassword : settingsDroppedPasswordFor); return 'warned' }
    if (forgetPassword) {
      rememberEdited.current = false
      if (!value.passwordForgotten) { warn('Saved to History, but the saved password could not be removed.'); return 'warned' }
      setNotice(typed ? 'Saved to History. The saved password was forgotten, and the typed one was not kept.' : 'Saved to History. The saved password was forgotten.')
      return 'saved'
    }
    // Remember password unchecked is the user's choice, which the note under Remember password stated before Save.
    if (typed) { setNotice(rememberable ? 'Saved to History. The password was not kept; check Remember password to keep it.' : 'Saved to History. The password was not kept.'); return 'saved' }
    setNotice('Saved to History.')
    return 'saved'
  }
  /** After Connect: the edited Name, Color, Environment and Reconnect on startup in History (main's reuse of a live
   *  connection records none), and on that entry's other Explorer connections. A failure leaves the connection alone. */
  async function recordDetails(labelled: ConnectionOptions, reconnect: ConnectionDetails['autoReconnect'], id: string | undefined): Promise<boolean> {
    // Stop waits for this short write: once it starts, History and Explorer take the labels together.
    setSaving(true)
    try {
      const { value } = await persist({ id, options: { ...labelled, password: '' }, autoReconnect: reconnect }, labelled)
      if (alive.current) { showLibrary(value); startAfresh(); labelsOf.begin(beginSql(currentOptions.current, autoReconnect)) }
      return true
    } catch { return false }
    finally { if (alive.current) setSaving(false) }
  }
  /** What Cancel or an incoming target switch asks about: the saved entry this form edits when the user changed it and
   *  has not saved since, or a new connection the user filled in (no target). A password alone is not a change to the saved settings. */
  function unsaved(type: ProviderId = serverType.type): { target?: ConnectionProfile; bigQueryTarget?: BigQueryConnectionProfile } | undefined {
    if (type === 'bigquery') {
      const bqPersistedKey = bigQuerySelected ? connectionFolderMemberKey({ options: bigQuerySelected.options }) : connectionFolderMemberKey({ options: bigQuery })
      const bqPersistedFolder = bqPersistedKey ? connectionFolders.folderIdOf(bqPersistedKey) ?? '' : ''
      const bqFolderChanged = bigQueryFolderDraft !== undefined && bigQueryFolderDraft !== bqPersistedFolder
      if (bqFolderChanged) {
        if (bigQuerySelected) return { bigQueryTarget: bigQuerySelected }
        if (loaded && bigQueryReady(bigQuery)) return {}
      }
      // BigQuery's form: an edited saved entry, or a new connection whose settings no entry has yet.
      if (!bigQueryEdited.current) return undefined
      const formShape = (from: BigQueryConnectionOptions) => bigQueryShape(from, bigQueryReconnect, bigQuery.costPrompt ?? savedCostPrompt(bigQueryLibrary.profiles, bigQuery), bigQuery.costThreshold ?? savedCostThreshold(bigQueryLibrary.profiles, bigQuery))
      const baseline = bigQueryBaseline.current
      if (!bigQueryAdvancedError && baseline && formShape(bigQuery) === bigQueryShape(baseline.options, baseline.autoReconnect, baseline.options.costPrompt ?? savedCostPrompt(bigQueryLibrary.profiles, baseline.options), baseline.options.costThreshold ?? savedCostThreshold(bigQueryLibrary.profiles, baseline.options))) return undefined
      const target = bigQuerySelected ?? bigQueryEntry
      if (target) return !bigQueryAdvancedError && formShape(bigQueryKept(bigQuery, target)) === bigQueryShape(target.options, target.autoReconnect ?? 'inherit') ? undefined : { bigQueryTarget: target }
      const key = bigQueryKey(bigQuery)
      if (!loaded || !key || !bigQueryReady(bigQuery) || bigQueryLibrary.profiles.some(profile => connectionKey(profile.options) === key)) return undefined
      return {}
    }
    // An alias found by its labels is no longer found once they change: the entry the edits began on still owns them.
    // Edits that began on a saved entry concern only it (the chosen one, or the starting one while its settings stand),
    // until the settings name another entry, whose labels the form then shows.
    const target = editedEntry() ?? entry
    const sqlPersistedKey = target ? connectionFolderMemberKey({ options: target.options }) : connectionFolderMemberKey({ options })
    const sqlPersistedFolder = sqlPersistedKey ? connectionFolders.folderIdOf(sqlPersistedKey) ?? '' : ''
    const sqlFolderChanged = sqlFolderDraft !== undefined && sqlFolderDraft !== sqlPersistedFolder
    if (sqlFolderChanged) {
      if (target) return { target }
      if (loaded && options.server.trim() && authReady) return {}
    }
    const form = shape(options, autoReconnect)
    if (target) {
      // Only what the user changed counts (a form that began unlike the entry is not an edit of it): since the server was
      // typed, or a label set before it that is this entry's now.
      const changed = edited.current && !!baseline.current && (!!sqlAdvancedError || form !== shape(baseline.current.options, baseline.current.autoReconnect))
      if (!changed && !labelsOf.changed({ ...options, autoReconnect }).length) return undefined
      return !sqlAdvancedError && form === shape(target.options, target.autoReconnect ?? 'inherit') ? undefined : { target }
    }
    // Settings another saved entry already has are not new; Save must be available (library loaded, a server, authentication ready); a label Save then refuses keeps the prompt open with its error.
    // Aliases (several entries with these settings and none named by the labels) are saved too: Save would overwrite one.
    const key = entryKey(options)
    if (!touched.current || (!sqlAdvancedError && form === pristine.current) || library.profiles.some(profile => entryKeys.get(profile.id) === key) || !loaded || !options.server.trim() || !authReady) return undefined
    return {}
  }
  /** Whether an Object Explorer target keeps a remembered credential for these login settings. */
  function passwordInUse(from: ConnectionOptions, entryId?: string): boolean {
    const binding = credentialBinding(from)
    return connections.connectionTargets.getSnapshot().some(target => !!target.credential && (credentialBinding(target.options) === binding || target.credential.profileId === entryId))
  }
  /** Cancel, Escape and Close: unsaved edits to a saved entry are never dropped without asking. */
  function requestClose() {
    if (locked) return
    proceedAfter('close', serverType.type, serverType.type === 'bigquery' ? 'sqlserver' : 'bigquery')
  }
  /** Asks about the first type in `order` whose form has unsaved edits, showing that type's fields; runs `next` (closing
   *  or loading an incoming Reconnect target) once none has. Edits to the type not shown are never dropped without asking either. */
  function proceedAfter(next: AfterForm, ...order: ProviderId[]) {
    for (const type of order) {
      const pending = unsaved(type)
      if (!pending) continue
      if (type !== serverType.type) setServerType(current => switchServerType(current, type))
      setConfirmClose({ ...pending, type, next })
      return
    }
    if (next === 'close') onClose()
    else if (isRowChoice(next)) setRowNext(next)
    else applyIncomingRequest(next)
  }
  /** After the prompt for one type is answered: closing still checks the other type's form; an incoming request only overwrites the answered type. */
  function finishAfter(next: AfterForm, answered: ProviderId) {
    if (next === 'close') proceedAfter('close', answered === 'bigquery' ? 'sqlserver' : 'bigquery')
    else if (isRowChoice(next)) setRowNext(next)
    else applyIncomingRequest(next)
  }
  function loadRow(row: HistoryRow) { if ('sql' in row) choose(row.sql); else chooseBigQuery(row.bigQuery) }
  /** A press on a saved connection: its settings replace the form of its server type, so unsaved edits there are asked about first. */
  function pickRow(row: HistoryRow, connect = false) {
    if (locked || confirmClose) return
    const type: ProviderId = 'sql' in row ? 'sqlserver' : 'bigquery'
    if (unsaved(type)) { proceedAfter({ row, connect }, type); return }
    // The row reached with the arrows may not be selected yet. Commit it before submitting through the usual validation.
    if (connect) { flushSync(() => loadRow(row)); connectButton.current?.click() } else loadRow(row)
  }
  /** Server type: the other type's fields stay as they were, and Undo goes back. */
  function changeServerType(next: ProviderId) {
    if (next === serverType.type) return
    closeChangePassword()
    touched.current = true
    // Back at the type before the last switch, there is nothing left to undo.
    setServerType(current => next === current.previous ? { type: next } : switchServerType(current, next))
    if (next === 'bigquery' && properties === 'string') setProperties('properties')
    setError(''); setFailure(undefined); setTested(undefined); setBusyNotice(''); dropCancelledNotice()
  }
  function undoServerTypeChange() {
    const back = undoServerType(serverType)
    setServerType(back)
    setError(''); setFailure(undefined); setTested(undefined); setBusyNotice('')
    setTimeout(() => dialog.current?.querySelector<HTMLButtonElement>(`#connect-server-type [data-value="${back.type}"]`)?.focus(), 0)
  }
  function markBigQueryEdited() {
    touched.current = true
    if (!bigQueryEdited.current) bigQueryBaseline.current = { options: currentBigQuery.current, autoReconnect: bigQueryReconnect }
    bigQueryEdited.current = true
  }
  function bigQueryUpdate(patch: Partial<BigQueryConnectionOptions>) {
    markBigQueryEdited()
    for (const field of ['location', 'maximumBytesBilled'] as const) if (field in patch) bigQueryOwn.current.add(field)
    setBigQuery(current => ({ ...current, ...patch })); clearOutcome()
  }
  function bigQueryDraftChange(next: BigQueryAdvancedDraft) {
    markBigQueryEdited()
    // An amount that cannot be used yet is the user's as well: no saved cap replaces it.
    if (next.amount !== bigQueryAdvancedDraft.amount || next.unit !== bigQueryAdvancedDraft.unit) bigQueryOwn.current.add('maximumBytesBilled')
    setBigQueryAdvancedDraft(next); clearOutcome()
  }
  function showBigQueryCap(maximumBytesBilled: number | undefined) {
    const { amount, unit } = bigQueryAdvancedDraftFrom({ maximumBytesBilled })
    setBigQueryAdvancedDraft(current => ({ ...current, amount, unit }))
  }
  function bigQueryAuthentication(mode: BigQueryAuthenticationMode) {
    markBigQueryEdited()
    setBigQuery(current => withAuthentication(current, mode)); clearOutcome()
  }
  function bigQuerySettled() { bigQueryEdited.current = false; bigQueryBaseline.current = undefined }
  /** BigQuery's form is another connection's, or this one just saved: nothing in it is the user's edit yet. */
  function beginBigQueryForm(from: BigQueryConnectionOptions, reconnect?: ConnectionDetails['autoReconnect']) {
    bigQuerySettled(); bigQueryOwn.current.clear(); bigQueryBegan.current = from; bigQueryLabelsOf.begin(beginBigQuery(from, reconnect))
  }
  /** `from` as Save writes it over `entry`. A form opened for a connection shows that connection's Location and Maximum bytes
   *  billed, so one it lacks and the user did not clear stays the entry's; any other form shows the entry's already. */
  function bigQueryKept(from: BigQueryConnectionOptions, entry: BigQueryConnectionProfile | undefined): BigQueryConnectionOptions {
    if (!entry || entry.id === bigQuerySelected?.id || !bigQueryLabelsOf.beganAt(bigQueryKey(from))) return from
    const { location, maximumBytesBilled } = entry.options
    const own = (field: 'location' | 'maximumBytesBilled') => bigQueryOwn.current.has(field) || !!from[field]
    return { ...from, ...own('location') ? {} : { location }, ...own('maximumBytesBilled') ? {} : { maximumBytesBilled } }
  }
  /** The entry the form is about: the chosen or typed one, else the first with its settings, as main would find it. */
  const bigQueryNamed = () => bigQuerySelected ?? bigQueryEntry ?? bigQueryMatches[0]
  function chooseBigQuery(profile: BigQueryConnectionProfile) {
    closeChangePassword()
    setServerType({ type: 'bigquery' })
    if (properties === 'string') setProperties('properties')
    const chosen = withoutCostPreferences(profile.options)
    setBigQuery(chosen); setBigQuerySelectedId(profile.id); setSelectedId(undefined); setBigQueryFolderDraft(undefined)
    setBigQueryAdvancedDraft(bigQueryAdvancedDraftFrom(chosen))
    setBigQueryReconnect(profile.autoReconnect ?? 'inherit'); beginBigQueryForm(chosen, profile.autoReconnect ?? 'inherit')
    clearOutcome(); setFailure(undefined)
  }
  /** Browse…: main's open dialog. A federation configuration that reads a token file not confirmed yet asks first, before its content reaches Google. */
  async function pickKeyFile() {
    const mode = currentBigQuery.current.authentication
    if (mode === 'gcloud') return
    try {
      const picked = unwrap(await window.varia.pickKeyFile(mode))
      if (!picked || !alive.current || currentBigQuery.current.authentication !== mode) return
      if (picked.source !== undefined && !picked.sourceConfirmed) { setSourcePrompt(picked); return }
      setPickedKeyName({ keyFile: picked.keyFile, name: picked.name }); bigQueryUpdate({ keyFile: picked.keyFile })
    } catch (reason) { if (alive.current) setError(message(reason)) }
  }
  async function confirmSource(picked: PickedKeyFile) {
    setSourcePrompt(undefined)
    try {
      unwrap(await window.varia.confirmFederationSource(picked.keyFile, picked.source!))
      if (!alive.current || currentBigQuery.current.authentication !== 'externalAccount') return
      setPickedKeyName({ keyFile: picked.keyFile, name: picked.name }); bigQueryUpdate({ keyFile: picked.keyFile })
    } catch (reason) { if (alive.current) setError(message(reason)) }
  }
  /** BigQuery's form as main takes it, with the environment as stored, or undefined after saying why it cannot be. */
  function bigQueryLabelled(from: BigQueryConnectionOptions = bigQuery): BigQueryConnectionOptions | undefined {
    if (bigQueryAdvancedError) {
      setError(''); setProperties('advanced')
      setTimeout(() => dialog.current?.querySelector<HTMLInputElement>('.connect-advanced-panel [aria-invalid="true"]')?.focus(), 0)
      return undefined
    }
    const environment = parseEnvironment(from.environment)
    if (!environment.ok) {
      setError(environment.error); setProperties('properties')
      setTimeout(() => dialog.current?.querySelector<HTMLInputElement>('#connect-environment-custom')?.focus(), 0)
      return undefined
    }
    try { return bigQueryFormOptions({ ...from, environment: environment.environment }) } catch (reason) { setError(message(reason)); return undefined }
  }
  /** Saves BigQuery's form (or a History row's star) to History; with `how`, it stays there though it never connected. */
  async function saveBigQuery(favorite?: boolean, profile?: BigQueryConnectionProfile, how?: 'save'): Promise<'saved' | false> {
    const previous = profile ?? bigQueryNamed()
    const labelled = profile ? profile.options : bigQueryLabelled(bigQueryKept(bigQuery, previous))
    if (!labelled) return false
    setSaving(true); clearOutcome()
    try {
      const value = unwrap(await window.varia.saveConnectionProfile({ ...previous ? { id: previous.id } : {}, options: labelled, ...favorite !== undefined ? { favorite } : {}, autoReconnect: profile ? profile.autoReconnect ?? 'inherit' : bigQueryReconnect, ...how ? { saved: true } : {} }))
      // A cost-prompt choice or threshold Save named is now the saved entry's: a live connection with these settings
      // follows it at once (its chip too), rather than at its next prompt.
      bigQueryCost?.connectedWith(labelled, true)
      if (!alive.current) return 'saved'
      showLibrary(value)
      const profiles = value.bigQuery?.profiles ?? [], key = connectionKey(labelled)
      const saved = previous ? profiles.find(item => item.id === previous.id) : profiles.find(item => connectionKey(item.options) === key)
      if (saved) applySavedDetails(connections, profiles, saved, previous && detailsOf(previous.options, previous.autoReconnect ?? 'inherit'))
      if (!profile) {
        const previousKey = previous ? connectionFolderMemberKey({ options: previous.options }) : undefined
        const nextKey = connectionFolderMemberKey({ options: saved?.options ?? labelled })
        applyDraftFolder(nextKey, bigQueryFolderDraft, previousKey, value.library.profiles, profiles)
        setBigQueryFolderDraft(undefined)
        // The form now edits this entry, so it shows what the entry kept.
        const { location, maximumBytesBilled } = labelled
        setBigQuery(current => ({ ...current, location, maximumBytesBilled }))
        if (maximumBytesBilled !== bigQuery.maximumBytesBilled) showBigQueryCap(maximumBytesBilled)
        setBigQuerySelectedId(saved?.id); beginBigQueryForm(labelled, bigQueryReconnect)
      }
      if (how) setNotice('Saved to History.')
      return 'saved'
    } catch (reason) { if (alive.current) setError(message(reason)); return false }
    finally { if (alive.current) setSaving(false) }
  }
  async function removeBigQuery(profile: BigQueryConnectionProfile) {
    setSaving(true); setError('')
    const removedFolderId = connectionFolders.folderIdOf(connectionFolderMemberKey({ options: profile.options }))
    const chosen = bigQuerySelectedId === profile.id, folderDraft = bigQueryFolderDraft, wasEdited = bigQueryEdited.current, wasBaseline = bigQueryBaseline.current
    const resume = (id: string) => { setBigQuerySelectedId(id); setBigQueryFolderDraft(folderDraft); bigQueryEdited.current = wasEdited; bigQueryBaseline.current = wasBaseline }
    try {
      const value = unwrap(await window.varia.removeConnectionProfile(profile.id))
      if (!alive.current) return
      showLibrary(value)
      connectionFolders.pruneAssignments(validFolderMemberKeys(value.library.profiles, value.bigQuery?.profiles ?? []))
      if (chosen) { setBigQuerySelectedId(undefined); setBigQueryFolderDraft(undefined); bigQuerySettled() }
      setLastRemoved({ kind: 'bigquery', profile, ...chosen ? { resume } : {}, ...removedFolderId ? { folderId: removedFolderId } : {} })
      setNotice(`Removed ${profile.options.displayName || profile.options.project}.`)
    } catch (reason) { if (alive.current) setError(message(reason)) }
    finally { if (alive.current) setSaving(false) }
  }
  /** Test Connection for BigQuery: signs in and lists the project's datasets, opening no session. */
  async function testBigQuery() {
    if (locked || !loaded || !bigQueryReady(bigQuery) || bigQueryAdvancedError) return
    const labelled = bigQueryLabelled()
    if (!labelled) return
    const requestId = crypto.randomUUID()
    testRequest.current = requestId
    setTesting({ kind: 'test', server: labelled.project }); setError(''); setFailure(undefined); setTested(undefined); setBusyNotice(''); setLastRemoved(undefined)
    dropCancelledNotice(); dropServerTypeNote()
    try {
      const result = await window.varia.discoverDatabases(labelled, { requestId })
      if (!alive.current) return
      if (result.ok) {
        bigQueryLists.showDatasets(result.value)
        const account = bigQueryLists.account.state === 'ok' ? bigQueryLists.account.account : undefined
        const visible = result.value.length === 1 ? '1 dataset is visible.' : `${result.value.length} datasets are visible.`
        const missing = labelled.dataset && !result.value.some(value => value.name === labelled.dataset)
        setTested({ text: `Connected to ${labelled.project}${account ? ` (${accountText(account)})` : ''}. ${visible}`, ...missing ? { warning: `${labelled.dataset} is not among the datasets this account can see.` } : {} })
      } else if (result.code === 'CANCELLED') setNotice(testCancelledNotice)
      else { setError(result.error); setFailure({ error: result.error, code: result.code, details: result.details, server: labelled.project, checking: 'test' }) }
    } catch (reason) { if (alive.current) { setError(message(reason)); setFailure(undefined) } }
    finally {
      stopped.current.delete(requestId)
      if (testRequest.current === requestId) { testRequest.current = undefined; if (alive.current) setTesting(undefined) }
    }
  }
  /** Connect for BigQuery: through main's connection owner as SQL Server's is, with no password to remember. */
  async function connectBigQuery() {
    if (connectRequest.current || saving || !loaded || !bigQueryReady(bigQuery) || bigQueryAdvancedError) return
    const labelled = bigQueryLabelled()
    if (!labelled) return
    setPendingConnectLabel(connectLabel); setError(''); setTested(undefined); setBusyNotice(''); setLastRemoved(undefined); dropCancelledNotice(); dropServerTypeNote()
    const requestId = crypto.randomUUID()
    const controller = new AbortController(), foreground = startupReconnect.beginManual()
    connectAbort.current = controller
    connectRequest.current = requestId
    let attempt: ConnectionAttempt | undefined
    try {
      await connectionReady
      if (!alive.current || controller.signal.aborted) return
      const prior = initialBigQueryTarget(labelled)
      const targetId = prior && ['disconnected', 'lost'].includes(prior.lifecycle.state) ? prior.id : undefined
      if (targetId) startupReconnect.cancel(targetId)
      attempt = connections.beginConnect(labelled, liveGeneration(backend.getSnapshot().state), targetId, detailsOf(labelled, bigQueryReconnect))
      if (!attempt) { setError('This connection is already changing. Review its current state before connecting.'); return }
      targetAttempt.current = attempt
      // The entry whose Location and cap these are is the one to record them in.
      const entry = bigQueryNamed(), named = entry && connectionKey(entry.options) === connectionKey(labelled) ? entry : undefined
      const result = await window.varia.connect(labelled, {
        targetId: attempt.operation.targetId, mode: 'interactive', credentialIntent: 'preserve', autoReconnect: bigQueryReconnect, requestId,
        ...prior?.expectedPrincipal ? { expectedPrincipal: prior.expectedPrincipal } : {}, ...named ? { selectedProfileId: named.id } : {},
        ...bigQueryLabelsOf.owns('environment', labelPlace(bigQuery.project)) ? { setsEnvironment: true } : {}
      })
      if (!alive.current) return
      if (result.ok) {
        const readOnly = labelled.readOnly ?? result.value.readOnly
        const connectedOptions = readOnly !== undefined ? { ...labelled, readOnly } : labelled
        if (!controller.signal.aborted) {
          const previousKey = bigQuerySelected ? connectionFolderMemberKey({ options: bigQuerySelected.options }) : undefined
          const nextKey = connectionFolderMemberKey({ options: connectedOptions })
          const nextBqProfiles = bigQuerySelected
            ? bigQueryLibrary.profiles.map(p => p.id === bigQuerySelected.id ? { ...p, options: connectedOptions } : p)
            : bigQueryLibrary.profiles
          applyDraftFolder(nextKey, bigQueryFolderDraft, previousKey, library.profiles, nextBqProfiles, nextKey)
          setBigQueryFolderDraft(undefined)
        }
        await onConnected(result.value, connectedOptions, bigQueryReconnect, attempt, requestId, controller.signal, [])
        targetAttempt.current = undefined
        if (alive.current && controller.signal.aborted) setNotice(cancelledNotice)
        else bigQuerySettled()
      }
      else if (result.code === 'CANCELLED') setNotice(cancelledNotice)
      else {
        connections.failAttempt(attempt, result.connectionFailure ?? 'unknown')
        setError(result.error); setFailure({ error: result.error, code: result.code, details: result.details, server: labelled.project })
      }
    } catch (reason) { if (alive.current) { setError(message(reason)); setFailure(undefined) } }
    finally {
      if (attempt && targetAttempt.current === attempt) { connections.failAttempt(attempt); targetAttempt.current = undefined }
      if (connectRequest.current === requestId) connectRequest.current = undefined
      if (connectAbort.current === controller) connectAbort.current = undefined
      foreground.dispose()
      if (alive.current) setPendingConnectLabel(undefined)
    }
  }
  /** The target the dialog was opened for, when the form still names it exactly. */
  function initialBigQueryTarget(value: BigQueryConnectionOptions) {
    try {
      const target = initialTargetId ? connections.connectionTargets.get(initialTargetId) : undefined
      return target && JSON.stringify(target.options) === JSON.stringify(bigQueryTargetOptions(unlabelled(value))) ? target : undefined
    } catch { return undefined }
  }
  async function remove(profile: ConnectionProfile) {
    setSaving(true); setError('')
    // Removing the entry the form edits is a choice about it: closing then does not offer to save it back.
    const editing = selectedId === profile.id || editedEntry()?.id === profile.id
    const chosen = selectedId === profile.id, folderDraft = sqlFolderDraft
    const was = { edited: edited.current, touched: touched.current, pristine: pristine.current, editBase: editBase.current, baseline: baseline.current }
    const hadPassword = savedIds.has(profile.id)
    const removedFolderId = connectionFolders.folderIdOf(connectionFolderMemberKey({ options: profile.options }))
    try {
      const value = unwrap(await window.varia.removeConnectionProfile(profile.id))
      if (alive.current) {
        showLibrary(value)
        connectionFolders.pruneAssignments(validFolderMemberKeys(value.library.profiles, value.bigQuery?.profiles ?? bigQueryLibrary.profiles))
        if (chosen) { setSelectedId(undefined); setSqlFolderDraft(undefined) }
        let resume: ((id: string) => void) | undefined
        if (editing) {
          startAfresh(); settle(currentOptions.current, autoReconnect)
          const resumeLabels = labelsOf.settle()
          resume = id => {
            if (chosen) { setSelectedId(id); setSqlFolderDraft(folderDraft) }
            edited.current = was.edited; touched.current = was.touched; pristine.current = was.pristine; baseline.current = was.baseline
            editBase.current = was.editBase === profile.id ? id : was.editBase
            resumeLabels()
          }
        }
        setLastRemoved({ kind: 'sql', profile, hadPassword, ...resume ? { resume } : {}, ...removedFolderId ? { folderId: removedFolderId } : {} })
        setNotice(`Removed ${profile.options.displayName || profile.options.server}.`)
      }
    } catch (reason) { if (alive.current) setError(message(reason)) }
    finally { if (alive.current) setSaving(false) }
  }
  async function undoRemove() {
    if (!lastRemoved || locked) return
    if (lastRemoved.kind === 'folder') { undoDeleteFolder(lastRemoved); return }
    setSaving(true); setError('')
    try {
      if (lastRemoved.kind === 'sql') {
        const removed = lastRemoved.profile
        const needsSaved = removed.saved || (!removed.favorite && !removed.registered && !removed.lastConnected)
        const value = unwrap(await window.varia.saveConnectionProfile({
          options: removed.options, favorite: removed.favorite, registered: removed.registered,
          ...needsSaved ? { saved: true } : {}, ...removed.lastConnected ? { lastConnected: removed.lastConnected } : {},
          autoReconnect: removed.autoReconnect ?? 'inherit'
        }))
        if (!alive.current) return
        showLibrary(value)
        const restored = savedEntry(value.library.profiles, new Map(value.library.profiles.map(p => [p.id, entryKey(p.options)])), removed.options)
        if (lastRemoved.folderId) {
          const restoredKey = connectionFolderMemberKey({ options: restored?.options ?? removed.options })
          if (restoredKey) assignToFolder(restoredKey, lastRemoved.folderId)
        }
        if (restored) lastRemoved.resume?.(restored.id)
        const stillRemembered = !!rememberedProfile(value.library.profiles, new Set(value.savedPasswords), removed.options, restored?.id)
        const name = removed.options.displayName || removed.options.server
        setNotice(`Restored ${name}.${lastRemoved.hadPassword && !stillRemembered ? ' The saved password was removed; enter it again to remember it.' : ''}`)
      } else {
        const removed = lastRemoved.profile
        const needsSaved = removed.saved || (!removed.favorite && !removed.lastConnected)
        const value = unwrap(await window.varia.saveConnectionProfile({
          options: removed.options, favorite: removed.favorite,
          ...needsSaved ? { saved: true } : {}, ...removed.lastConnected ? { lastConnected: removed.lastConnected } : {},
          autoReconnect: removed.autoReconnect ?? 'inherit'
        }))
        if (!alive.current) return
        showLibrary(value)
        const list = value.bigQuery?.profiles ?? []
        const key = connectionKey(removed.options)
        const restored = list.find(p => connectionKey(p.options) === key)
        if (lastRemoved.folderId) {
          const restoredKey = connectionFolderMemberKey({ options: restored?.options ?? removed.options })
          if (restoredKey) assignToFolder(restoredKey, lastRemoved.folderId)
        }
        if (restored) lastRemoved.resume?.(restored.id)
        setNotice(`Restored ${removed.options.displayName || removed.options.project}.`)
      }
      setLastRemoved(undefined)
    } catch (reason) { if (alive.current) setError(message(reason)) }
    finally { if (alive.current) setSaving(false) }
  }
  /** Submits the inline Change Password flow (18487/18488) and automatically connects with the new password on success. */
  async function submitChangePassword() {
    if (!changePasswordPrompt || changingPassword || busy || saving || !!testing) return
    const usesSavedCurrent = !changePasswordPrompt.options.password && !currentPasswordInput && !savedPasswordRejected && (changePasswordPrompt.hadSavedPassword || hasSavedPassword)
    const effectiveCurrent = changePasswordPrompt.options.password || currentPasswordInput
    const refuse = (field: 'current' | 'new' | 'confirm', text?: string) => {
      setChangePasswordNote(text ? { field, text } : undefined)
      dialog.current?.querySelector<HTMLInputElement>(`#connect-${field}-password`)?.focus()
    }
    if (!effectiveCurrent && !usesSavedCurrent) { refuse('current', changeNeeds.current); return }
    if (!newPasswordInput) { refuse('new', changeNeeds.new); return }
    if (newPasswordInput.length > 128) { refuse('new', changeNeeds.long); return }
    if (!confirmPasswordInput) { refuse('confirm', changeNeeds.confirm); return }
    // Its note is already there: it shows as the two are typed.
    if (newPasswordInput !== confirmPasswordInput) { refuse('confirm'); return }
    const requestId = crypto.randomUUID()
    changePasswordRequest.current = requestId
    setChangingPassword(true)
    setError(''); setFailure(undefined)
    setChangePasswordNote(undefined); setChangePasswordError(''); setChangePasswordDetails(undefined)
    const nextPassword = newPasswordInput
    const requestOptions: ConnectionOptions = { ...changePasswordPrompt.options, password: effectiveCurrent }
    const profileId = changePasswordPrompt.profileId ?? match?.id
    const promptTargetId = changePasswordPrompt.targetId
    const prior = promptTargetId ? connections.connectionTargets.get(promptTargetId) : initialTarget(requestOptions)
    const named = selected ?? baseEntry(requestOptions) ?? savedEntry(library.profiles, entryKeys, requestOptions)
    const credentialPolicy = storage?.available ? remember ? 'remember' : 'forget' : 'preserve'
    let changedOk = false
    let changeWarning: string | undefined
    try {
      const result = await window.varia.changePassword(
        { options: reconnectRoute(requestOptions, prior), newPassword: nextPassword },
        {
          ...promptTargetId ? { targetId: promptTargetId } : {},
          ...profileId ? { profileId } : {},
          ...named ? { selectedProfileId: named.id } : {},
          ...prior?.credential ? { credential: prior.credential } : {},
          credentialPolicy,
          remember: remember && rememberable,
          requestId
        }
      )
      if (!alive.current) return
      if (!result.ok) {
        if (result.code === 'CANCELLED') {
          setChangePasswordNote({ text: changeCancelled })
          passwordFieldAfter.current = changeNeedsCurrent && !currentPasswordInput ? '#connect-current-password' : '#connect-new-password'
        } else {
          setChangePasswordError(result.error)
          setChangePasswordDetails(result.details)
          if (result.credentialRejected) {
            credentialQuarantined(requestOptions)
            setChangePasswordPrompt(current => current ? { ...current, hadSavedPassword: false, profileId: undefined } : undefined)
            passwordFieldAfter.current = '#connect-current-password'
          } else {
            passwordFieldAfter.current = changeNeedsCurrent && !currentPasswordInput ? '#connect-current-password' : '#connect-new-password'
          }
        }
        return
      }
      changedOk = result.value.changed
      changeWarning = result.value.historyWarning
    } catch (reason) {
      if (alive.current) {
        setChangePasswordError(message(reason))
        passwordFieldAfter.current = '#connect-new-password'
      }
      return
    } finally {
      if (changePasswordRequest.current === requestId) changePasswordRequest.current = undefined
      if (alive.current) setChangingPassword(false)
    }
    if (!changedOk || !alive.current) return
    const latest = currentOptions.current
    const nextOptions: ConnectionOptions = {
      ...requestOptions,
      database: latest.database,
      displayName: latest.displayName,
      color: latest.color,
      environment: latest.environment,
      readOnly: latest.readOnly,
      password: nextPassword
    }
    const binding = credentialBinding(requestOptions)
    setRejectedBindings(current => { if (!current.has(binding)) return current; const next = new Set(current); next.delete(binding); return next })
    if (profileId) setPersistedRejectedIds(current => { if (!current.has(profileId)) return current; const next = new Set(current); next.delete(profileId); return next })
    setChangePasswordPrompt(undefined)
    setCurrentPasswordInput(''); setNewPasswordInput(''); setConfirmPasswordInput('')
    setShowCurrentPassword(false); setShowNewPassword(false); setShowConfirmPassword(false)
    setChangePasswordNote(undefined); setChangePasswordError(''); setChangePasswordDetails(undefined)
    setError(''); setFailure(undefined)
    // Keep nextPassword in the form until connect() succeeds (which closes the dialog) so a failed follow-up connect,
    // storage warning, or unsaved connection never loses the newly changed password.
    setOptions(current => ({ ...current, password: nextPassword }))
    setSaid(changeWarning ? { text: `${changeWarning} Connecting…`, warning: true } : { text: 'Password changed. Connecting…' })
    const connected = await connect(nextOptions, { afterPasswordChange: true, changeWarning, targetId: promptTargetId })
    if (!connected && alive.current) {
      void window.varia.loadConnectionLibrary().then(loaded => { if (alive.current && loaded.ok) showLibrary(loaded.value) }).catch(() => {})
    }
  }
  /** Connects with the form's options, or with `chosen` when a fix changed them in the same click. */
  async function connect(chosen: ConnectionOptions = options, meta?: { afterPasswordChange?: boolean; changeWarning?: string; targetId?: string }): Promise<boolean> {
    if (connectRequest.current || saving || !loaded) return false
    const labelled = labelledOptions(chosen)
    if (!labelled) return false
    // Only Stop's notice is about the last attempt; the library's warnings and a forgotten password's notice stay.
    setPendingConnectLabel(connectLabel); setError(''); setTested(undefined); setBusyNotice(''); setLastRemoved(undefined)
    dropServerTypeNote()
    if (!meta?.afterPasswordChange) dropCancelledNotice()
    const requestId = crypto.randomUUID()
    const controller = new AbortController(), foreground = startupReconnect.beginManual()
    connectAbort.current = controller
    connectRequest.current = requestId
    const saved = chosen === options ? match : rememberedProfile(library.profiles, savedIds, chosen, selectedId)
    // The entry main records this connect in when it still has these settings; main otherwise takes the first that has them.
    const named = selected ?? baseEntry(labelled) ?? savedEntry(library.profiles, entryKeys, labelled)
    const selectedProfileId = named?.id
    let attempt: ConnectionAttempt | undefined
    try {
      await connectionReady
      if (!alive.current || controller.signal.aborted) return false
      const explicitTarget = meta?.targetId ? connections.connectionTargets.get(meta.targetId) : undefined
      const validExplicitTarget = explicitTarget && ['disconnected', 'lost'].includes(explicitTarget.lifecycle.state)
        && connectionKey(explicitTarget.options) === connectionKey(labelled)
        ? explicitTarget.id : undefined
      const targetId = validExplicitTarget ?? matchingTarget(labelled)
      // This explicit target now belongs to the foreground attempt, including when that attempt fails.
      if (targetId) startupReconnect.cancel(targetId)
      const prior = targetId ? connections.connectionTargets.get(targetId) : initialTarget(labelled)
      const credentialPolicy = canRememberPassword(labelled.authentication) && storage?.available ? remember ? 'remember' : 'forget' : 'preserve'
      const credentialIntent = prior && (labelled.password || rememberEdited.current || (credentialPolicy === 'remember' && !prior.credential) || (credentialPolicy === 'forget' && prior.credential)) ? 'update-credentials' : 'preserve'
      attempt = connections.beginConnect(labelled, liveGeneration(backend.getSnapshot().state), targetId, detailsOf(labelled, autoReconnect), credentialIntent)
      if (!attempt) { setError('This connection is already changing. Review its current state before connecting.'); return false }
      targetAttempt.current = attempt
      const result = await window.varia.connect(reconnectRoute(labelled, prior), {
        targetId: attempt.operation.targetId, mode: 'interactive', credentialIntent, credentialPolicy, autoReconnect,
        ...prior?.expectedPrincipal ? { expectedPrincipal: prior.expectedPrincipal } : {}, ...prior?.credential ? { credential: prior.credential } : {},
        ...saved ? { profileId: saved.id } : {}, ...selectedProfileId ? { selectedProfileId } : {}, remember: remember && rememberable, requestId, ...ownsEnvironment() ? { setsEnvironment: true } : {}
      })
      if (!alive.current) return false
      // Main says which label the entry kept when the form had none (the history had not loaded yet).
      // Main's reuse of a live connection records no labels in History: details edited here are saved by id, keeping recency.
      // Only labels the user set or cleared for this connection, which Connect then applies to a reused Explorer connection
      // without asking again. One typed back to what the form showed is not a choice to replace the connection's own.
      const changedDetails: readonly ConnectionDetailField[] = labelsOf.changed(detailsFrom(labelled, autoReconnect))
      // The entry this connect is recorded in: the chosen or starting one while it still has these settings, else (as main
      // chooses) the first with them. It takes only the changed labels and keeps its others.
      const owner = named && entryKey(named.options) === entryKey(labelled) ? named : library.profiles.find(profile => entryKey(profile.options) === entryKey(labelled))
      const pick = <K extends 'displayName' | 'color' | 'environment' | 'readOnly'>(field: K, value: ConnectionOptions[K]) => owner && !changedDetails.includes(field) ? owner.options[field] : value
      const environment = ownsEnvironment() ? labelled.environment : labelled.environment ?? (result.ok ? result.value.environment : undefined)
      // After Stop, nothing of this connect is kept: History and Explorer keep their labels.
      const record = changedDetails.length ? { ...labelled, displayName: pick('displayName', labelled.displayName), color: pick('color', labelled.color), environment: pick('environment', environment), readOnly: pick('readOnly', labelled.readOnly) } : undefined
      const recordReconnect = owner && changedDetails.length && !changedDetails.includes('autoReconnect') ? owner.autoReconnect ?? 'inherit' : autoReconnect
      const recorded = !result.ok || !record || controller.signal.aborted || await recordDetails(record, recordReconnect, owner?.id)
      // The dialog closes once connected, so a failed History save is reported where Connect reports history warnings.
      if (result.ok) {
        setShowPassword(false)
        const { environment: kept, ...connected } = result.value, info = recorded ? connected : { ...connected, historyWarning: connected.historyWarning ?? historyNotSaved }
        const effectiveReadOnly = labelled.readOnly ?? connected.readOnly
        const connectedOptions = record ? { ...record, password: '' } : { ...labelled, password: '', environment: labelled.environment ?? kept, ...(effectiveReadOnly !== undefined ? { readOnly: effectiveReadOnly } : {}) }
        if (!controller.signal.aborted) {
          const priorProfile = selected ?? editedEntry(labelled) ?? owner
          const previousKey = priorProfile ? connectionFolderMemberKey({ options: priorProfile.options }) : undefined
          const nextKey = connectionFolderMemberKey({ options: connectedOptions })
          const nextSqlProfiles = priorProfile
            ? library.profiles.map(p => p.id === priorProfile.id ? { ...p, options: { ...connectedOptions, password: undefined } } : p)
            : library.profiles
          applyDraftFolder(nextKey, sqlFolderDraft, previousKey, nextSqlProfiles, bigQueryLibrary.profiles, nextKey)
          setSqlFolderDraft(undefined)
        }
        await onConnected(info, connectedOptions, record ? recordReconnect : autoReconnect, attempt, requestId, controller.signal, changedDetails)
        targetAttempt.current = undefined
        if (alive.current && controller.signal.aborted) { setNotice(cancelledNotice); return false }
        return true
      // Stop: the form is the user's again, with nothing to report.
      } else if (result.code === 'CANCELLED') {
        setSaid({ text: meta?.afterPasswordChange ? (meta.changeWarning ? `${meta.changeWarning} Connection canceled.` : 'Your password was changed, and the connection attempt was canceled.') : cancelledNotice, warning: !!meta?.changeWarning })
        return false
      } else {
        connections.failAttempt(attempt, result.connectionFailure ?? 'unknown')
        setError(result.error); setFailure({ error: result.error, code: result.code, details: result.details, server: chosen.server, options: chosen })
        const changeCode = passwordChangeRequired(labelled, result.details)
        if (changeCode) openChangePassword(changeCode, labelled, saved?.id, targetId)
        if (result.passwordForgotten) passwordRejected()
        else if (result.credentialRejected) credentialQuarantined(labelled)
        else if (meta?.afterPasswordChange) warn(meta.changeWarning ? `${meta.changeWarning} Connecting still failed.` : 'Your password was changed, but connecting failed.')
        return false
      }
    } catch (reason) {
      if (alive.current) {
        setError(message(reason)); setFailure(undefined)
        if (meta?.afterPasswordChange) warn(meta.changeWarning ? `${meta.changeWarning} Connecting still failed.` : 'Your password was changed, but connecting failed.')
      }
      return false
    }
    finally {
      if (attempt && targetAttempt.current === attempt) { connections.failAttempt(attempt); targetAttempt.current = undefined }
      if (connectRequest.current === requestId) connectRequest.current = undefined
      if (connectAbort.current === controller) connectAbort.current = undefined
      foreground.dispose()
      if (alive.current) setPendingConnectLabel(undefined)
    }
  }
  // This only chooses a reconnect candidate. Main still proves complete credentials/settings equivalence.
  function matchingTarget(value: ConnectionOptions): string | undefined {
    try {
      const target = initialTarget(value)
      if (target && ['disconnected', 'lost'].includes(target.lifecycle.state)) return target.id
      const options = connectionTargetOptions(unlabelled(value))
      const saved = value.password ? undefined : rememberedProfile(library.profiles, savedIds, value, selectedId)
      const key = connectionKey(options)
      const aliases = library.profiles.filter(profile => entryKeys.get(profile.id) === key)
      const alias = matchingAlias(aliases, value, selectedId)
      const candidates = connections.connectionTargets.getSnapshot().filter(candidate => {
        const { lifecycle, credential, expectedPrincipal, profileId } = candidate
        if (!candidate.inExplorer || (lifecycle.state !== 'disconnected' && lifecycle.state !== 'lost')
          || lifecycle.reason === 'identity-changed' || candidate.options.provider === 'bigquery' || connectionKey(candidate.options) !== key) return false
        if (credential) return credential.profileId === saved?.id
        // A SQL login can have acquired a saved password since this target was created. Never
        // substitute another alias, or use labels as account evidence. Main checks the original SID.
        return !initialTargetId && options.authentication === 'sql' && !!expectedPrincipal
          && (profileId ? profileId === alias?.id : aliases.length <= 1)
      })
      if (candidates.length < 2) return candidates[0]?.id

      const attached = new Set<string>()
      for (const tab of documents.getSnapshot().documents) {
        if (tab.targetId && tab.attachWanted !== false) attached.add(tab.targetId)
        for (const item of tab.multiTargets ?? []) if (item.targetId && item.attachWanted) attached.add(item.targetId)
      }
      const recent = new Map(library.profiles.map(profile => [profile.id, profile.lastConnected ?? '']))
      const lastUsed = (target: ConnectionTarget) => recent.get(target.profileId ?? target.credential?.profileId ?? '') ?? ''
      // Prefer an exact saved credential to the no-credential fallback. An explicit Connect
      // can also reopen a deliberately disconnected server. It never reattaches detached tabs.
      return candidates.sort((a, b) => Number(!!a.credential) - Number(!!b.credential)
        || Number(a.resumeWanted) - Number(b.resumeWanted)
        || Number(attached.has(a.id)) - Number(attached.has(b.id))
        || lastUsed(a).localeCompare(lastUsed(b))).at(-1)?.id
    } catch {}
  }
  /** An explicitly selected target can supply pinned account/credential evidence even when main will reuse it live. */
  function initialTarget(value: ConnectionOptions) {
    try {
      const target = initialTargetId ? connections.connectionTargets.get(initialTargetId) : undefined
      return target && connectionKey(target.options) === connectionKey(unlabelled(value)) ? target : undefined
    } catch { return undefined }
  }
  // Connection keys fold the server's case. Submit its original spelling so the main
  // process can still compare the exact pinned route, security settings and account.
  function reconnectRoute(value: ConnectionOptions, target?: ConnectionTarget): ConnectionOptions {
    return target && target.options.provider !== 'bigquery' && connectionKey(target.options) === connectionKey(value)
      ? { ...value, server: target.options.server } : value
  }
  /** Trust server certificate and connect (or test, or save, after a failed Test or Save check): checks the box, as the
   *  person would, and runs the same action again with it. */
  function trustAndRetry(kind?: 'test' | 'save') {
    const next = { ...options, trustServerCertificate: true }
    markEdited()
    setOptions(next)
    // Main fills a remembered password in only for the certificate settings it was saved with.
    if (usesPassword(next.authentication) && !next.password && match && rememberedProfile(library.profiles, savedIds, next, selectedId)?.id !== match.id) {
      setError(''); warn(trustNeedsPassword(kind === 'test' ? 'test the connection' : kind === 'save' ? 'save' : 'connect'))
      dialog.current?.querySelector<HTMLInputElement>('#connect-password')?.focus()
      return
    }
    if (kind === 'test') void testConnection(next)
    else if (kind === 'save') void save(next)
    else void connect(next)
  }
  const shownFailure = error && failure?.error === error ? failure : undefined
  const fix = shownFailure?.options && connectFix(shownFailure.options, shownFailure.details)
  const retry = shownFailure?.checking
  const fixActions: ErrorAction[] = fix === 'trust' ? [{ label: retry === 'test' ? 'Trust server certificate and test' : retry === 'save' ? 'Trust server certificate and save' : trustLabel, disabled: !loaded, run: () => trustAndRetry(retry) }] : []
  // The error sits at Connect, above the footer, in a region of its own that scrolls when the details are long: keep it in view there.
  useEffect(() => { if (error) failureBox.current?.scrollIntoView({ block: 'nearest' }) }, [error])
  // The reason takes a line from the form's foot, where the field being typed in may be: keep that in view too.
  useEffect(() => {
    const field = dialog.current?.ownerDocument.activeElement
    if (activeAdvancedError && isElement(field) && field.closest('.connect-form-scroll')) field.scrollIntoView({ block: 'nearest' })
  }, [!!activeAdvancedError])
  const filterQuery = filter.trim().toLowerCase()
  const matches = (text: string) => !filterQuery || text.toLowerCase().includes(filterQuery)
  const matchingProjects = bigQueryLists.projects.filter(project => matches(`${project.id} ${project.friendlyName ?? ''}`))
  const matchingServers = servers.filter(server => matches(server.server))
  const hasFavorites = library.profiles.some(profile => profile.favorite) || bigQueryLibrary.profiles.some(profile => profile.favorite)
  const hasRecent = library.profiles.some(profile => profile.lastConnected && !profile.favorite) || bigQueryLibrary.profiles.some(profile => profile.lastConnected && !profile.favorite)
  const hasRegistered = library.profiles.some(profile => profile.registered)
  const filtered = useMemo(() => library.profiles.filter(profile => !filterQuery || sqlRowText(profile).toLowerCase().includes(filterQuery)), [library.profiles, filterQuery])
  // Both engines' entries, each list by recency where it has one.
  const allRows = useMemo<HistoryRow[]>(
    () => [...library.profiles.map(sql => ({ sql })), ...bigQueryLibrary.profiles.map(bigQuery => ({ bigQuery }))],
    [library.profiles, bigQueryLibrary.profiles]
  )
  const rows = useMemo<HistoryRow[]>(
    () => !filterQuery
      ? allRows
      : [...filtered.map(sql => ({ sql })), ...bigQueryLibrary.profiles.filter(profile => bigQueryRowText(profile).toLowerCase().includes(filterQuery)).map(bigQuery => ({ bigQuery }))],
    [allRows, filtered, bigQueryLibrary.profiles, filterQuery]
  )
  const unfilteredGroupedHistory = useMemo(
    () => groupConnectionsByFolder(foldersState, allRows, memberKeyOf),
    [foldersState, allRows]
  )
  const groupedHistory = useMemo(
    () => filterQuery ? groupConnectionsByFolder(foldersState, rows, memberKeyOf) : unfilteredGroupedHistory,
    [foldersState, rows, filterQuery, unfilteredGroupedHistory]
  )
  const unfilteredKeysByFolder = useMemo(() => {
    const map = new Map<string, readonly string[]>()
    for (const group of unfilteredGroupedHistory.groups) {
      const unique: string[] = []
      const seen = new Set<string>()
      for (const item of group.items) {
        const key = memberKeyOf(item)
        if (key && !seen.has(key)) { seen.add(key); unique.push(key) }
      }
      map.set(group.folder.id, unique)
    }
    return map
  }, [unfilteredGroupedHistory])
  const ungroupedRows = groupedHistory.ungrouped
  // Count folder favorites too, but leave each selectable, draggable connection in just one list.
  const favorite = ungroupedRows.filter(row => entryOf(row).favorite)
  const favoriteFolders = groupedHistory.groups.map(({ folder, items }) => ({
    folder, count: items.filter(row => entryOf(row).favorite).length
  })).filter(group => group.count > 0)
  const favoriteCount = favoriteFolders.reduce((total, group) => total + group.count, favorite.length)
  const recent = ungroupedRows.filter(row => entryOf(row).lastConnected && !entryOf(row).favorite).sort((a, b) => rowTime(b).localeCompare(rowTime(a)))
  // Saved with Save and not yet connected (a favorite is listed under Favorites); connecting moves it to Recent.
  const savedOnly = ungroupedRows.filter(row => entryOf(row).saved && !entryOf(row).lastConnected && !entryOf(row).favorite)
  const activeMemberKey = useMemo(() => connectionFolderMemberKey({ options: isBigQuery ? bigQuery : options }), [isBigQuery, bigQuery, options])
  const activeFolderDraft = isBigQuery ? bigQueryFolderDraft : sqlFolderDraft
  const editedProfileKey = useMemo(() => {
    if (isBigQuery) return bigQuerySelected ? connectionFolderMemberKey({ options: bigQuerySelected.options }) : undefined
    const target = selected ?? editedEntry()
    return target ? connectionFolderMemberKey({ options: target.options }) : undefined
  }, [isBigQuery, bigQuerySelected, selected, library.profiles, options])
  const persistedActiveFolderId = (activeMemberKey ? connectionFolders.folderIdOf(activeMemberKey) : undefined)
    ?? (editedProfileKey ? connectionFolders.folderIdOf(editedProfileKey) : undefined)
    ?? ''
  const activeFolderId = activeFolderDraft !== undefined
    ? (activeFolderDraft === '' || foldersState.folders.some(folder => folder.id === activeFolderDraft) ? activeFolderDraft : '')
    : persistedActiveFolderId
  useEffect(() => {
    const target = pendingFolderFocus.current
    if (!target) return
    pendingFolderFocus.current = undefined
    if (target.kind === 'folder') {
      const summary = sourcesPane.current?.querySelector<HTMLElement>(`[data-folder-summary="${CSS.escape(target.id)}"]`)
      if (summary) { summary.focus({ preventScroll: true }); return }
    }
    newFolderButtonRef.current?.focus({ preventScroll: true })
  }, [creatingFolder, renamingFolderId, foldersState])
  function cancelCreateFolder() {
    pendingFolderFocus.current = { kind: 'newButton' }
    setCreatingFolder(false)
    setNewFolderName('')
    setFolderNameError('')
  }
  /** A folder change is an action of its own: what the last one said no longer stands over it. */
  function clearNotice() { setNotice(''); setLastRemoved(undefined) }
  function submitNewFolder() {
    clearNotice()
    const result = connectionFolders.createFolder(newFolderName)
    if (!result.ok) {
      setFolderNameError(result.error)
      return
    }
    pendingFolderFocus.current = { kind: 'folder', id: result.folder.id }
    setNewFolderName('')
    setFolderNameError('')
    setCreatingFolder(false)
  }
  function cancelRenameFolder() {
    if (renamingFolderId) pendingFolderFocus.current = { kind: 'folder', id: renamingFolderId }
    setRenamingFolderId(undefined)
    setRenameFolderName('')
    setFolderNameError('')
  }
  function submitRenameFolder() {
    if (!renamingFolderId) return
    clearNotice()
    const targetId = renamingFolderId
    const result = connectionFolders.renameFolder(targetId, renameFolderName)
    if (!result.ok) {
      setFolderNameError(result.error)
      return
    }
    pendingFolderFocus.current = { kind: 'folder', id: targetId }
    setRenamingFolderId(undefined)
    setRenameFolderName('')
    setFolderNameError('')
  }
  function deleteFolder(folderId: string, folderIndex: number) {
    const remaining = foldersState.folders.filter(item => item.id !== folderId)
    const nextFolder = remaining[folderIndex] ?? remaining[folderIndex - 1]
    pendingFolderFocus.current = nextFolder ? { kind: 'folder', id: nextFolder.id } : { kind: 'newButton' }
    clearNotice()
    const removed = connectionFolders.deleteFolder(folderId)
    if (removed) {
      setLastRemoved({ kind: 'folder', removed, sqlDraft: sqlFolderDraft === folderId, bigQueryDraft: bigQueryFolderDraft === folderId })
      setNotice(`Deleted ${removed.folder.name}.`)
    }
    setFolderError(''); setFolderNameError('')
    if (renamingFolderId === folderId) {
      setRenamingFolderId(undefined)
      setRenameFolderName('')
    }
    setSqlFolderDraft(current => current === folderId ? undefined : current)
    setBigQueryFolderDraft(current => current === folderId ? undefined : current)
  }
  function undoDeleteFolder({ removed, sqlDraft, bigQueryDraft }: Extract<RemovedEntry, { kind: 'folder' }>) {
    clearNotice()
    const result = connectionFolders.restoreFolder(removed)
    if (!result.ok) { setFolderError(`Could not restore ${removed.folder.name}. ${result.error}`); return }
    setFolderError('')
    pendingFolderFocus.current = { kind: 'folder', id: removed.folder.id }
    if (sqlDraft) setSqlFolderDraft(current => current ?? removed.folder.id)
    if (bigQueryDraft) setBigQueryFolderDraft(current => current ?? removed.folder.id)
    setNotice(`Restored ${removed.folder.name}.`)
  }
  function validFolderMemberKeys(sqlProfiles: readonly ConnectionProfile[], bqProfiles: readonly BigQueryConnectionProfile[], extraKey?: string): Set<string> {
    const valid = new Set<string>()
    if (extraKey) valid.add(extraKey)
    for (const item of sqlProfiles) { const key = connectionFolderMemberKey({ options: item.options }); if (key) valid.add(key) }
    for (const item of bqProfiles) { const key = connectionFolderMemberKey({ options: item.options }); if (key) valid.add(key) }
    for (const connection of connections.getSnapshot()) { const key = connectionFolderMemberKey({ options: connection.options, targetId: connection.targetId }); if (key) valid.add(key) }
    for (const target of connections.connectionTargets.getSnapshot()) {
      const { autoReconnect: _autoReconnect, ...presentation } = target.details
      const key = connectionFolderMemberKey({ options: { ...target.options, ...presentation }, targetId: target.id })
      if (key) valid.add(key)
    }
    return valid
  }
  function applyDraftFolder(
    nextKey: string,
    draft: string | undefined,
    previousKey: string | undefined,
    sqlProfiles: readonly ConnectionProfile[],
    bqProfiles: readonly BigQueryConnectionProfile[],
    extraValidKey?: string
  ) {
    if (nextKey) {
      if (draft !== undefined) assignToFolder(nextKey, draft || undefined)
      else if (previousKey && previousKey !== nextKey) {
        const inherited = connectionFolders.folderIdOf(previousKey)
        if (inherited) assignToFolder(nextKey, inherited)
      }
    }
    if (previousKey && previousKey !== nextKey) {
      connectionFolders.pruneAssignments(validFolderMemberKeys(sqlProfiles, bqProfiles, extraValidKey))
    }
  }
  function assignToFolder(memberKey: string, folderId: string | undefined, atIndex?: number, visibleKeys?: readonly string[]) {
    const outcome = connectionFolders.assignConnectionOutcome(memberKey, folderId, atIndex, { silent: true, ...(visibleKeys ? { visibleKeys } : {}) })
    setFolderError(outcome.warning ?? '')
  }
  /** Drops `memberKey` into `folderId` before or after `target`'s row, or last without a target; `keys` are the folder's members, unfiltered. */
  function dropMemberInFolder(memberKey: string, folderId: string, keys: readonly string[], target?: { readonly key: string; readonly edge: DropEdge }) {
    const slot = connectionDropSlot(keys, memberKey, target)
    if (slot === undefined) return
    // Both pass the shown keys, so members the saved order has not recorded yet keep their place around the drop.
    if (connectionFolders.folderIdOf(memberKey) === folderId) connectionFolders.reorderConnection(folderId, memberKey, slot, keys)
    else assignToFolder(memberKey, folderId, slot, keys)
  }
  /** Below the folders (the ungrouped lists and the empty space under them) a connection leaves its folder and a folder goes last. */
  function belowFoldersAllowed() {
    // The last folder already is last: no line may promise a move that does nothing.
    return draggingMemberKey ? !!connectionFolders.folderIdOf(draggingMemberKey) : !!draggingFolderId && draggingFolderId !== foldersState.folders.at(-1)?.id
  }
  function belowFoldersDragOver(event: DragEvent<HTMLElement>) {
    if (!belowFoldersAllowed()) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setFolderDropTarget(draggingMemberKey ? 'ungrouped' : 'folders-end')
  }
  function belowFoldersDrop(event: DragEvent<HTMLElement>) {
    if (!belowFoldersAllowed()) {
      clearFolderDrag()
      return
    }
    if (draggingMemberKey) {
      event.preventDefault()
      assignToFolder(draggingMemberKey, undefined)
    } else if (draggingFolderId) {
      event.preventDefault()
      connectionFolders.reorderFolder(draggingFolderId, foldersState.folders.length - 1)
    }
    clearFolderDrag()
  }
  function clearFolderDrag() {
    setDraggingFolderId(undefined)
    setDraggingMemberKey(undefined)
    setFolderDropTarget(undefined)
  }
  // Labels & Custom Properties belong to the type shown.
  const labelled = isBigQuery ? bigQuery : options
  const sqlAdvCount = advancedCount(options.advanced)
  const shownCost = { ...bigQuery, costPrompt: bigQuery.costPrompt ?? bigQuerySavedCostPrompt, costThreshold: shownCostThreshold(bigQuery, bigQuerySavedCostThreshold) }
  const bqAdvCount = bigQueryAdvancedCount(shownCost)
  const advBadgeCount = isBigQuery ? bqAdvCount : sqlAdvCount
  const advSummaryText = isBigQuery ? bigQueryAdvancedSummary(shownCost) : advancedSummary(options.advanced)
  /** What Save will do with the typed password; nothing to say where none can be kept, which its own note explains. */
  const saveNote = !options.password || !rememberable ? undefined : remember ? passwordInUse(options) ? inUseNote : keepsPassword : match && rememberEdited.current ? forgetsTyped : dropsPassword
  const changeCanUseSaved = !!(changePasswordPrompt && !changePasswordPrompt.options.password && !savedPasswordRejected && (changePasswordPrompt.hadSavedPassword || hasSavedPassword))
  const changeUsesSavedCurrent = !!(changeCanUseSaved && !currentPasswordInput)
  const changeNeedsCurrent = !!(changePasswordPrompt && !changePasswordPrompt.options.password && (currentPasswordInput.length > 0 || (loaded && !changeCanUseSaved)))
  const changePasswordMismatch = confirmPasswordInput.length > 0 && newPasswordInput !== confirmPasswordInput
  const shownPasswordNote = changePasswordNote ?? (changePasswordMismatch ? { field: 'confirm' as const, text: changeNeeds.mismatch } : undefined)
  const passwordProblem = (field: 'current' | 'new' | 'confirm') => shownPasswordNote?.field === field ? { 'aria-invalid': true, 'aria-describedby': 'connect-change-password-note' } : {}
  const changePasswordReady = !!(changePasswordPrompt && loaded && (!changeNeedsCurrent || currentPasswordInput.length > 0) && newPasswordInput.length > 0 && newPasswordInput.length <= 128 && confirmPasswordInput.length > 0 && newPasswordInput === confirmPasswordInput)
  /** Name, Color, Environment and Read-Only edit the type shown. */
  const labelEdit = (patch: Partial<Pick<ConnectionOptions, 'displayName' | 'color' | 'environment' | 'readOnly'>>) => {
    if (!isBigQuery) { editDetails(patch); return }
    bigQueryLabelsOf.edit(Object.keys(patch) as FormLabel[], labelPlace(bigQuery.project))
    bigQueryUpdate(patch)
  }

  /** Reset: the type shown goes back to a new connection's fields; the other type's stay. */
  function reset() {
    closeChangePassword()
    clearOutcome(); setFolderError(''); setFailure(undefined)
    // Reset clears the shown type's form only, its Reconnect on startup included.
    if (isBigQuery) {
      const defaults = bigQueryDefaults()
      setBigQuerySelectedId(undefined); setBigQueryFolderDraft(undefined); setBigQuery(defaults); setBigQueryAdvancedDraft(bigQueryAdvancedDraftFrom(defaults)); setBigQueryReconnect('inherit'); beginBigQueryForm(defaults, 'inherit')
      return
    }
    setAutoReconnect('inherit'); setSelectedId(undefined); setSqlFolderDraft(undefined); rememberEdited.current = false; setShowPassword(false)
    setSqlAdvancedDraft({}); sqlAdvancedEdited.current.clear()
    startAfresh(); settle(connectionDefaults(platform), 'inherit'); labelsOf.begin(beginSql(connectionDefaults(platform), 'inherit')); setOptions(connectionDefaults(platform))
  }
  const connectSplitBounds = {
    defaultWidth: connectRailLimits.defaultWidth,
    minWidth: connectRailLimits.minWidth,
    maxWidth: connectRailLimits.maxWidth,
    minOtherWidth: connectRailLimits.minFormWidth
  }
  function profileRows(entries: readonly HistoryRow[], empty: string, folderContext?: { readonly folderId: string; readonly keys: readonly string[] }) {
    const keyDown = (event: KeyboardEvent<HTMLButtonElement>, row: HistoryRow) => {
      if (event.key !== 'Enter' || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
      event.preventDefault()
      if (locked || event.repeat) return
      pickRow(row, true)
    }
    return entries.length ? entries.map((row, index) => 'bigQuery' in row ? bigQueryRow(row.bigQuery, keyDown, folderContext, index) : sqlRow(row.sql, keyDown, folderContext, index)) : <p className="connection-empty">{empty}</p>
  }
  /** The line a folder row shows while a connection is dragged over its upper (before) or lower (after) half. */
  function rowDropClass(folderContext: { readonly folderId: string } | undefined, index: number) {
    if (!folderContext) return ''
    const prefix = `row:${folderContext.folderId}:${index}:`
    return folderDropTarget === prefix + 'before' ? ' connect-folder-drop-before' : folderDropTarget === prefix + 'after' ? ' connect-folder-drop-after' : ''
  }
  function rowDragHandlers(memberKey: string, folderContext?: { readonly folderId: string; readonly keys: readonly string[] }, index = 0) {
    return {
      draggable: !locked && foldersState.folders.length > 0 && !!memberKey,
      onDragStart: (event: DragEvent<HTMLDivElement>) => {
        if (!memberKey) return
        setDraggingMemberKey(memberKey)
        setDraggingFolderId(undefined)
        event.dataTransfer.setData('application/x-varia-connect-member', memberKey)
        event.dataTransfer.effectAllowed = 'move'
      },
      onDragOver: (event: DragEvent<HTMLDivElement>) => {
        if (!draggingMemberKey || !folderContext) return
        event.stopPropagation()
        // Over its own row the drag moves nothing (the row's drop keeps it in place), so it must not reach the folder, whose
        // outline would promise a move last in it.
        if (draggingMemberKey === memberKey) { setFolderDropTarget(undefined); return }
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setFolderDropTarget(`row:${folderContext.folderId}:${index}:${rowDropEdge(event)}`)
      },
      onDrop: (event: DragEvent<HTMLDivElement>) => {
        if (!draggingMemberKey || !folderContext) return
        event.preventDefault()
        event.stopPropagation()
        dropMemberInFolder(draggingMemberKey, folderContext.folderId, folderContext.keys, { key: memberKey, edge: rowDropEdge(event) })
        clearFolderDrag()
      },
      onDragEnd: clearFolderDrag
    }
  }
  function bigQueryRow(profile: BigQueryConnectionProfile, keyDown: (event: KeyboardEvent<HTMLButtonElement>, row: HistoryRow) => void, folderContext?: { readonly folderId: string; readonly keys: readonly string[] }, index = 0) {
    const name = profile.options.displayName || profile.options.project
    const memberKey = connectionFolderMemberKey({ options: profile.options })
    const connectedLive = liveTargets.profileIds.has(profile.id) || (() => { try { return liveTargets.labels.has(connectionKey(profile.options)) } catch { return false } })()
    const drag = rowDragHandlers(memberKey, folderContext, index)
    return <div key={profile.id} className={'connection-list-row' + (bigQuerySelected?.id === profile.id && isBigQuery ? ' selected' : '') + rowDropClass(folderContext, index)} {...drag}>
      <button type="button" className="connection-choice" disabled={locked} onClick={() => pickRow({ bigQuery: profile })} onKeyDown={event => keyDown(event, { bigQuery: profile })} onDoubleClick={event => { if (gestures.matches('connections.connect', event)) connectButton.current?.click() }} title={[profile.options.displayName, `${profile.options.project} · ${profile.options.dataset || '<no default dataset>'}`].filter(Boolean).join('\n')}>
        <span className="connection-swatch" style={{ backgroundColor: theme.accent(profile.options.color) ?? 'var(--varia-connection-default)' }} />
        <Icon name="bigquery" />
        <span>
          <span className="connection-choice-title">{connectedLive && <span className="connect-live-dot" title="Connected in Object Explorer" aria-hidden="true" />}<strong>{profile.options.displayName ? name : <MiddleEllipsis {...nameEnds(name)} spoken />}</strong><EnvironmentTag environment={profile.options.environment} place="list" /></span>
          <small>{profile.options.displayName ? profile.options.project + ' · ' : ''}{bigQueryRowDetail(profile)}</small>
        </span>
      </button>
      <span className="connection-row-actions">
        <button type="button" className="ui-button icon-button favorite-button" data-profile-id={profile.id} aria-label={`${profile.favorite ? 'Unfavorite' : 'Favorite'} ${name}`} title={profile.favorite ? 'Remove from Favorites' : 'Add to Favorites'} disabled={locked} onClick={() => { pendingFavoriteFocus.current = profile.id; void saveBigQuery(!profile.favorite, profile) }}><Icon name={profile.favorite ? 'star-full' : 'star-empty'} /></button>
        <button type="button" className="ui-button icon-button" aria-label={`Remove Saved ${name}`} title="Remove Saved Connection" disabled={locked} onClick={event => { if (event.detail < 2) void removeBigQuery(profile) }}><Icon name="close" /></button>
      </span>
    </div>
  }
  function sqlRow(profile: ConnectionProfile, keyDown: (event: KeyboardEvent<HTMLButtonElement>, row: HistoryRow) => void, folderContext?: { readonly folderId: string; readonly keys: readonly string[] }, index = 0) {
    const k = entryKeys.get(profile.id)
    const memberKey = connectionFolderMemberKey({ options: profile.options })
    const connectedLive = liveTargets.profileIds.has(profile.id) || (!!k && liveTargets.labels.has(k))
    const name = profile.options.displayName || profile.options.server
    // As Object Explorer's server rows: a server without a custom name keeps the end of its own name, and its domain leads the second line.
    const own = profile.options.displayName ? undefined : serverNameParts(profile.options.server)
    const detail = [own ? own.domain : profile.options.server, profile.options.database || '', showsIdentity(profile.options.authentication) ? identityOf(profile.options.authentication) : profile.options.username ?? ''].filter(Boolean).join(' · ')
    const drag = rowDragHandlers(memberKey, folderContext, index)
    return <div key={profile.id} className={'connection-list-row' + (selected?.id === profile.id && !isBigQuery ? ' selected' : '') + rowDropClass(folderContext, index)} {...drag}>
      <button type="button" className="connection-choice" disabled={locked} onClick={() => pickRow({ sql: profile })} onKeyDown={event => keyDown(event, { sql: profile })} onDoubleClick={event => { if (gestures.matches('connections.connect', event)) connectButton.current?.click() }} title={rowTitle(profile.options)}>
        <span className="connection-swatch" style={{ backgroundColor: theme.accent(profile.options.color) ?? 'var(--varia-connection-default)' }} />
        <Icon name="server" />
        <span>
          <span className="connection-choice-title">{connectedLive && <span className="connect-live-dot" title="Connected in Object Explorer" aria-hidden="true" />}<strong>{own ? <MiddleEllipsis {...nameEnds(own.name)} spoken /> : name}</strong><EnvironmentTag environment={profile.options.environment} place="list" /></span>
          <small>{detail}</small>
        </span>
      </button>
      <span className="connection-row-actions">
        <button type="button" className="ui-button icon-button favorite-button" data-profile-id={profile.id} aria-label={`${profile.favorite ? 'Unfavorite' : 'Favorite'} ${name}`} title={profile.favorite ? 'Remove from Favorites' : 'Add to Favorites'} disabled={locked} onClick={() => { pendingFavoriteFocus.current = profile.id; void saveProfile(!profile.favorite, undefined, profile) }}><Icon name={profile.favorite ? 'star-full' : 'star-empty'} /></button>
        <button type="button" className="ui-button icon-button" aria-label={`Remove Saved ${name}`} title="Remove Saved Connection" disabled={locked} onClick={event => { if (event.detail < 2) void remove(profile) }}><Icon name="close" /></button>
      </span>
    </div>
  }
  /** Up and Down move through the shown rows of the list, from the filter box too; Tab still reaches each row's buttons. */
  function sourcesKey(event: KeyboardEvent<HTMLDivElement>) {
    const rows = [...sourcesPane.current?.querySelectorAll<HTMLButtonElement>('.connection-choice, .discovered-server') ?? []].filter(row => !row.disabled && row.getClientRects().length > 0)
    const fromFilter = event.target === filterInput.current
    const current = fromFilter ? -1 : rows.indexOf(event.target as HTMLButtonElement)
    if (!fromFilter && current < 0) return
    const next = listStep(current, rows.length, event.key, event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing)
    if (next === undefined) return
    event.preventDefault()
    if (next < 0) filterInput.current?.focus()
    else rows[next].focus()
  }
  function trap(event: KeyboardEvent<HTMLFormElement>) {
    if (sourcePrompt || confirmClose || reviewOpen) return
    // Connect moves focus to Stop. A held Enter must not turn its next repeat into a cancellation there.
    if (event.key === 'Enter' && event.repeat) { event.preventDefault(); return }
    if (closesDialogWindow(event, platform)) {
      event.preventDefault(); event.stopPropagation()
      if (changingPassword) stopChangePassword()
      else if (testing) stopTest()
      else if (busy) { if (!saving) stop() }
      else requestClose()
      return
    }
    // While changing password, Escape stops the request; while the Change Password panel is open, Escape dismisses it first.
    if (event.key === 'Escape' && changingPassword) { event.preventDefault(); event.stopPropagation(); stopChangePassword() }
    else if (event.key === 'Escape' && changePasswordPrompt) { event.preventDefault(); event.stopPropagation(); closeChangePassword(true) }
    // While testing, Escape stops the test, and while connecting, Escape is Stop, as the footer's buttons are.
    else if (event.key === 'Escape' && testing) { event.preventDefault(); event.stopPropagation(); stopTest() }
    else if (event.key === 'Escape' && busy) { event.preventDefault(); event.stopPropagation(); if (!saving) stop() }
    else if (event.key === 'Escape' && databasesSigningIn) { event.preventDefault(); event.stopPropagation(); stopDatabases() }
    else if (event.key === 'Escape' && creatingFolder) { event.preventDefault(); event.stopPropagation(); cancelCreateFolder() }
    else if (event.key === 'Escape' && renamingFolderId) { event.preventDefault(); event.stopPropagation(); cancelRenameFolder() }
    else if (event.key === 'Escape' && !locked) { event.preventDefault(); event.stopPropagation(); requestClose() }
    trapFocus(event)
  }
  function applyParsedString() {
    const parsed = parseConnectionString(pasteInput)
    const outcome = applyParsedConnectionString(options, parsed, connectionDefaults(platform))
    if (!outcome.applied) {
      setError('')
      warn(outcome.notice)
      return
    }
    if (outcome.resetFull || outcome.patch.authentication !== undefined && outcome.patch.authentication !== options.authentication) {
      rememberEdited.current = false
    }
    setShowPassword(false)
    if (outcome.resetFull) {
      setSqlAdvancedDraft({})
      sqlAdvancedEdited.current.clear()
    } else if (Object.keys(parsed.advancedPatch).length) {
      setSqlAdvancedDraft(current => {
        const next = { ...current }
        for (const key of Object.keys(parsed.advancedPatch) as (keyof AdvancedConnectionOptions)[]) delete next[key]
        return next
      })
    }
    if (outcome.server !== undefined && outcome.server !== options.server) changeServer(outcome.server, outcome.patch)
    else update(outcome.patch)
    setNotice(outcome.notice)
  }
  const copyPreview = () => {
    if (!preview || sqlAdvancedError) return
    clearTimeout(copyTimer.current)
    void window.varia.writeClipboardText(preview).then(result => {
      if (!alive.current) return
      if (result.ok) {
        setCopiedString(true)
        copyTimer.current = setTimeout(() => { if (alive.current) setCopiedString(false) }, 2000)
      } else {
        warn('Could not copy connection string.')
      }
    }, () => { if (alive.current) warn('Could not copy connection string.') })
  }

  const effectiveRailWidth = clampConnectRailWidth(dragRailWidth ?? railWidth, dialogWidth)
  const connectLabel = !isBigQuery && matchingTarget(options) && (options.password || rememberEdited.current) ? 'Update Credentials and Reconnect' : 'Connect'
  const formStyle = { '--connect-rail-width': `${effectiveRailWidth}px` } as React.CSSProperties

  // The name's form keeps a line for this, so a refused name moves no folder.
  const folderNameNote = <div className="connect-folder-note"><NoteSpace notes={folderNameNotes}><p className="field-note" id="connect-folder-name-error" role="alert" data-tone="error">{folderNameError && <><Icon name="error" />{folderNameError}</>}</p></NoteSpace></div>
  const folderNameInvalid = folderNameError ? { 'aria-invalid': true, 'aria-describedby': 'connect-folder-name-error' } as const : {}
  // BigQuery's Advanced tab says it under the field itself.
  const footerAdvancedError = isBigQuery && properties === 'advanced' ? '' : activeAdvancedError
  // On Connection Properties, the rejected-password sentence stands under the Password field; keep it in the footer only on other tabs.
  const passwordFieldShowsRejected = !isBigQuery && properties === 'properties' && passwordShown && (!storageNote || !!match) && !options.password && savedPasswordRejected
  // The library's own warnings may be joined to it: they stay.
  const footerNotice = passwordFieldShowsRejected ? notice.replace(rejectedNotice, '').trim() : notice
  /** What an out-of-range Advanced value says on the buttons it disables. */
  const advancedBlocked = activeAdvancedError ? { 'aria-describedby': advancedErrorId } : {}

  return <DialogWindow kind="connect" onClose={requestClose} raise={raise}>
    <form ref={setDialogRef} data-connect-dialog style={formStyle} className={'connection-modal connect-dialog' + (dialogWidth <= connectRailLimits.stackBelow ? ' is-stacked' : '')} role="dialog" aria-labelledby="connect-title" aria-modal={reviewOpen ? undefined : 'true'} aria-hidden={reviewOpen || undefined} tabIndex={-1} inert={!!sourcePrompt || reviewOpen || !!confirmClose} onSubmit={(event: FormEvent) => { event.preventDefault(); if (changePasswordPrompt) void submitChangePassword(); else if (isBigQuery) void connectBigQuery(); else void connect() }} onKeyDown={trap}>
      <DialogHeading id="connect-title" title="Connect" closeLabel="Close Connection Dialog" disabled={locked} onClose={requestClose} />
      <div className="connect-panes">
        <div ref={sourcesPane} className="connect-sources-pane" onKeyDown={sourcesKey}>
          <div className="connect-sources-header">
            <div className="connect-sources-top">
              <div className="connection-tabs" role="tablist" aria-label="Connection sources">{(['history', 'browse'] as const).map(value => <button type="button" className="page-tab" role="tab" key={value} aria-selected={tab === value} aria-controls="connection-sources" disabled={locked} onClick={() => setTab(value)}><TabLabel text={value === 'history' ? 'History' : 'Browse'} /></button>)}</div>
              <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={locked} title="Clear form for a new connection" onClick={reset}>Reset</button>
            </div>
            <SearchField className="connection-filter" inputRef={filterInput} label="Filter Connections" placeholder="Filter Connections" maxLength={256} value={filter} onChange={setFilter}
              // While a connection opens or is tested, Escape stops that instead (`trap`).
              onKeyDown={event => { if (event.key === 'Enter' || (event.key === 'Escape' && locked)) event.preventDefault() }} />
          </div>
          <div id="connection-sources" className="connection-sources" role="tabpanel" aria-label={tab === 'history' ? 'History' : 'Browse'}
            // The empty space under the last list drops as the ungrouped lists do. Anything else no list took (a gap between the
            // lists, the folder bar) drops nothing, so no line or outline may stay from the list the drag left.
            onDragOver={event => {
              if (tab !== 'history' || event.defaultPrevented) return
              if (belowRail(event)) belowFoldersDragOver(event)
              if (!event.defaultPrevented && folderDropTarget) setFolderDropTarget(undefined)
            }}
            onDrop={event => { if (tab === 'history' && belowRail(event)) belowFoldersDrop(event) }}
            onDragLeave={event => { if (folderDropTarget && !(isNode(event.relatedTarget) && event.currentTarget.contains(event.relatedTarget))) setFolderDropTarget(undefined) }}>
            {!loaded && <p className="connection-empty">Loading saved connections…</p>}
            {tab === 'browse' && isBigQuery ? <>
              <div className="browse-toolbar"><span>Google Cloud projects</span><button className="ui-button" data-control-variant="secondary" type="button" disabled={bigQueryLists.projectsBusy || locked || !bigQueryReady(bigQuery) && !bigQueryCredentialReady(bigQuery)} onClick={() => void bigQueryLists.loadProjects()}>Refresh</button></div>
              {bigQueryLists.projectsBusy && <p className="connection-empty">Loading projects…</p>}
              {matchingProjects.map(project => <button type="button" className="discovered-server" disabled={locked} key={project.id} onClick={() => { bigQueryUpdate({ project: project.id, ...project.id !== bigQuery.project ? { dataset: undefined } : {} }); setBigQuerySelectedId(undefined) }}><Icon name="project" /><span>{project.id}</span><small>{project.friendlyName}</small></button>)}
              {!bigQueryLists.projectsBusy && !bigQueryLists.projects.length && <p className="connection-empty">{bigQueryCredentialReady(bigQuery) ? 'No projects listed. You can type a project id.' : 'Choose the credential to list its projects.'}</p>}
              {!bigQueryLists.projectsBusy && bigQueryLists.projects.length > 0 && matchingProjects.length === 0 && <p className="connection-empty">No matching projects.</p>}
              {/* The form's line under Project reads the same note out while it shows it. */}
              <LoadStatus note={bigQueryLists.projectsNote} quiet={properties === 'properties' && !typedProjectProblem(bigQuery)} />
              {bigQueryLists.account.state === 'ok' && bigQueryLists.projects.length > 0 && <p className="field-note">Projects visible to {bigQueryLists.account.account.account}.</p>}
            </> : tab === 'history' ? <>
              <div className="connect-folders-bar">
                <button ref={newFolderButtonRef} type="button" className="ui-button connect-new-folder-btn" data-control-variant="secondary" data-control-size="dense" disabled={locked} aria-label="New Connection Folder" onClick={() => { if (creatingFolder) cancelCreateFolder(); else { setCreatingFolder(true); setNewFolderName(''); setFolderNameError(''); setRenamingFolderId(undefined) } }}><Icon name="add" /><span>Folder</span></button>
              </div>
              {creatingFolder && <div className="connect-folder-form">
                <input className="ui-field connect-folder-input" aria-label="New Folder Name" placeholder="Folder Name…" maxLength={80} value={newFolderName} autoFocus {...folderNameInvalid} onChange={event => { setNewFolderName(event.target.value); setFolderNameError('') }} onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submitNewFolder() }
                  else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelCreateFolder() }
                }} />
                <button type="button" className="ui-button primary" data-control-size="dense" disabled={locked || !newFolderName.trim()} onClick={submitNewFolder}>Create</button>
                <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={cancelCreateFolder}>Cancel</button>
                {folderNameNote}
              </div>}
              {groupedHistory.groups.map(({ folder, items }, folderIndex) => {
                const isRenaming = renamingFolderId === folder.id
                const folderKeys = unfilteredKeysByFolder.get(folder.id) ?? []
                const isDropTarget = folderDropTarget === `folder:${folder.id}`
                if (isRenaming) {
                  return <div key={folder.id} className={'connect-folder-section connect-folder-renaming' + (isDropTarget ? ' connect-folder-drop-active' : '')}>
                    <div className="connect-folder-rename">
                      <input className="ui-field connect-folder-input" aria-label={`Rename Folder ${folder.name}`} maxLength={80} value={renameFolderName} autoFocus {...folderNameInvalid} onChange={event => { setRenameFolderName(event.target.value); setFolderNameError('') }} onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submitRenameFolder() }
                        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelRenameFolder() }
                      }} />
                      <button type="button" className="ui-button primary" data-control-size="dense" disabled={locked || !renameFolderName.trim()} onClick={submitRenameFolder}>Save</button>
                      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={cancelRenameFolder}>Cancel</button>
                      {folderNameNote}
                    </div>
                    {!folder.collapsed && profileRows(items, filterQuery ? 'No matching connections in this folder' : 'Drag a connection here or assign it in Labels & custom properties.', { folderId: folder.id, keys: folderKeys })}
                  </div>
                }
                const isLastDrop = folderDropTarget === 'folders-end' && folderIndex === groupedHistory.groups.length - 1
                return <details key={folder.id} className={'connect-folder-section' + (isDropTarget ? ' connect-folder-drop-active' : '') + (isLastDrop ? ' connect-folder-drop-after' : '')} open={!folder.collapsed}
                  onToggle={event => {
                    const nextCollapsed = !event.currentTarget.open
                    if (nextCollapsed !== !!folder.collapsed) connectionFolders.setCollapsed(folder.id, nextCollapsed)
                  }}
                  onDragOver={event => {
                    if (!draggingMemberKey && (!draggingFolderId || draggingFolderId === folder.id)) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    setFolderDropTarget(`folder:${folder.id}`)
                  }}
                  onDrop={event => {
                    if (draggingFolderId && draggingFolderId !== folder.id) {
                      event.preventDefault()
                      connectionFolders.reorderFolder(draggingFolderId, folderIndex)
                      clearFolderDrag()
                      return
                    }
                    if (draggingMemberKey) {
                      event.preventDefault()
                      // Off the rows (the header, the space under the last row) a connection goes last in the folder.
                      dropMemberInFolder(draggingMemberKey, folder.id, folderKeys)
                      clearFolderDrag()
                    }
                  }}>
                  <Summary className="connect-folder-summary" data-folder-summary={folder.id} draggable={!locked && groupedHistory.groups.length > 1}
                    onDragStart={event => {
                      setDraggingFolderId(folder.id)
                      setDraggingMemberKey(undefined)
                      event.dataTransfer.setData('application/x-varia-connect-folder', folder.id)
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragEnd={clearFolderDrag}>
                    <span className="connect-folder-title" title={folder.name}><Icon name={folder.collapsed ? 'folder' : 'folder-opened'} /><span className="connect-folder-name">{folder.name}</span><span className="connect-folder-count">({items.length})</span></span>
                    <span className="connect-folder-actions" onClick={event => event.stopPropagation()}>
                      <button type="button" className="ui-button icon-button" aria-label={`Rename Folder ${folder.name}`} title="Rename Folder" disabled={locked} onClick={() => { setRenamingFolderId(folder.id); setRenameFolderName(folder.name); setFolderNameError(''); setCreatingFolder(false) }}><Icon name="edit" /></button>
                      <button type="button" className="ui-button icon-button" aria-label={`Delete Folder ${folder.name}`} title="Delete Folder (connections move to ungrouped)" disabled={locked} onClick={event => { if (event.detail < 2) deleteFolder(folder.id, folderIndex) }}><Icon name="trash" /></button>
                    </span>
                  </Summary>
                  {profileRows(items, filterQuery ? 'No matching connections in this folder' : 'Drag a connection here or assign it in Labels & custom properties.', { folderId: folder.id, keys: folderKeys })}
                </details>
              })}
              <div className={'connect-ungrouped-drop' + (folderDropTarget === 'ungrouped' ? ' connect-folder-drop-active' : '')}
                onDragOver={belowFoldersDragOver} onDrop={belowFoldersDrop}>
                <details open>
                  <Summary>Favorites ({favoriteCount})</Summary>
                  {(favorite.length > 0 || !favoriteCount) && profileRows(favorite, filterQuery && hasFavorites ? 'No matching favorite connections' : 'No favorite connections')}
                  {favoriteFolders.map(({ folder, count }) => <p className="connection-empty" key={folder.id}>In folder <bdi>{folder.name}</bdi> ({count})</p>)}
                </details>
                {savedOnly.length > 0 && <details open><Summary>Saved ({savedOnly.length})</Summary>{profileRows(savedOnly, '')}</details>}
                <details open><Summary>Recent connections ({recent.length})</Summary>{profileRows(recent, filterQuery && hasRecent ? 'No matching recent connections' : 'No recent connections')}</details>
              </div>
            </> : <>
              <div className="browse-toolbar"><label htmlFor="browse-scope">Server Source</label><select className="ui-field" id="browse-scope" value={scope} disabled={locked} onChange={event => { browseRequest.current++; setBrowseBusy(false); setBrowseNote(''); setScope(event.target.value as typeof scope) }}><option value="local">Local</option><option value="network">Network</option><option value="registered">Registered Servers</option></select>{scope !== 'registered' && <button className="ui-button" data-control-variant="secondary" type="button" disabled={browseBusy || locked} onClick={() => void browse(scope)}>Refresh</button>}</div>
              {scope === 'registered' ? <>{profileRows(filtered.filter(profile => profile.registered).map(sql => ({ sql })), filterQuery && hasRegistered ? 'No matching registered servers.' : 'No registered servers. Use Register Server to add one.')}<p className="field-note">Registered servers are saved in Varia on this computer.</p></> : <>
                {browseBusy && <p className="connection-empty">Discovering {scope} servers…</p>}
                {matchingServers.map(server => <button type="button" className="discovered-server" disabled={locked} key={server.server} onClick={() => { labelsOf.forget('displayName'); changeServer(server.server, { database: '', password: '', displayName: '' }) }}><Icon name="server" /><span>{server.server}</span><small>{server.version}</small></button>)}
                {!browseBusy && !servers.length && <p className="connection-empty">No servers found. You can type a server name.</p>}
                {!browseBusy && servers.length > 0 && matchingServers.length === 0 && <p className="connection-empty">No matching servers.</p>}
                {browseNote && <p className="field-note" data-tone="warning"><Icon name="warning" />{browseNote}</p>}
              </>}
            </>}
          </div>
        </div>
        <SplitSash
          className="connect-splitter"
          side="left"
          label="Resize saved connections list"
          value={effectiveRailWidth}
          bounds={connectSplitBounds}
          containerWidth={dialogWidth}
          step={16}
          shiftStep={32}
          disabled={locked}
          onDragPreview={setDragRailWidth}
          onCommit={next => { setRailWidth(next); saveRailWidth(next) }}
          onReset={() => { setRailWidth(connectRailLimits.defaultWidth); saveRailWidth(connectRailLimits.defaultWidth) }}
        />
        <div className="connect-form-pane">
          <div className="connect-form-header">
            <div className="connect-engine-row">
              <Segmented id="connect-server-type" label="Server Type" manual segments={serverTypeSegments} value={serverType.type} disabled={locked} onChange={type => changeServerType(type as ProviderId)} />
              <div className="connect-header-actions">
                {isBigQuery
                  ? <button className="ui-button" data-control-variant="secondary" data-control-size="dense" type="button" title={activeAdvancedError || undefined} {...advancedBlocked} disabled={locked || !loaded || !ready} onClick={() => void saveBigQuery(!bigQuerySelected?.favorite)}><Icon name={bigQuerySelected?.favorite ? 'star-full' : 'star-empty'} />{bigQuerySelected?.favorite ? 'Remove Favorite' : 'Add Favorite'}</button>
                  : <>
                      <button className="ui-button" data-control-variant="secondary" data-control-size="dense" type="button" title={activeAdvancedError || undefined} {...advancedBlocked} disabled={locked || !loaded || !authReady || !!sqlAdvancedError} onClick={() => void saveProfile(!selected?.favorite)}><Icon name={selected?.favorite ? 'star-full' : 'star-empty'} />{selected?.favorite ? 'Remove Favorite' : 'Add Favorite'}</button>
                      <button className="ui-button" data-control-variant="secondary" data-control-size="dense" type="button" title={activeAdvancedError || undefined} {...advancedBlocked} disabled={locked || !loaded || !authReady || !!sqlAdvancedError} onClick={() => void saveProfile(undefined, !selected?.registered)}>{selected?.registered ? 'Unregister Server' : 'Register Server'}</button>
                    </>}
              </div>
            </div>
            <div className="connection-tabs connection-property-tabs" role="tablist" aria-label="Connection details">
              <button type="button" className="page-tab" role="tab" aria-selected={properties === 'properties'} aria-controls="connection-properties" onClick={() => setProperties('properties')}><TabLabel text="Connection Properties" /></button>
              <button type="button" className="page-tab" role="tab" aria-selected={properties === 'advanced'} aria-controls="connection-properties" aria-label={advSummaryText ? `Advanced (${advBadgeCount} set)` : 'Advanced'} disabled={!!changePasswordPrompt} onClick={() => setProperties('advanced')}><TabLabel text="Advanced" /><span className="connect-tab-badge" aria-hidden="true" data-empty={advBadgeCount === 0 || undefined}>{advBadgeCount > 0 ? advBadgeCount : ''}</span></button>
              {!isBigQuery && <button type="button" className="page-tab" role="tab" aria-selected={properties === 'string'} aria-controls="connection-properties" disabled={!!changePasswordPrompt} onClick={() => setProperties('string')}><TabLabel text="Connection String" /></button>}
            </div>
          </div>
          <div className="connect-form-scroll">
            <div id="connection-properties" role="tabpanel" aria-label={properties === 'properties' ? 'Connection Properties' : properties === 'advanced' ? 'Advanced Properties' : 'Connection String'}>
              {properties === 'properties' && <>
                <div className="property-grid">
                  {isBigQuery ? <BigQueryConnectFields options={bigQuery} keyFileName={bigQueryKeyName} locked={locked} lists={bigQueryLists} onChange={bigQueryUpdate} onAuthentication={bigQueryAuthentication} onBrowseKeyFile={() => void pickKeyFile()} /> : <>
                    <div className="property-row">
                      <label htmlFor="connect-server">Server Name</label>
                      <div className="property-input-action connect-server-input">
                        <input className="ui-field" id="connect-server" list="known-servers" aria-required="true" aria-invalid={missingServerAttempts > 0 || undefined} aria-describedby={missingServerAttempts ? 'connect-server-error' : undefined} maxLength={256} disabled={locked} value={options.server} placeholder="localhost,1433 or server\instance" onChange={event => changeServer(event.target.value)} />
                        {missingServerAttempts > 0 && <p className="field-note" data-tone="error" id="connect-server-error" role="alert">Enter a server name.</p>}
                      </div>
                      <datalist id="known-servers">{[...new Set(library.profiles.map(profile => profile.options.server))].map(server => <option key={server} value={server} />)}</datalist>
                    </div>
                    <div className="property-row"><label htmlFor="connect-auth">Authentication</label><select className="ui-field" id="connect-auth" value={options.authentication} disabled={locked} onChange={event => update({ authentication: event.target.value as AuthenticationMode, password: '' })}>{authenticationModes.map(mode => <option key={mode} value={mode}>{authenticationCatalog[mode].label}</option>)}</select></div>
                    <div className="property-row"><label htmlFor="connect-user">{auth.userLabel}</label><input className="ui-field" id="connect-user" required={requiresUser(options.authentication)} disabled={locked || showsIdentity(options.authentication)} autoComplete="off" maxLength={128} placeholder={userPlaceholders[options.authentication]} value={showsIdentity(options.authentication) ? identityOf(options.authentication) : options.username ?? ''} onChange={event => update({ username: event.target.value })} /></div>
                    {/* Only the types with a password show Password and Remember password; the others have nothing to type there. */}
                    {passwordShown && <>
                      <div className="property-row">
                        <label htmlFor="connect-password">Password</label>
                        <div className="property-input-action">
                          <input className="ui-field" id="connect-password" type={showPassword && !!options.password ? 'text' : 'password'} autoComplete="off" disabled={locked || !!changePasswordPrompt} maxLength={1024} value={options.password ?? ''} {...hasSavedPassword ? { placeholder: '••••••••', 'aria-describedby': 'connect-password-saved' } : options.password ? saveNote ? { 'aria-describedby': 'connect-password-save-note' } : {} : savedPasswordRejected ? { 'aria-describedby': 'connect-password-rejected' } : {}} onChange={event => { if (!event.target.value) setShowPassword(false); update({ password: event.target.value }) }} />
                          <button type="button" className="ui-button icon-button" data-control-variant="secondary" aria-label={showPassword ? 'Hide Password' : 'Show Password'} title={showPassword ? 'Hide Password' : 'Show Password'} disabled={locked || !!changePasswordPrompt || !options.password} onClick={() => setShowPassword(current => !current)}><Icon name="eye" /></button>
                        </div>
                        {hasSavedPassword && <span id="connect-password-saved" className="visually-hidden">A saved password will be used. Type to replace it.</span>}
                      </div>
                      <div className="property-row"><span /><label className="checkbox-label"><input type="checkbox" checked={remember && rememberable} disabled={locked || !rememberable} {...storageNote ? { 'aria-describedby': 'connect-remember-note' } : {}} onChange={event => { rememberEdited.current = true; clearOutcome(); setRemember(event.target.checked) }} /><span>Remember password</span></label></div>
                      {/* Kept while it is empty: typing a password or checking the box moves no field below. */}
                      {(!storageNote || match) && <div className="property-row connect-note-row"><span /><NoteSpace notes={passwordNotes}>{options.password
                        ? saveNote && <p className="field-note" id="connect-password-save-note">{saveNote}</p>
                        : savedPasswordRejected ? <p className="field-note" data-tone="warning" id="connect-password-rejected"><Icon name="warning" />{rejectedNotice}</p>
                          : match && rememberable && !remember && rememberEdited.current ? <p className="field-note" id="connect-password-forget-note">{forgetsSaved}</p>
                            : hasSavedPassword && <span className="connect-pw-saved"><Icon name="lock" />{passwordSaved}</span>}</NoteSpace></div>}
                      {storageNote && <div className="property-row"><span /><p className="field-note" id="connect-remember-note">{storageNote}</p></div>}
                      {changePasswordPrompt && <section ref={changePasswordBox} className="connect-change-password" aria-labelledby="connect-change-password-title" onKeyDown={event => {
                        if (event.key === 'Enter' && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !event.nativeEvent.isComposing && (event.target as HTMLElement)?.tagName === 'INPUT') {
                          event.preventDefault(); event.stopPropagation(); void submitChangePassword()
                        }
                      }}>
                        <div className="connect-change-password-header">
                          <Icon name="key" />
                          <div className="connect-change-password-title">
                            <h3 id="connect-change-password-title">{changePasswordPrompt.code === 18487 ? 'Password expired' : 'Password must be changed'}</h3>
                            <p className="field-note">{changePasswordPrompt.code === 18487
                              ? 'The password for this SQL login has expired. Enter a new password to update it and connect.'
                              : 'SQL Server requires a new password for this login before signing in.'}</p>
                          </div>
                        </div>
                        <div className="property-grid">
                          <div className="property-row">
                            <span className="connect-change-password-label">Login</span>
                            <span className="connect-change-password-login">{changePasswordPrompt.options.username} on {changePasswordPrompt.options.server}</span>
                          </div>
                          {changeNeedsCurrent && <div className="property-row">
                            <label htmlFor="connect-current-password">Current Password</label>
                            <div className="property-input-action">
                              <input className="ui-field" id="connect-current-password" type={showCurrentPassword && !!currentPasswordInput ? 'text' : 'password'} autoComplete="current-password" disabled={changingPassword} maxLength={1024} value={currentPasswordInput} {...passwordProblem('current')} onChange={event => { if (!event.target.value) setShowCurrentPassword(false); setCurrentPasswordInput(event.target.value); setChangePasswordNote(undefined); setChangePasswordError('') }} />
                              <button type="button" className="ui-button icon-button" data-control-variant="secondary" aria-label={showCurrentPassword ? 'Hide Current Password' : 'Show Current Password'} title={showCurrentPassword ? 'Hide Current Password' : 'Show Current Password'} disabled={changingPassword || !currentPasswordInput} onClick={() => setShowCurrentPassword(current => !current)}><Icon name="eye" /></button>
                            </div>
                          </div>}
                          {changeUsesSavedCurrent && <div className="property-row"><span /><p className="field-note">Using the saved password as the current password.</p></div>}
                          <div className="property-row">
                            <label htmlFor="connect-new-password">New Password</label>
                            <div className="property-input-action">
                              <input className="ui-field" id="connect-new-password" type={showNewPassword && !!newPasswordInput ? 'text' : 'password'} autoComplete="new-password" disabled={changingPassword} maxLength={128} value={newPasswordInput} {...passwordProblem('new')} onChange={event => { if (!event.target.value) setShowNewPassword(false); setNewPasswordInput(event.target.value); setChangePasswordNote(undefined); setChangePasswordError('') }} />
                              <button type="button" className="ui-button icon-button" data-control-variant="secondary" aria-label={showNewPassword ? 'Hide New Password' : 'Show New Password'} title={showNewPassword ? 'Hide New Password' : 'Show New Password'} disabled={changingPassword || !newPasswordInput} onClick={() => setShowNewPassword(current => !current)}><Icon name="eye" /></button>
                            </div>
                          </div>
                          <div className="property-row">
                            <label htmlFor="connect-confirm-password">Confirm New Password</label>
                            <div className="property-input-action">
                              <input className="ui-field" id="connect-confirm-password" type={showConfirmPassword && !!confirmPasswordInput ? 'text' : 'password'} autoComplete="new-password" disabled={changingPassword} maxLength={128} value={confirmPasswordInput} {...passwordProblem('confirm')} onChange={event => { if (!event.target.value) setShowConfirmPassword(false); setConfirmPasswordInput(event.target.value); setChangePasswordNote(undefined); setChangePasswordError('') }} />
                              <button type="button" className="ui-button icon-button" data-control-variant="secondary" aria-label={showConfirmPassword ? 'Hide Confirm Password' : 'Show Confirm Password'} title={showConfirmPassword ? 'Hide Confirm Password' : 'Show Confirm Password'} disabled={changingPassword || !confirmPasswordInput} onClick={() => setShowConfirmPassword(current => !current)}><Icon name="eye" /></button>
                            </div>
                          </div>
                          {/* Kept while it is empty: what it says never moves the buttons below. */}
                          <div className="property-row connect-note-row"><span /><NoteSpace notes={changeNotes}>{shownPasswordNote && <p className="field-note" id="connect-change-password-note" {...shownPasswordNote.field ? { role: 'alert', 'data-tone': 'error' } : { role: 'status' }}>{shownPasswordNote.field && <Icon name="error" />}{shownPasswordNote.text}</p>}</NoteSpace></div>
                        </div>
                        {changePasswordError && <div className="connect-change-password-error">
                          <InlineError message={changePasswordError} details={changePasswordDetails} context={`Changing password on ${changePasswordPrompt.options.server}`}>
                            {changePasswordDetails && <FailureDetails details={changePasswordDetails} />}
                          </InlineError>
                        </div>}
                        <div className="connect-change-password-actions">
                          <button type="submit" className="ui-button primary" data-control-size="dense" data-reserve-label={changePasswordLabel} data-reserve-busy-label={changingPasswordLabel} disabled={changingPassword || !changePasswordReady}><span>{changingPassword ? changingPasswordLabel : changePasswordLabel}</span></button>
                          <button ref={changePasswordStopButton} type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" data-reserve-label={cancelLabel} onClick={() => changingPassword ? stopChangePassword() : closeChangePassword(true)}><span>{changingPassword ? 'Stop' : cancelLabel}</span></button>
                        </div>
                      </section>}
                    </>}
                    {authNote && <div className="property-row"><span /><p className="field-note" id="connect-auth-note">{authNote}</p></div>}
                    <div className="property-row"><label htmlFor="connect-database">Database Name</label><div className="property-input-action"><input className="ui-field" id="connect-database" list="available-databases" maxLength={128} disabled={locked} placeholder="<default>" value={options.database} onFocus={() => { if (!databasesNeedBrowser && dbLoadedKey.current !== databasesKey(currentOptions.current)) void loadDatabases('focus') }} onChange={event => update({ database: event.target.value })} /><button ref={databasesButton} className="ui-button icon-button" data-control-variant="secondary" type="button" aria-label={databasesSigningIn ? 'Stop Loading Databases' : 'Load Databases'} title={databasesSigningIn ? 'Stop Loading Databases' : activeAdvancedError || (databasesNeedBrowser ? 'Load databases from this server (signs in with your web browser)' : 'Load databases from this server')} {...advancedBlocked} disabled={locked || !databasesSigningIn && (dbBusy || !authReady || !!sqlAdvancedError)} onClick={event => { if (!databasesSigningIn) void loadDatabases('action'); else if (event.detail < 2) stopDatabases() /* not the second press of the double-click that started it */ }}><Icon name={databasesSigningIn ? 'debug-stop' : dbBusy ? 'loading' : 'refresh'} spin={dbBusy && !databasesSigningIn} /></button></div><datalist id="available-databases"><option value="" label="<default>" />{databases.map(database => <option key={database.name} value={database.name} />)}</datalist></div>
                    {/* The list loads as the field takes focus: its line is always there, and only a failure's words need more. */}
                    <div className="property-row connect-note-row"><span /><NoteSpace notes={[databasesNeedBrowser ? databasesSignIn : databasesLoading, noDatabases]}><div><LoadStatus note={dbBusy ? { text: databasesSigningIn ? databasesSignIn : databasesLoading } : dbNote} />{!dbBusy && dbDetails && <FailureDetails details={dbDetails} />}</div></NoteSpace></div>
                    <fieldset className="property-section connect-security-group">
                      <legend>TLS &amp; certificate security</legend>
                      <div className="property-grid">
                        <div className="property-row"><label htmlFor="connect-encrypt">Encrypt</label><select className="ui-field" id="connect-encrypt" value={options.encrypt ?? 'mandatory'} disabled={locked} onChange={event => update({ encrypt: event.target.value as ConnectionOptions['encrypt'] })}><option value="optional">Optional</option><option value="mandatory">Mandatory</option><option value="strict">Strict</option></select></div>
                        <div className="property-row"><span /><label className="checkbox-label"><input type="checkbox" checked={options.encrypt !== 'strict' && options.trustServerCertificate} disabled={locked || options.encrypt === 'strict'} onChange={event => update({ trustServerCertificate: event.target.checked })} /><span>Trust server certificate</span></label></div>
                        <div className="property-row"><label htmlFor="connect-hostname">Host Name in Certificate</label><input className="ui-field" id="connect-hostname" maxLength={256} disabled={locked} value={options.hostNameInCertificate ?? ''} onChange={event => update({ hostNameInCertificate: event.target.value })} /></div>
                      </div>
                    </fieldset>
                  </>}
                </div>
                <fieldset id="connect-custom" className="property-section custom-properties" aria-label="Labels & custom properties">
                  <legend>Labels &amp; custom properties</legend>
                  <div className="property-grid">
                    <div className="property-row"><label htmlFor="connect-name">Name</label><input className="ui-field" id="connect-name" maxLength={128} disabled={locked} value={labelled.displayName ?? ''} placeholder="Optional connection name" onChange={event => labelEdit({ displayName: event.target.value })} /></div>
                    <div className="property-row">
                      <label htmlFor="connect-color-custom">Color</label>
                      <div className="connect-swatches">
                        {palette.map(([name, color]) => {
                          const selectedSwatch = (labelled.color ?? '').toLowerCase() === color.toLowerCase()
                          return <button key={name} type="button" className="connect-swatch-btn" aria-label={`${name} Connection Color`} aria-pressed={selectedSwatch} title={name} disabled={locked} style={{ backgroundColor: color ? theme.accent(color) ?? 'var(--varia-connection-default)' : 'var(--varia-connection-default)' }} onClick={() => labelEdit({ color: color || undefined })}>{selectedSwatch && <Icon name="check" />}</button>
                        })}
                        <CustomConnectionColor id="connect-color-custom" label="Custom Connection Color" stored={labelled.color} active={active} disabled={locked} onChange={color => labelEdit({ color })} />
                      </div>
                    </div>
                    <div className="property-row"><label htmlFor="connect-environment">Environment</label><EnvironmentField id="connect-environment" controlClassName="ui-field" value={labelled.environment} disabled={locked} onChange={environment => labelEdit({ environment })} /></div>
                    {foldersState.folders.length > 0 && <div className="property-row"><label htmlFor="connect-folder">Folder</label><select className="ui-field" id="connect-folder" disabled={locked || !activeMemberKey} value={activeFolderId} onChange={event => { const nextFolder = event.target.value; clearOutcome(); if (isBigQuery) setBigQueryFolderDraft(nextFolder); else setSqlFolderDraft(nextFolder) }}><option value="">None (Ungrouped)</option>{foldersState.folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></div>}
                    <div className="property-row"><label htmlFor="connect-auto-reconnect">Reconnect on Startup</label><select className="ui-field" id="connect-auto-reconnect" disabled={locked} value={isBigQuery ? bigQueryReconnect : autoReconnect} onChange={event => { const value = event.target.value as ConnectionDetails['autoReconnect']; if (isBigQuery) { bigQueryLabelsOf.edit(['autoReconnect'], labelPlace(bigQuery.project)); bigQueryUpdate({}); setBigQueryReconnect(value) } else { ownLabels(['autoReconnect']); markEdited(); clearOutcome(); setAutoReconnect(value) } }}><option value="inherit">Use global default</option><option value="on">On</option><option value="off">Off</option></select></div>
                    <div className="property-row"><span /><label className="checkbox-label" htmlFor="connect-read-only"><input id="connect-read-only" type="checkbox" disabled={locked} checked={!!labelled.readOnly} onChange={event => labelEdit({ readOnly: event.target.checked })} /><span>Open tabs read-only by default</span></label></div>
                  </div>
                </fieldset>
              </>}
              {properties === 'advanced' && (isBigQuery
                ? <BigQueryAdvanced options={bigQuery} savedCostPrompt={bigQuerySavedCostPrompt} savedCostThreshold={bigQuerySavedCostThreshold} defaultCostThreshold={defaultCostThreshold} locked={locked} errorId={advancedErrorId} draft={bigQueryAdvancedDraft} onDraftChange={bigQueryDraftChange} onChange={bigQueryUpdate} />
                : <SqlAdvancedPanel value={options.advanced ?? {}} draft={sqlAdvancedDraft} edited={sqlAdvancedEdited.current} errors={sqlAdvancedErrors} shownError={sqlAdvancedErrorEntry?.[0]} executionTimeout={executionTimeout} locked={locked} onChange={(next, nextDraft) => { setSqlAdvancedDraft(nextDraft); if (next !== undefined) update({ advanced: next }); else { markEdited(); clearOutcome() } }} onReset={() => { sqlAdvancedEdited.current.clear(); setSqlAdvancedDraft({}); update({ advanced: {} }) }} />)}
              {properties === 'string' && !isBigQuery && <div className="connection-preview">
                <div className="connect-preview-header">
                  <span className="field-note">Preview generated by SqlClient (password omitted).</span>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" title={activeAdvancedError || undefined} {...advancedBlocked} disabled={!preview || !authReady || !!sqlAdvancedError || !options.server.trim()} onClick={copyPreview}>{copiedString ? 'Copied' : 'Copy'}</button>
                </div>
                <textarea className="ui-field" aria-label="Connection String Preview" readOnly value={preview || 'Preparing connection string…'} />
                <div className="connect-paste-box">
                  <label htmlFor="connect-paste-string">Paste Connection String</label>
                  <textarea id="connect-paste-string" className="ui-field" aria-label="Paste Connection String" disabled={locked} placeholder="Server=tcp:server.database.windows.net,1433;Initial Catalog=SalesLedger;User ID=reader;Encrypt=True;" value={pasteInput} onChange={event => setPasteInput(event.target.value)} />
                  <div className="connect-paste-actions">
                    <span className="field-note">Passwords are never imported automatically.</span>
                    <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={locked || !pasteInput.trim()} onClick={applyParsedString}>Parse &amp; Fill Form</button>
                  </div>
                </div>
              </div>}
            </div>
          </div>
        </div>
      </div>
      <div className="connect-actions">
        {(busy || testing || tested || footerNotice || serverType.previous || (busyNotice && !confirmClose && !sourcePrompt) || error || folderError || footerAdvancedError) && <div className="connect-outcome">
          {busy && <p className="field-note connect-wait" role="status"><Icon name="loading" spin />{!isBigQuery && options.authentication === 'entraMfa' ? mfaWaiting : connectingLabel}</p>}
          {testing && <p className="field-note connect-wait" role="status"><Icon name="loading" spin />{testing.kind === 'save' ? `Checking the password with ${testing.server}…` : `Testing the connection to ${testing.server}…`}{!isBigQuery && options.authentication === 'entraMfa' ? ' Complete the sign-in in your web browser.' : ''}</p>}
          {tested && <div className="connect-tested" role="status"><p className="field-note" data-tone="success"><Icon name="pass" />{tested.text}</p>{tested.warning && <p className="field-note" data-tone="warning"><Icon name="warning" />{tested.warning}</p>}</div>}
          {footerNotice && <p className="field-note" role="status" {...said.warning ? { 'data-tone': 'warning' } : {}}>{said.warning && <Icon name="warning" />}{footerNotice}{lastRemoved && <> <button type="button" className="ui-button connect-inline-action" data-control-size="dense" disabled={locked} onClick={() => void undoRemove()}>Undo</button></>}</p>}
          {serverType.previous && <p className="field-note" role="status">Server type changed to {serverTypeLabels[serverType.type]}; the {serverTypeLabels[serverType.previous]} fields are kept. <button type="button" className="ui-button connect-inline-action" data-control-size="dense" disabled={locked} onClick={undoServerTypeChange}>Undo</button></p>}
          {busyNotice && !confirmClose && !sourcePrompt && <p className="field-note" role="status">{busyNotice}</p>}
          {!error && folderError && <p className="field-note" role="alert" data-tone="warning"><Icon name="warning" />{folderError}</p>}
          {footerAdvancedError && <p className="field-note" id={advancedErrorId} role="alert" data-tone="error"><Icon name="error" />{footerAdvancedError}</p>}
          {error && <div ref={failureBox} className="connect-failure">
            <InlineError message={error} code={shownFailure?.code} details={shownFailure?.details} context={shownFailure ? `${shownFailure.checking === 'save' ? 'Checking the password with' : shownFailure.checking ? 'Testing the connection to' : 'Connecting to'} ${shownFailure.server}` : undefined} actions={fixActions}
              note={fix === 'strict' ? strictCertificate : fix === 'pinned' ? pinnedCertificate : undefined}>
              {shownFailure?.details && <FailureDetails details={shownFailure.details} />}
            </InlineError>
          </div>}
        </div>}
        {!locked && !activeAdvancedError && (connectUnavailableReason || (!isBigQuery && requiresUser(options.authentication))) &&
          <p id={unavailableReasonId} className="field-note connect-unavailable-note" aria-hidden={!connectUnavailableReason || undefined}>{connectUnavailableReason}</p>}
        <DialogFooter wrap>
          <div>
            <ConnectFooterReset disabled={locked} onReset={reset} />
            <button className="ui-button" data-control-variant="secondary" type="button" data-reserve-label={testConnectionLabel} title={testing ? undefined : connectUnavailableReason || 'Sign in with these settings without saving them or opening a session'} aria-describedby={activeAdvancedError ? advancedErrorId : !locked && !testing && connectUnavailableReason ? unavailableReasonId : undefined} disabled={testing ? false : locked || !!changePasswordPrompt || !loaded || !ready} onClick={() => { if (testing) stopTest(); else if (isBigQuery) void testBigQuery(); else void testConnection() }}><span>{testing ? 'Stop' : testConnectionLabel}</span></button>
          </div>
          <div className="connect-footer-end">
            <button ref={saveButton} className="ui-button" data-control-variant="secondary" type="button" title={connectUnavailableReason || saveTitle} aria-describedby={activeAdvancedError ? advancedErrorId : !locked && connectUnavailableReason ? unavailableReasonId : undefined} disabled={locked || !!changePasswordPrompt || !loaded || !ready} onClick={() => void save()}>Save</button>
            <button ref={connectButton} className="ui-button primary" type={changePasswordPrompt ? 'button' : 'submit'} data-reserve-label={pendingConnectLabel ?? connectLabel} data-reserve-busy-label={connectingLabel} title={connectUnavailableReason || undefined} aria-describedby={activeAdvancedError ? advancedErrorId : !locked && connectUnavailableReason ? unavailableReasonId : undefined} disabled={locked || !!changePasswordPrompt || !loaded || !ready} onKeyDown={() => { redirectStopToConnect.current = false }}><span>{busy ? connectingLabel : connectLabel}</span></button>
            <button ref={stopButton} className="ui-button" data-control-variant="secondary" type="button" data-reserve-label={cancelLabel} disabled={saving} onPointerDown={() => { redirectStopToConnect.current = false }} onFocus={() => { if (redirectStopToConnect.current) { redirectStopToConnect.current = false; if (!busy && !checkingSave) connectButton.current?.focus() } }} onClick={changingPassword ? stopChangePassword : busy ? stop : testing ? stopTest : requestClose}><span>{busy ? 'Stop' : cancelLabel}</span></button>
          </div>
        </DialogFooter>
      </div>
    </form>
    {review}
    {confirmClose && <SubDialog title={confirmClose.target ? `Save changes to ${confirmClose.target.options.displayName || confirmClose.target.options.server}?` : confirmClose.bigQueryTarget ? `Save changes to ${confirmClose.bigQueryTarget.options.displayName || confirmClose.bigQueryTarget.options.project}?` : isBigQuery ? `Save ${bigQuery.displayName || bigQuery.project} to History?` : `Save ${options.displayName || options.server} to History?`} okLabel="Save" alternative={{ label: "Don't Save", run: () => { const { type, next } = confirmClose; setConfirmClose(undefined); finishAfter(next, type) } }}
      onOk={() => { const { type, next } = confirmClose; setConfirmClose(undefined); void save().then(saved => { if (saved === 'saved') finishAfter(next, type) }) }} onCancel={() => setConfirmClose(undefined)}>
      <p>{confirmClose.target || confirmClose.bigQueryTarget
        ? `You changed this saved connection. Save the changes to History and its Object Explorer connections before ${confirmClose.next === 'close' ? 'closing' : 'switching connections'}?`
        : `This connection is not saved. Save it to History before ${confirmClose.next === 'close' ? 'closing' : 'switching connections'}?`}</p>
      {busyNotice && <p className="field-note" role="status">{busyNotice}</p>}
    </SubDialog>}
    {sourcePrompt && <SubDialog title="Use this token file?" okLabel="Use It" onOk={() => void confirmSource(sourcePrompt)} onCancel={() => setSourcePrompt(undefined)}>
      <p>{sourcePrompt.name} signs in with a token that Varia reads from this file each time it connects:</p>
      <p className="bq-source-path">{sourcePrompt.source}</p>
      <p>Use it only if you know what writes this file. Varia asks again if the configuration names another file.</p>
      {busyNotice && <p className="field-note" role="status">{busyNotice}</p>}
    </SubDialog>}
  </DialogWindow>
}
