import type { AdvancedConnectionOptions, ConnectionOptions, ProviderConnectionOptions } from '../../shared/contracts'
import type { ConnectionDetails, ConnectionTarget, ConnectionTargetOptions } from '../../shared/connection-targets'
import { showsIdentity } from '../../shared/auth'
import { advancedDefaults, type ConnectionProfile } from '../../shared/connections'
import { environmentTag } from '../../shared/environments'
import { connectionPresets } from '../../shared/theme/connection-colors'
import type { ProviderId } from '../../shared/providers'
import { bigQueryDefaults } from './bigquery-connect-form'
import type { PendingQuery } from './services/connection-opening'
import { optionsWith } from './services/connections'
import type { QueryDocument } from './documents'

/** Initial SQL and target database handed over by an SSIS Studio -> SQL Workbench bridge request. */
export interface PendingBridgeSql {
  readonly sql: string
  readonly database?: string
}

/**
 * A request sent to an already-open modeless Connect window (Reconnect, F5 on a query tab, Activity Monitor, or SSIS bridge).
 * App commits the request's pending state only when ConnectDialog accepts it via `onAcceptRequest`, so a busy connect
 * never runs another tab's query against the wrong server and unsaved edits are never dropped without asking.
 */
export interface ConnectIncomingRequest {
  readonly seq: number
  readonly kind: 'reconnect' | 'execute' | 'monitor' | 'bridge'
  readonly reconnecting?: string
  readonly targetId?: string
  readonly options?: ProviderConnectionOptions
  readonly autoReconnect?: ConnectionDetails['autoReconnect']
  readonly pendingExecute?: PendingQuery
  readonly pendingMonitor?: boolean
  readonly pendingBridgeSql?: PendingBridgeSql
  readonly keepFocus?: boolean
  readonly stayInDocument?: boolean
}
export interface ConnectRequestTrigger {
  readonly kind: 'open' | 'reconnect' | 'execute' | 'monitor' | 'bridge'
  readonly reconnecting?: string
  readonly targetId?: string
  readonly options?: ProviderConnectionOptions
  readonly autoReconnect?: ConnectionDetails['autoReconnect']
  readonly pendingExecute?: PendingQuery
  readonly pendingBridgeSql?: PendingBridgeSql
  /** Once connected, the active document takes the focus rather than Object Explorer. */
  readonly keepFocus?: boolean
  /** Once connected, stay on the current document instead of opening a new empty query tab. */
  readonly stayInDocument?: boolean
  /** The engine a request without server details is for (F5 on a query tab, Activity Monitor): a closed dialog opens a
   *  new connection of that type, not the type History used last. An open dialog keeps its form. */
  readonly engine?: ProviderId
}
/** F5 can offer an unbound query's destination in Connect. Never choose a target, account or saved profile from a hint. */
export function queryConnectHints(tab: QueryDocument | undefined, blank: ConnectionOptions): ProviderConnectionOptions | undefined {
  if (!tab?.lastServer || tab.kind || tab.multiMode || tab.connectionId || tab.targetId) return
  return tab.provider === 'bigquery'
    ? { ...bigQueryDefaults(), project: tab.lastServer, dataset: tab.database }
    : { ...blank, server: tab.lastServer, database: tab.database }
}
export type ConnectRequestPlan =
  | { readonly action: 'open'; readonly reconnecting?: string; readonly options: ProviderConnectionOptions; readonly engine?: ProviderId; readonly pendingExecute?: PendingQuery; readonly pendingMonitor: boolean; readonly pendingBridgeSql?: PendingBridgeSql; readonly keepFocus?: boolean; readonly stayInDocument?: boolean }
  | { readonly action: 'raise'; readonly ignoredKind?: ConnectIncomingRequest['kind'] }
  | { readonly action: 'incoming'; readonly request: ConnectIncomingRequest }

/**
 * The server a kept document's copy without a target was on, from what it calls it: that may be the name its connection was given, so
 * Connect fills in the one server the saved connections know by it, as its address or its name, and nothing when they know none or several.
 */
export function keptServerNamed(name: string, profiles: readonly Pick<ConnectionProfile, 'options'>[]): string | undefined {
  const wanted = name.trim().toLowerCase(), servers = new Map<string, string>()
  if (wanted) for (const { options } of profiles)
    if ([options.server, options.displayName].some(value => value?.trim().toLowerCase() === wanted)) servers.set(options.server.trim().toLowerCase(), options.server)
  return servers.size === 1 ? [...servers.values()][0] : undefined
}

/**
 * Connect, asked for from a kept Agent document or table design: with its target's settings, or for a copy without one with `server` if
 * known. A target in Object Explorer is connected again as itself. A hidden one is not: a new target takes the draft over
 * only once its account proved the same.
 */
export function planKeptConnect({ target, remembered, server, blank }: {
  readonly target?: Pick<ConnectionTarget, 'id' | 'details' | 'inExplorer'> & { readonly options: Exclude<ConnectionTargetOptions, { readonly provider: 'bigquery' }> }
  readonly remembered?: { readonly id: string; readonly options: ProviderConnectionOptions }
  readonly server?: string
  readonly blank: ConnectionOptions
}): ConnectRequestTrigger {
  const request = { kind: 'reconnect', engine: 'sqlserver', keepFocus: true, stayInDocument: true } as const
  if (!target) return server ? { ...request, options: { ...blank, server } } : request
  return {
    ...request,
    ...target.inExplorer ? { reconnecting: remembered?.id ?? target.id, targetId: target.id } : {},
    options: remembered?.options ?? optionsWith(target.options, target.details), autoReconnect: target.details.autoReconnect
  }
}

/** Status notice shown when an incoming request arrives while Connect is busy or awaiting confirmation. */
export function busyRequestNotice(kind: ConnectIncomingRequest['kind']): string {
  switch (kind) {
    case 'execute': return 'Connect is busy. Finish or stop the current action, then run the query again.'
    case 'monitor': return 'Connect is busy. Finish or stop the current action, then open Activity Monitor again.'
    case 'reconnect': return 'Connect is busy. Finish or stop the current action, then select Reconnect again.'
    case 'bridge': return 'Connect is busy. Finish or stop the current action, then open the connection in SQL Workbench again.'
  }
}

/**
 * Next reconnect target when an open Connect dialog accepts an incoming request: requests that carry no server details
 * (Activity Monitor, or F5 on an unconnected query tab) keep the current Reconnect target so the shown server still
 * reconnects its lost Object Explorer entry.
 */
export function nextConnectReconnecting(current: string | undefined, request: Pick<ConnectIncomingRequest, 'options' | 'reconnecting'>): string | undefined {
  return request.options ? request.reconnecting : current
}

/**
 * Decides how App handles a Connect / Reconnect / F5 / Activity Monitor trigger given whether Connect is already open
 * and whether a details-review dialog is active. Plain Connect on an already-open window only raises it so any active
 * reconnect target or pending execute stays intact; other triggers become incoming requests that ConnectDialog accepts
 * only when idle and after confirming unsaved edits (or raise with a busy notice during a details review). A dialog
 * opened without server details starts from `blank`, never the last connection's settings: History holds those.
 */
export function planConnectRequest(open: boolean, reviewOpen: boolean, seq: number, trigger: ConnectRequestTrigger, blank: ProviderConnectionOptions): ConnectRequestPlan {
  if (!open) {
    return {
      action: 'open',
      reconnecting: trigger.reconnecting,
      options: trigger.options ?? (trigger.engine === 'bigquery' ? bigQueryDefaults() : blank),
      ...!trigger.options && trigger.engine ? { engine: trigger.engine } : {},
      pendingExecute: trigger.pendingExecute,
      pendingMonitor: trigger.kind === 'monitor',
      ...(trigger.pendingBridgeSql ? { pendingBridgeSql: trigger.pendingBridgeSql } : {}),
      ...(trigger.keepFocus ? { keepFocus: true } : {}),
      ...(trigger.stayInDocument ? { stayInDocument: true } : {})
    }
  }
  if (trigger.kind === 'open') return { action: 'raise' }
  if (reviewOpen) return { action: 'raise', ignoredKind: trigger.kind }
  return {
    action: 'incoming',
    request: {
      seq,
      kind: trigger.kind,
      reconnecting: trigger.reconnecting,
      targetId: trigger.targetId,
      options: trigger.options,
      autoReconnect: trigger.autoReconnect,
      pendingExecute: trigger.pendingExecute,
      pendingMonitor: trigger.kind === 'monitor',
      ...(trigger.pendingBridgeSql ? { pendingBridgeSql: trigger.pendingBridgeSql } : {}),
      ...(trigger.keepFocus ? { keepFocus: true } : {}),
      ...(trigger.stayInDocument ? { stayInDocument: true } : {})
    }
  }
}

/**
 * What the workbench does once Connect has connected and nothing else waited for it (Execute, Activity Monitor). SQL handed over by
 * SSIS Studio always opens. A connection an object dialog waited for lets that dialog go on, so it takes no query and opens none; a
 * reused one only shows its root. An open object dialog, whichever server it is on, keeps the focus.
 */
export function planConnectFollowUp({ workspace, bridge, reused, stayInDocument = false, connection, dialog }: {
  readonly workspace: 'sql' | 'ssis'
  readonly bridge: boolean
  readonly reused: boolean
  readonly stayInDocument?: boolean
  readonly connection: { readonly id: string; readonly targetId?: string }
  readonly dialog?: { readonly connectionId: string; readonly targetId?: string }
}): { readonly focusExplorer: boolean; readonly document?: 'bridge' | 'query' } {
  // Connecting from SSIS Studio (Deploy, Import) keeps the focus there, and neither spawns a hidden query tab nor focuses the inert Object Explorer.
  if (workspace === 'ssis' && !bridge) return { focusExplorer: false }
  const resumed = !!dialog && (dialog.connectionId === connection.id || (dialog.targetId !== undefined && dialog.targetId === connection.targetId))
  return { focusExplorer: !dialog, ...bridge ? { document: 'bridge' } : reused || resumed || stayInDocument ? {} : { document: 'query' } }
}

/** Limits for Connect's resizable saved-connections rail; shared between CSS/layout and tests. */
export const connectRailLimits = { defaultWidth: 320, minWidth: 220, maxWidth: 480, minFormWidth: 420, stackBelow: 720 } as const

export interface SqlAdvancedNumericRule {
  readonly key: keyof AdvancedConnectionOptions
  readonly label: string
  readonly min: number
  readonly max: number
  readonly optional?: boolean
}
/** Validation rules for SQL Server Advanced numeric fields, matching `advancedConnectionSchema`. */
export const sqlAdvancedNumericRules: Readonly<Partial<Record<keyof AdvancedConnectionOptions, SqlAdvancedNumericRule>>> = {
  commandTimeout: { key: 'commandTimeout', label: 'Command Timeout (seconds)', min: 0, max: 86400, optional: true },
  connectTimeout: { key: 'connectTimeout', label: 'Connect Timeout (seconds)', min: 0, max: 3600 },
  packetSize: { key: 'packetSize', label: 'Packet Size', min: 512, max: 32767 },
  connectRetryCount: { key: 'connectRetryCount', label: 'Connect Retry Count', min: 0, max: 255 },
  connectRetryInterval: { key: 'connectRetryInterval', label: 'Connect Retry Interval (seconds)', min: 1, max: 60 }
}
/** Validates a raw numeric Advanced input before it can enter `options.advanced`. */
export function validateSqlAdvancedNumber(key: keyof AdvancedConnectionOptions, raw: string, badInput = false): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const rule = sqlAdvancedNumericRules[key]
  if (!rule) return { ok: true, value: undefined }
  if (badInput) return { ok: false, error: `${rule.label} must be a whole number between ${rule.min} and ${rule.max}.` }
  const text = raw.trim()
  if (!text) {
    if (rule.optional) return { ok: true, value: undefined }
    return { ok: false, error: `${rule.label} is required (${rule.min}–${rule.max}).` }
  }
  if (!/^-?\d+$/.test(text)) return { ok: false, error: `${rule.label} must be a whole number between ${rule.min} and ${rule.max}.` }
  const num = Number(text)
  if (!Number.isSafeInteger(num) || num < rule.min || num > rule.max) {
    return { ok: false, error: `${rule.label} must be between ${rule.min} and ${rule.max}.` }
  }
  return { ok: true, value: num }
}

/**
 * Clamps or safely restores the Connect rail width for a given dialog width so the form pane keeps at least
 * `minFormWidth`. Invalid values or restored widths that would squeeze a narrower window fall back to `defaultWidth`
 * (fitted to the safe maximum).
 */
export function clampConnectRailWidth(wanted: number | undefined, dialogWidth: number): number {
  const { defaultWidth, minWidth, maxWidth, minFormWidth } = connectRailLimits
  const safeMax = Math.max(minWidth, Math.min(maxWidth, Math.round(dialogWidth) - minFormWidth))
  const fallback = Math.max(minWidth, Math.min(defaultWidth, safeMax))
  if (typeof wanted !== 'number' || !Number.isFinite(wanted) || wanted <= 0 || wanted > dialogWidth - minFormWidth) return fallback
  return Math.max(minWidth, Math.min(Math.round(wanted), safeMax))
}

export interface ParsedConnectionString {
  readonly patch: Partial<ConnectionOptions>
  readonly advancedPatch: Partial<AdvancedConnectionOptions>
  readonly matchedCount: number
  readonly passwordOmitted: boolean
  /** Sanitized, bounded names of unknown keywords or recognized keywords whose value was unsupported/out of range (values are never included). */
  readonly ignoredKeys: readonly string[]
}

function splitPairs(raw: string): [string, string][] {
  const pairs: [string, string][] = []
  let current = '', quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote && raw[i + 1] === quote) { current += quote; i++ }
      else if (ch === quote) quote = null
      else current += ch
      continue
    }
    if ((ch === '"' || ch === "'") && current.includes('=')) { quote = ch; continue }
    if (ch === ';') {
      const eq = current.indexOf('=')
      if (eq > 0) pairs.push([current.slice(0, eq).trim(), current.slice(eq + 1).trim()])
      current = ''
      continue
    }
    current += ch
  }
  const eq = current.indexOf('=')
  if (eq > 0) pairs.push([current.slice(0, eq).trim(), current.slice(eq + 1).trim()])
  return pairs
}

const boolValue = (value: string): boolean | undefined => {
  const lower = value.toLowerCase()
  if (lower === 'true' || lower === 'yes' || lower === '1') return true
  if (lower === 'false' || lower === 'no' || lower === '0') return false
  return undefined
}
const intInRange = (value: string, min: number, max: number): number | undefined => {
  if (!/^-?\d+$/.test(value)) return undefined
  const num = Number(value)
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : undefined
}

const cleanValue = (value: string, max: number) => value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max)
const maxIgnoredKeys = 20
const maxDisplayedIgnoredKeys = 5

/**
 * Parses standard semicolon-delimited SqlClient / ADO.NET / Azure SQL connection strings into structured `ConnectionOptions`
 * and `AdvancedConnectionOptions` patches. Passwords (`Password` / `PWD`) are never imported into drafts for safety;
 * `passwordOmitted` reports when a password key was skipped so the UI can remind the user. Unrecognized keywords and
 * recognized keywords with unsupported or out-of-range values are recorded by sanitized key name only in `ignoredKeys`
 * (never their values). Control characters are stripped and string fields are bounded to the connection schemas' limits.
 */
export function parseConnectionString(raw: string): ParsedConnectionString {
  const patch: Partial<ConnectionOptions> = {}
  const advancedPatch: Partial<AdvancedConnectionOptions> = {}
  const ignoredKeys: string[] = []
  const seenIgnored = new Set<string>()
  const recordIgnored = (rawKey: string) => {
    const label = cleanValue(rawKey.trim(), 64)
    const normalized = label.toLowerCase().replace(/\s+/g, '')
    if (!label || seenIgnored.has(normalized) || ignoredKeys.length >= maxIgnoredKeys) return
    seenIgnored.add(normalized)
    ignoredKeys.push(label)
  }
  let matchedCount = 0, passwordOmitted = false
  for (const [rawKey, value] of splitPairs(raw)) {
    const key = rawKey.toLowerCase().replace(/\s+/g, '')
    if (!value) continue
    if (key === 'password' || key === 'pwd') { passwordOmitted = true; continue }
    let matched = false
    if (['server', 'datasource', 'addr', 'address'].includes(key)) { patch.server = cleanValue(value.replace(/^tcp:/i, ''), 256); matched = true }
    else if (['initialcatalog', 'database'].includes(key)) { patch.database = cleanValue(value, 128); matched = true }
    else if (['userid', 'uid', 'user'].includes(key)) { patch.username = cleanValue(value, 128); patch.authentication ??= 'sql'; matched = true }
    else if (key === 'integratedsecurity' || key === 'trusted_connection' || key === 'trustedconnection') {
      const parsed = boolValue(value)
      if (value.toLowerCase() === 'sspi' || parsed === true) { patch.authentication = 'windows'; matched = true }
      else if (parsed === false) { patch.authentication ??= 'sql'; matched = true }
    } else if (key === 'authentication') {
      const mode = value.toLowerCase().replace(/\s+/g, '')
      if (mode === 'activedirectoryinteractive' || mode === 'entramfa') { patch.authentication = 'entraMfa'; matched = true }
      else if (mode === 'activedirectoryintegrated') { patch.authentication = 'entraIntegrated'; matched = true }
      else if (mode === 'activedirectorypassword') { patch.authentication = 'entraPassword'; matched = true }
      else if (mode === 'activedirectoryserviceprincipal') { patch.authentication = 'entraServicePrincipal'; matched = true }
      else if (mode === 'activedirectorymanagedidentity' || mode === 'activedirectorymsi') { patch.authentication = 'entraManagedIdentity'; matched = true }
      else if (mode === 'activedirectorydefault') { patch.authentication = 'entraDefault'; matched = true }
      else if (mode === 'sqlpassword') { patch.authentication = 'sql'; matched = true }
    } else if (key === 'encrypt') {
      const lower = value.toLowerCase()
      if (lower === 'strict') { patch.encrypt = 'strict'; matched = true }
      else if (boolValue(lower) === false || lower === 'optional') { patch.encrypt = 'optional'; matched = true }
      else if (boolValue(lower) === true || lower === 'mandatory') { patch.encrypt = 'mandatory'; matched = true }
    } else if (key === 'trustservercertificate') {
      const parsed = boolValue(value)
      if (parsed !== undefined) { patch.trustServerCertificate = parsed; matched = true }
    } else if (key === 'hostnameincertificate') { patch.hostNameInCertificate = cleanValue(value, 256); matched = true }
    else if (key === 'commandtimeout') { const n = intInRange(value, 0, 86400); if (n !== undefined) { advancedPatch.commandTimeout = n; matched = true } }
    else if (key === 'connecttimeout' || key === 'connectiontimeout') { const n = intInRange(value, 0, 3600); if (n !== undefined) { advancedPatch.connectTimeout = n; matched = true } }
    else if (key === 'applicationname' || key === 'app') { advancedPatch.applicationName = cleanValue(value, 128); matched = true }
    else if (key === 'workstationid' || key === 'wsid') { advancedPatch.workstationId = cleanValue(value, 128); matched = true }
    else if (key === 'applicationintent') {
      if (value.toLowerCase() === 'readonly') { advancedPatch.applicationIntent = 'ReadOnly'; matched = true }
      else if (value.toLowerCase() === 'readwrite') { advancedPatch.applicationIntent = 'ReadWrite'; matched = true }
    } else if (key === 'multisubnetfailover') { const b = boolValue(value); if (b !== undefined) { advancedPatch.multiSubnetFailover = b; matched = true } }
    else if (key === 'multipleactiveresultsets') { const b = boolValue(value); if (b !== undefined) { advancedPatch.multipleActiveResultSets = b; matched = true } }
    else if (key === 'packetsize') { const n = intInRange(value, 512, 32767); if (n !== undefined) { advancedPatch.packetSize = n; matched = true } }
    else if (key === 'connectretrycount') { const n = intInRange(value, 0, 255); if (n !== undefined) { advancedPatch.connectRetryCount = n; matched = true } }
    else if (key === 'connectretryinterval') { const n = intInRange(value, 1, 60); if (n !== undefined) { advancedPatch.connectRetryInterval = n; matched = true } }
    else if (key === 'failoverpartner') { advancedPatch.failoverPartner = cleanValue(value, 256); matched = true }
    if (matched) matchedCount++
    else recordIgnored(rawKey)
  }
  if (patch.authentication && showsIdentity(patch.authentication)) delete patch.username
  return { patch, advancedPatch, matchedCount, passwordOmitted, ignoredKeys }
}

function formatIgnoredKeys(keys: readonly string[]): string {
  if (!keys.length) return ''
  const shown = keys.slice(0, maxDisplayedIgnoredKeys).join(', ')
  return keys.length > maxDisplayedIgnoredKeys ? ` Ignored: ${shown}, …` : ` Ignored: ${shown}.`
}

export interface AppliedConnectionString {
  readonly applied: boolean
  readonly server?: string
  readonly resetFull: boolean
  readonly patch: Partial<ConnectionOptions>
  readonly notice: string
}

/**
 * Computes the form patch and status notice for Paste Connection String. When the pasted string specifies a `Server` (a full
 * connection string), all SqlClient-governed fields are reset to `defaults` before applying the parsed settings so stale
 * security or login fields from a previously selected History row never leak onto the new target. When no `Server` is present,
 * only the matched fields are updated over the current form.
 */
export function applyParsedConnectionString(current: ConnectionOptions, parsed: ParsedConnectionString, defaults: ConnectionOptions): AppliedConnectionString {
  const passwordNote = parsed.passwordOmitted ? ' Password was omitted for security.' : ''
  const ignoredNote = formatIgnoredKeys(parsed.ignoredKeys)
  if (parsed.matchedCount === 0) {
    return { applied: false, resetFull: false, patch: {}, notice: `No recognized connection string settings were found.${passwordNote}${ignoredNote}` }
  }
  const { server, ...rest } = parsed.patch
  const hasAdvanced = Object.keys(parsed.advancedPatch).length > 0
  const resetFull = server !== undefined
  const patch: Partial<ConnectionOptions> = resetFull
    ? {
        database: defaults.database,
        authentication: defaults.authentication,
        username: defaults.username,
        encrypt: defaults.encrypt,
        trustServerCertificate: defaults.trustServerCertificate,
        hostNameInCertificate: defaults.hostNameInCertificate,
        advanced: hasAdvanced ? { ...parsed.advancedPatch } : undefined,
        ...rest,
        password: ''
      }
    : {
        ...rest,
        password: '',
        ...(hasAdvanced ? { advanced: { ...current.advanced, ...parsed.advancedPatch } } : {})
      }
  const countText = `Applied ${parsed.matchedCount} setting${parsed.matchedCount === 1 ? '' : 's'} from connection string${resetFull ? '' : ' (other form settings kept)'}.`
  return { applied: true, server, resetFull, patch, notice: `${countText}${passwordNote}${ignoredNote}` }
}

/**
 * How many Advanced Properties the connection sets: those that differ from their defaults, and a stored command timeout,
 * which overrides Tools › Options whatever its value. A value edited back to its default, or a profile from an earlier
 * version that stored every property, sets nothing more than the defaults do.
 */
export function advancedCount(advanced: Partial<AdvancedConnectionOptions> | undefined): number {
  return advanced ? Object.entries(advanced).filter(([key, value]) => value !== undefined && (key === 'commandTimeout' || value !== advancedDefaults[key as keyof AdvancedConnectionOptions])).length : 0
}
/** What the Advanced tab's accessible summary says: nothing, or how many properties are set. */
export function advancedSummary(advanced: Partial<AdvancedConnectionOptions> | undefined): string {
  const count = advancedCount(advanced)
  return count === 0 ? '' : count === 1 ? '1 property set' : `${count} properties set`
}

/** A stored connection colour by its preset's name, or Custom. */
export function colorName(stored: string | undefined): string | undefined {
  if (!stored) return undefined
  return connectionPresets.find(preset => preset.stored === stored.toLowerCase())?.label ?? 'Custom'
}
/**
 * The Labels & Custom Properties summary, so a name, colour or environment that is set stays in view: the parts for
 * the row, and one sentence for screen readers. A Custom environment still being typed ('') counts as unset.
 */
export function customSummary(options: Pick<ConnectionOptions, 'displayName' | 'color' | 'environment'>): { readonly name?: string; readonly color?: string; readonly environment?: string; readonly text: string } {
  const name = options.displayName?.trim() || undefined
  const color = colorName(options.color)
  const environment = environmentTag(options.environment) ? options.environment!.trim() : undefined
  const parts = [name && `Name ${name}`, color && `Color ${color}`, environment && `Environment ${environment}`].filter(Boolean)
  return { name, color, environment, text: parts.length ? parts.join(', ') : 'No name, color or environment' }
}

/**
 * Arrow keys in the saved and discovered server lists: the index to focus next among `count` rows, or undefined for a
 * key the lists leave alone. -1 is the filter box: Down enters the list from it, and Up from the first row goes back.
 * Home and End in the filter box stay the text's, as does any key with a modifier or during an IME composition (Shift+Down
 * selects, Ctrl+Down and Cmd+Down move the caret).
 */
export function listStep(current: number, count: number, key: string, modified = false): number | undefined {
  if (count === 0 || modified) return undefined
  if (key === 'ArrowDown') return Math.min(current + 1, count - 1)
  if (key === 'ArrowUp') return current < 0 ? undefined : current - 1
  if (current < 0) return undefined
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return undefined
}
/** A saved connection row's tooltip: its name first, which the narrow list often cuts short, then server and database. */
export function rowTitle(options: Pick<ConnectionOptions, 'displayName' | 'server' | 'database'>): string {
  return [options.displayName, [options.server, options.database].filter(Boolean).join(' · ')].filter(Boolean).join('\n')
}
