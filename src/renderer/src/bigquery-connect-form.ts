import type { BigQueryConnectionOptions, BigQueryProject, ProviderConnectionOptions } from '../../shared/contracts'
import { bigQueryConnectionOptionsSchema, bigQueryLimits, bigQueryProjectSchema, connectionKey, unlabelled } from '../../shared/connections'
import { usesKeyFile, type BigQueryAuthenticationMode } from '../../shared/auth'
import type { ProviderId } from '../../shared/providers'
import { bigQueryAuthenticationLabels, type BigQueryConnectionProfile } from '../../shared/bigquery-connections'
import { environmentTag } from '../../shared/environments'

/**
 * The Connect dialog's Server type (docs/bigquery.md, Connect dialog). Switching keeps each type's fields, so switching
 * back restores them; `previous` is what Undo goes back to, and it lasts until Undo or the next switch.
 */
export interface ServerTypeState { readonly type: ProviderId; readonly previous?: ProviderId }
export function switchServerType(state: ServerTypeState, next: ProviderId): ServerTypeState {
  return next === state.type ? state : { type: next, previous: state.type }
}
export function undoServerType(state: ServerTypeState): ServerTypeState {
  return state.previous ? { type: state.previous } : state
}
export const serverTypeLabels: Readonly<Record<ProviderId, string>> = { sqlserver: 'SQL Server', bigquery: 'BigQuery' }

/** The type a fresh dialog opens with: the type of the connection used last (the latest History entry of either engine),
 *  so SQL Server users see no difference. */
export function lastServerType(sqlServer: readonly { readonly lastConnected?: string }[], bigQuery: readonly { readonly lastConnected?: string }[]): ProviderId {
  const latest = (profiles: readonly { readonly lastConnected?: string }[]) => profiles.reduce((max, profile) => profile.lastConnected && profile.lastConnected > max ? profile.lastConnected : max, '')
  const big = latest(bigQuery)
  return big && big > latest(sqlServer) ? 'bigquery' : 'sqlserver'
}

/** A new BigQuery form: gcloud credentials, the default sign-in, and no project yet. */
export function bigQueryDefaults(): BigQueryConnectionOptions { return { provider: 'bigquery', project: '', authentication: 'gcloud' } }

/** Changing the authentication forgets the key file: another mode's file is not this one's. */
export function withAuthentication(options: BigQueryConnectionOptions, authentication: BigQueryAuthenticationMode): BigQueryConnectionOptions {
  if (authentication === options.authentication) return options
  const { keyFile: _keyFile, ...rest } = options
  return { ...rest, authentication }
}

/** Whether the options can sign in: the mode's key file is chosen. */
export function bigQueryCredentialReady(options: BigQueryConnectionOptions): boolean { return !usesKeyFile(options.authentication) || !!options.keyFile }

export const projectProblems = {
  length: 'Enter a Google Cloud project ID like my-project-123 (6 to 30 characters).',
  characters: 'Use only lowercase letters, digits and hyphens in the project ID.',
  ends: 'Start the project ID with a letter and end with a letter or digit.',
  domain: 'Enter a domain-scoped project ID like example.com:my-project-123.'
}

/** The project field's problem, or undefined when it holds a valid project id. */
export function projectError(project: string): string | undefined {
  const value = project.trim()
  if (!value) return 'Enter a Google Cloud project ID to connect.'
  if (bigQueryProjectSchema.safeParse(value).success) return undefined
  if (value.includes(':')) return projectProblems.domain
  if (value.length < 6 || value.length > 30) return projectProblems.length
  return /[^a-z0-9-]/.test(value) ? projectProblems.characters : projectProblems.ends
}

/** The first field that blocks Connect, Test Connection and Save. */
export function bigQueryConnectProblem(options: BigQueryConnectionOptions): string | undefined {
  return projectError(options.project) ?? (bigQueryCredentialReady(options) ? undefined : 'Choose a BigQuery credential to connect.')
}

export function bigQueryReady(options: BigQueryConnectionOptions): boolean { return !bigQueryConnectProblem(options) }

/**
 * The form's options as main takes them: trimmed, and with empty optional fields left out (a cleared Location is
 * Automatic, a cleared dataset is none). Throws with the schema's message when a field is still invalid.
 */
export function bigQueryFormOptions(form: BigQueryConnectionOptions): BigQueryConnectionOptions {
  const location = form.location?.trim(), dataset = form.dataset?.trim(), impersonate = form.impersonateServiceAccount?.trim()
  const value: BigQueryConnectionOptions = {
    provider: 'bigquery', project: form.project.trim(), authentication: form.authentication,
    ...location ? { location } : {}, ...dataset ? { dataset } : {},
    ...usesKeyFile(form.authentication) && form.keyFile ? { keyFile: form.keyFile } : {},
    ...impersonate ? { impersonateServiceAccount: impersonate } : {}, ...form.maximumBytesBilled ? { maximumBytesBilled: form.maximumBytesBilled } : {},
    ...form.costPrompt !== undefined ? { costPrompt: form.costPrompt } : {}, ...form.costThreshold !== undefined ? { costThreshold: form.costThreshold } : {},
    ...form.displayName?.trim() ? { displayName: form.displayName } : {}, ...form.color ? { color: form.color } : {}, ...form.environment ? { environment: form.environment } : {},
    ...form.readOnly !== undefined ? { readOnly: form.readOnly } : {}
  }
  const parsed = bigQueryConnectionOptionsSchema.safeParse(value)
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Check the connection settings.')
  return value
}

/**
 * The cost-prompt choice and the connection's own threshold (docs/bigquery.md, Cost) belong to the saved entry: the form
 * starts without them, shows the saved entry's, and names one only when Advanced Properties changes it, so a remembered or
 * stale value never overwrites "Don't ask again" made since, and a live connection's settings (which never carry them)
 * never clear a saved threshold.
 */
export function withoutCostPreferences(options: BigQueryConnectionOptions): BigQueryConnectionOptions {
  const { costPrompt: _costPrompt, costThreshold: _costThreshold, ...rest } = options
  return { ...rest }
}
/** The entries with the form's settings, as Connect would send them (a field typed into and cleared again is no field). */
function sameSettings<T extends { readonly options: BigQueryConnectionOptions }>(profiles: readonly T[], options: BigQueryConnectionOptions): T[] {
  let key: string
  try { key = connectionKey(bigQueryFormOptions(unlabelled(options))) } catch { return [] }
  return profiles.filter(profile => { try { return connectionKey(profile.options) === key } catch { return false } })
}
/** The saved choice for these settings: false when an entry with them chose "Don't ask again". */
export function savedCostPrompt(profiles: readonly { readonly options: BigQueryConnectionOptions }[], options: BigQueryConnectionOptions): false | undefined {
  return sameSettings(profiles, options).some(profile => profile.options.costPrompt === false) ? false : undefined
}
/** The saved threshold (GiB) for these settings, which entries with them share; undefined follows Options'. */
export function savedCostThreshold(profiles: readonly { readonly options: BigQueryConnectionOptions }[], options: BigQueryConnectionOptions): number | undefined {
  return sameSettings(profiles, options).find(profile => profile.options.costThreshold)?.options.costThreshold
}
/** The threshold Advanced Properties shows: the form's when it names one (0: Options', shown empty), else the saved one. */
export function shownCostThreshold(options: BigQueryConnectionOptions, saved: number | undefined): number | undefined {
  return options.costThreshold === undefined ? saved : options.costThreshold || undefined
}
/** What the form names for a threshold typed in Advanced Properties (undefined: empty, Options'): the value, or 0. Once
 *  edited the field always names what it shows, so changing the settings afterwards (another entry, another saved
 *  threshold) never leaves it showing one value while Connect keeps another; the "changed?" checks compare it as it shows. */
export function advancedCostThreshold(value: number | undefined): number {
  return value ?? 0
}
/** "Prompt Above" as typed: whole GiB from 1 to the limit, undefined for an empty field, or an error. */
export function parseCostThreshold(text: string): { ok: true; value?: number } | { ok: false; error: string } {
  // Digit grouping as the limit is written ("1,048,576") is fine.
  const value = text.trim().replace(/[,_\s]/g, '')
  if (!value) return { ok: true }
  const number = /^\d{1,7}$/.test(value) ? Number(value) : NaN
  if (!(number >= 1 && number <= bigQueryLimits.costThresholdGiB)) return { ok: false, error: `Enter Prompt Above as a whole number of GiB from 1 to ${bigQueryLimits.costThresholdGiB.toLocaleString('en-US')}, or leave it empty to use the Options threshold.` }
  return { ok: true, value: number }
}
/** What Advanced Properties' OK names: the form's choice when the box is as it was, else the box (true clears a saved
 *  "Don't ask again", false sets it). */
export function advancedCostPrompt(options: BigQueryConnectionOptions, saved: false | undefined, checked: boolean): boolean | undefined {
  return checked === ((options.costPrompt ?? saved) !== false) ? options.costPrompt : checked
}

/** The form's settings for "changed?" checks: key order does not count, and the cost-prompt choice and threshold count as
 *  they show (`costPrompt`, `costThreshold`: the form's, else the saved entry's), so a box ticked and unticked again, or a
 *  threshold typed and put back, is no change. */
export function bigQueryFormShape(from: BigQueryConnectionOptions, autoReconnect: string | undefined, costPrompt = from.costPrompt, costThreshold = from.costThreshold): string {
  const { costPrompt: _costPrompt, costThreshold: _costThreshold, ...rest } = from
  // A field typed into and cleared again holds '' where the saved entry has none: both are empty; false readOnly matches omitted.
  return JSON.stringify([Object.entries(rest).map(([key, value]) => [key, key === 'readOnly' ? (value ? true : undefined) : typeof value === 'string' ? value.trim() : value] as const).filter(([, value]) => value !== undefined && value !== '').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), autoReconnect, costPrompt !== false, costThreshold || null])
}

/** How many projects Load projects keeps across its pages. */
export const maxListedProjects = 10_000
/** Adds a projects.list page to what is listed: each project once (the first spelling wins), sorted by id, at most
 *  `maxListedProjects`. */
export function mergeProjects(current: readonly BigQueryProject[], page: readonly BigQueryProject[]): BigQueryProject[] {
  const byId = new Map(current.map(project => [project.id, project]))
  for (const project of page) if (!byId.has(project.id)) byId.set(project.id, project)
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(0, maxListedProjects)
}

/** Maximum bytes billed's units: binary, as BigQuery bills (a TiB). */
export const byteUnits = [['MiB', 2 ** 20], ['GiB', 2 ** 30], ['TiB', 2 ** 40]] as const
export type ByteUnit = typeof byteUnits[number][0]
/** The largest whole binary unit, falling back to exact fractional MiB. */
export function splitBytes(bytes: number | undefined): { amount: string; unit: ByteUnit } {
  if (!bytes) return { amount: '', unit: 'GiB' }
  for (const [unit, size] of [...byteUnits].reverse()) if (bytes % size === 0) return { amount: String(bytes / size), unit }
  // One byte is 2^-20 MiB. Twenty decimal places are exact and avoid exponent notation for a single byte.
  return { amount: (bytes / 2 ** 20).toFixed(20).replace(/0+$/, ''), unit: 'MiB' }
}
/** The amount typed in a unit as bytes, undefined for an empty field, or an error for anything else. */
export function joinBytes(amount: string, unit: ByteUnit): { ok: true; bytes?: number } | { ok: false; error: string } {
  const text = amount.trim()
  if (!text) return { ok: true }
  if (!/^\d+(?:\.\d+)?$/.test(text)) return { ok: false, error: 'Enter Maximum Bytes Billed as a number, or leave it empty for no limit.' }
  const bytes = Math.round(Number(text) * byteUnits.find(([name]) => name === unit)![1])
  if (bytes < 1 || !Number.isSafeInteger(bytes)) return { ok: false, error: 'Maximum Bytes Billed is out of range.' }
  return { ok: true, bytes }
}

/** A History row's second line: the engine, default dataset and sign-in. */
export function bigQueryRowDetail(profile: Pick<BigQueryConnectionProfile, 'options' | 'keyFileName'>): string {
  const { options } = profile
  return ['BigQuery', options.dataset || '<no default dataset>', bigQueryAuthenticationLabels[options.authentication] + (profile.keyFileName ? ` (${profile.keyFileName})` : '')].join(' · ')
}

/** What a history filter matches for a BigQuery entry. */
export function bigQueryRowText(profile: Pick<BigQueryConnectionProfile, 'options' | 'keyFileName'>): string {
  return [profile.options.displayName, profile.options.project, profile.options.dataset, profile.options.environment, environmentTag(profile.options.environment)?.text, 'BigQuery', profile.keyFileName].filter(Boolean).join(' ')
}

/** The project or server the options name, for captions and prompts. */
export function serverOf(options: ProviderConnectionOptions): string { return options.provider === 'bigquery' ? options.project : options.server }
