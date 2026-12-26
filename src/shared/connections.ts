import { z } from 'zod'
import type { AdvancedConnectionOptions, BigQueryConnectionOptions, ConnectionOptions, ProviderConnectionOptions } from './contracts'
import { authenticationModes, bigQueryAuthenticationModes, requiresUser, showsIdentity, usesKeyFile, usesPassword, type BigQueryAuthenticationMode } from './auth'
import { environmentSchema } from './environments'
import { normalizedProvider } from './providers'

export const advancedDefaults: AdvancedConnectionOptions = {
  commandTimeout: 0, connectTimeout: 15, columnEncryption: false, secureEnclaves: false,
  attestationProtocol: 'None', enclaveAttestationUrl: '', multipleActiveResultSets: false,
  networkProtocol: 'default', packetSize: 8000, transactionBinding: 'Implicit Unbind', typeSystemVersion: 'Latest',
  connectRetryCount: 1, connectRetryInterval: 10, applicationName: 'Varia SQL Manager', workstationId: '',
  applicationIntent: 'ReadWrite', currentLanguage: '', replication: false, ipAddressPreference: 'IPv4First',
  serverCertificate: '', attachDbFilename: '', failoverPartner: '', failoverPartnerSpn: '',
  multiSubnetFailover: false, serverSpn: '', userInstance: false
}
/**
 * What OK in Advanced Properties stores: only the fields that differ from their defaults or that the user edited, so
 * the defaults (and Tools › Options' Execution time-out, for a command timeout left empty) keep applying to the rest.
 * A command timeout the profile already had stays, even when it is the default.
 */
export function advancedToStore(draft: Readonly<Record<keyof AdvancedConnectionOptions, unknown>>, edited: ReadonlySet<string>, previous: Partial<AdvancedConnectionOptions> = {}): Partial<AdvancedConnectionOptions> {
  const stored: Record<string, unknown> = {}
  for (const key of Object.keys(advancedDefaults) as (keyof AdvancedConnectionOptions)[]) {
    const value = draft[key]
    if (value === '' && key === 'commandTimeout') continue
    if (edited.has(key) || value !== advancedDefaults[key] || (key === 'commandTimeout' && previous.commandTimeout !== undefined)) stored[key] = value
  }
  return stored as Partial<AdvancedConnectionOptions>
}
/** Windows authentication on Windows, as SSMS opens; elsewhere SQL Server authentication, since integrated authentication
 *  there needs a Kerberos ticket (kinit) that most Linux and macOS machines do not have. Saved profiles keep their own choice. */
export function defaultAuthentication(platform: string): ConnectionOptions['authentication'] { return platform === 'win32' ? 'windows' : 'sql' }
export function connectionDefaults(platform: string): ConnectionOptions {
  return { server: 'localhost', database: '', authentication: defaultAuthentication(platform), trustServerCertificate: false, encrypt: 'mandatory' }
}
const text = z.string().max(128)
const path = z.string().max(1024)
export const advancedConnectionSchema = z.object({
  commandTimeout: z.number().int().min(0).max(86400), connectTimeout: z.number().int().min(0).max(3600),
  columnEncryption: z.boolean(), secureEnclaves: z.boolean(), attestationProtocol: z.enum(['None', 'HGS', 'AAS']), enclaveAttestationUrl: z.string().max(2048),
  multipleActiveResultSets: z.boolean(), networkProtocol: z.enum(['default', 'tcp', 'np', 'lpc']), packetSize: z.number().int().min(512).max(32767),
  transactionBinding: z.enum(['Implicit Unbind', 'Explicit Unbind']), typeSystemVersion: z.enum(['Latest', 'SQL Server 2008', 'SQL Server 2005', 'SQL Server 2000']),
  connectRetryCount: z.number().int().min(0).max(255), connectRetryInterval: z.number().int().min(1).max(60),
  applicationName: text, workstationId: text, applicationIntent: z.enum(['ReadWrite', 'ReadOnly']), currentLanguage: text,
  replication: z.boolean(), ipAddressPreference: z.enum(['IPv4First', 'IPv6First', 'UsePlatformDefault']),
  serverCertificate: path, attachDbFilename: path, failoverPartner: z.string().max(256), failoverPartnerSpn: z.string().max(512),
  multiSubnetFailover: z.boolean(), serverSpn: z.string().max(512), userInstance: z.boolean()
}).partial().strict()
/** SQL Server's branch: today's strict fields, and a `provider` that is absent in every 0.9.0 file. */
export const connectionOptionsSchema = z.object({
  provider: z.literal('sqlserver').optional(),
  server: z.string().trim().min(1, 'Enter a server name.').max(256), database: z.string().trim().max(128), authentication: z.enum(authenticationModes),
  username: text.optional(), password: z.string().max(1024).optional(), trustServerCertificate: z.boolean(),
  encrypt: z.enum(['optional', 'mandatory', 'strict']).optional(), hostNameInCertificate: z.string().max(256).optional(),
  displayName: text.optional(), color: z.string().regex(/^#[\da-f]{6}$/i).optional(), environment: environmentSchema.optional(), readOnly: z.boolean().optional(), advanced: advancedConnectionSchema.optional()
}).strict().refine(value => !requiresUser(value.authentication) || !!value.username?.trim(), { error: issue => (issue.input as ConnectionOptions).authentication === 'sql' ? 'SQL authentication requires a username.' : 'This authentication requires a user name.' })

/** connections.changePassword: SQL Server Authentication only (error 18487 expired / 18488 must change at first login). */
export const changePasswordParamsSchema = z.object({
  options: connectionOptionsSchema.refine(value => value.authentication === 'sql', 'Password changes apply only to SQL Server authentication.'),
  newPassword: z.string().min(1, 'Enter a new password.').max(128, 'Password cannot exceed 128 characters.')
}).strict()

/**
 * BigQuery's names, checked per kind in zod and again in C# (BigQueryConnectOptions): Google's project id grammar
 * (domain-scoped `example.com:proj` included) up to 128 characters, datasets of letters, digits and underscores up to 1,024.
 * SQL Server's 128-character names stay on its own branch.
 */
export const bigQueryLimits = { project: 128, dataset: 1024, location: 64, starredProjects: 200, serviceAccount: 254, costThresholdGiB: 1_048_576 } as const
export const bigQueryProjectSchema = z.string().max(bigQueryLimits.project).regex(/^(?:[a-z\d][a-z\d.-]{0,61}[a-z\d]:)?[a-z][a-z\d-]{4,28}[a-z\d]$/, 'Enter a Google Cloud project id.')
export const bigQueryDatasetSchema = z.string().min(1).max(bigQueryLimits.dataset).regex(/^\w+$/, 'A dataset name has only letters, numbers and underscores.')
export const bigQueryConnectionOptionsSchema = z.object({
  provider: z.literal('bigquery'), project: bigQueryProjectSchema,
  location: z.string().min(1).max(bigQueryLimits.location).regex(/^[A-Za-z\d-]+$/).optional(), dataset: bigQueryDatasetSchema.optional(),
  authentication: z.enum(bigQueryAuthenticationModes),
  // An opaque reference (the token main's picker returned, which a saved entry keeps), never a path: only main knows where the file is.
  keyFile: z.uuid().optional(),
  impersonateServiceAccount: z.email().max(bigQueryLimits.serviceAccount).optional(),
  maximumBytesBilled: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  // false: Execute does not ask above the cost threshold on this connection ("Don't ask again"); a preference, not part of
  // which entry the connection is (connectionKey) or of its target.
  costPrompt: z.boolean().optional(),
  // The connection's own cost-prompt threshold in whole GiB, overriding Options' (docs/bigquery.md, Cost); a preference like
  // costPrompt. 0 is only ever sent, never kept: "use the Options default", which clears a saved threshold.
  costThreshold: z.number().int().min(0).max(bigQueryLimits.costThresholdGiB).optional(),
  displayName: text.optional(), color: z.string().regex(/^#[\da-f]{6}$/i).optional(), environment: environmentSchema.optional(), readOnly: z.boolean().optional()
}).strict().refine(value => usesKeyFile(value.authentication) === (value.keyFile !== undefined), { error: issue => usesKeyFile((issue.input as BigQueryConnectionOptions).authentication) ? 'This authentication needs a key file.' : 'gcloud credentials take no key file.' })
const keyFileRule = { error: (issue: { input: unknown }) => usesKeyFile((issue.input as { authentication: BigQueryAuthenticationMode }).authentication) ? 'This authentication needs a key file.' : 'gcloud credentials take no key file.' }
/** bigquery.account's parameters (and bigquery.projects' with a page token): the mode and, for a key or configuration file,
 *  its reference. Main adds the credential material; the renderer never sends it. */
const bigQueryCredentialShape = {
  authentication: z.enum(bigQueryAuthenticationModes), keyFile: z.uuid().optional(), impersonateServiceAccount: z.email().max(bigQueryLimits.serviceAccount).optional()
}
// A projects.list page token, as BigQueryLimits.CheckPageToken bounds it.
const bigQueryPageToken = z.string().min(1).max(1024).regex(/^[^\p{Cc}]+$/u)
export const bigQueryCredentialParamsSchema = z.object(bigQueryCredentialShape).strict()
  .refine(value => usesKeyFile(value.authentication) === (value.keyFile !== undefined), keyFileRule)
export const bigQueryProjectsParamsSchema = z.object({ ...bigQueryCredentialShape, pageToken: bigQueryPageToken.optional() }).strict()
  .refine(value => usesKeyFile(value.authentication) === (value.keyFile !== undefined), keyFileRule)
/** bigquery.connectionProjects: lists one page of projects accessible on a live BigQuery handle (for Star a Project…). */
export const bigQueryConnectionProjectsParamsSchema = z.object({ connectionId: z.uuid(), pageToken: bigQueryPageToken.optional() }).strict()
// One visible line, as BigQueryIdentity.Account writes it.
const bigQueryLine = (max: number) => z.string().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
/** The pre-connect answers, checked in main before the renderer sees them (BigQueryContracts.cs bounds them the same). */
export const bigQueryAccountSchema = z.object({
  kind: z.enum(['serviceAccount', 'user', 'computeEngine', 'external', 'aws', 'externalUser', 'impersonated', 'emulator']), account: bigQueryLine(256),
  impersonated: z.email().max(bigQueryLimits.serviceAccount).optional()
}).strict()
export const bigQueryProjectListSchema = z.object({
  projects: z.array(z.object({ id: bigQueryProjectSchema, friendlyName: bigQueryLine(256).optional() }).strict()).max(1000),
  nextPageToken: bigQueryPageToken.optional()
}).strict()
/** Connection options of any provider; a missing `provider` is SQL Server. */
export const providerConnectionOptionsSchema = z.union([connectionOptionsSchema, bigQueryConnectionOptionsSchema])
export const isBigQueryOptions = (options: { readonly provider?: string }): options is BigQueryConnectionOptions => options.provider === 'bigquery'

// Persistence is built from a whitelist; neither passwords nor raw connection strings enter the file.
export function savedConnection(options: ConnectionOptions): Omit<ConnectionOptions, 'password'> {
  const { password: _password, ...parsed } = connectionOptionsSchema.parse(options)
  // Windows Authentication and Entra Integrated show the signed-in identity, which is not the profile's to keep.
  if (showsIdentity(parsed.authentication)) delete parsed.username
  if (parsed.readOnly === false) delete parsed.readOnly
  return parsed
}
export const connectionAutoReconnectSchema = z.enum(['inherit', 'on', 'off'])
/** `saved`: the user saved the entry with Save before it ever connected, so History keeps it (in its Saved group) though
 *  it is not recent, a favorite or registered. Connecting clears it: the entry is then a recent one. */
export interface ConnectionProfile { id: string; options: Omit<ConnectionOptions, 'password'>; favorite: boolean; registered: boolean; saved?: boolean; lastConnected?: string; autoReconnect?: 'inherit' | 'on' | 'off' }
export interface ConnectionLibrary { version: 1; profiles: ConnectionProfile[] }
/** `saved`: Save keeps an entry that has not connected yet (History's Saved group). `rememberPassword`: Save remembers the
 *  options' typed password under the entry, which main does only for a password Save's check just signed in with
 *  (connections.databases with `remember`). `forgetPassword`: Save forgets the passwords remembered for the entry and its
 *  credentials, as Connect with Remember password unchecked does. */
export interface ConnectionProfileInput { id?: string; options: ConnectionOptions; favorite?: boolean; registered?: boolean; saved?: boolean; lastConnected?: string; rememberPassword?: boolean; forgetPassword?: boolean; autoReconnect?: 'inherit' | 'on' | 'off' }
export const connectionProfileInputSchema = z.object({ id: z.uuid().optional(), options: connectionOptionsSchema, favorite: z.boolean().optional(), registered: z.boolean().optional(), saved: z.boolean().optional(), lastConnected: z.iso.datetime().optional(), rememberPassword: z.boolean().optional(), forgetPassword: z.boolean().optional(), autoReconnect: connectionAutoReconnectSchema.optional() }).strict()
  .refine(value => !(value.rememberPassword && value.forgetPassword), 'Save cannot remember and forget a password at once.')
/** Set Connection Environment: the live connection's options name its entry (by connectionKey), and only the entry's label
 *  changes; `environment` absent is None. */
export interface ConnectionEnvironmentInput { options: ConnectionOptions; environment?: string }
export const connectionEnvironmentInputSchema = z.object({ options: connectionOptionsSchema, environment: environmentSchema.optional() }).strict()
const savedOptionsSchema = connectionOptionsSchema.refine(value => value.password === undefined, 'Saved connections cannot contain passwords.')
export const connectionLibrarySchema = z.object({
  version: z.literal(1), profiles: z.array(z.object({ id: z.uuid(), options: savedOptionsSchema, favorite: z.boolean(), registered: z.boolean(), saved: z.boolean().optional(), lastConnected: z.iso.datetime().optional(), autoReconnect: connectionAutoReconnectSchema.optional() }).strict()).max(200)
}).strict().refine(value => new Set(value.profiles.map(profile => profile.id)).size === value.profiles.length, 'Duplicate connection IDs.')
/** Which saved entry a connection is: SQL Server's key is unchanged from 0.9.0 (it never names the provider); BigQuery's
 *  names the provider, project, default dataset, authentication, key file reference and impersonated account. */
export function connectionKey(options: ProviderConnectionOptions): string {
  if (isBigQueryOptions(options)) {
    const clean = bigQueryConnectionOptionsSchema.parse(options)
    return JSON.stringify(['bigquery', clean.project, clean.dataset ?? '', clean.authentication, clean.keyFile ?? '', clean.impersonateServiceAccount?.toLowerCase() ?? ''])
  }
  const clean = savedConnection(options)
  const { commandTimeout: _defaultTimeout, ...otherDefaults } = advancedDefaults
  const timeout = clean.advanced?.commandTimeout === undefined ? ['inherit'] : ['explicit', clean.advanced.commandTimeout]
  return JSON.stringify([clean.server.toLowerCase(), clean.database, clean.authentication, clean.username ?? '',
    clean.encrypt ?? 'mandatory', clean.trustServerCertificate, clean.hostNameInCertificate ?? '', { ...otherDefaults, ...clean.advanced }, timeout])
}

/** The settings without the labels, which no key includes: one the schema refuses (a Custom environment still blank) must not
 *  hide which connection they name. */
export const unlabelled = <T extends ProviderConnectionOptions>(options: T): T => ({ ...options, displayName: undefined, color: undefined, environment: undefined, readOnly: undefined })

/** Among profiles with matching connection settings, a selected alias owns its metadata. Otherwise use the sole
 *  matching entry or the one uniquely identified by the connection's current labels. */
export function matchingAlias<T extends { id: string; options: ProviderConnectionOptions }>(matches: readonly T[], options: ProviderConnectionOptions, selectedId?: string): T | undefined {
  const selected = matches.find(profile => profile.id === selectedId)
  if (selected) return selected
  if (matches.length <= 1) return matches[0]
  const presentation = matches.filter(profile => (['displayName', 'color', 'environment'] as const).every(field => (profile.options[field] ?? '') === (options[field] ?? '')))
  return presentation.length === 1 ? presentation[0] : undefined
}

/** Where the operating system can protect a remembered password; `reason` says why it cannot. */
export interface SecretStorageState { available: boolean; reason?: 'no-keyring' | 'unknown-backend' | 'unavailable' }
/** The authentication types whose password the Connect dialog can remember: those with an editable Password box, as SSMS
 *  (SQL Server Authentication, Microsoft Entra Password, and Service Principal's client secret). */
export function canRememberPassword(authentication: ConnectionOptions['authentication']): boolean { return usesPassword(authentication) }
/**
 * Everything that decides where a password goes and how the server is verified. A remembered password is sent only to
 * a request with the same binding, so changing the database, name, color or environment keeps it, and anything else needs it typed.
 */
export function credentialBinding(options: Omit<ConnectionOptions, 'password'> | Pick<BigQueryConnectionOptions, 'provider' | 'project' | 'authentication' | 'impersonateServiceAccount'>, resolved: { readonly keyPath?: string; readonly principal?: string } = {}): string {
  // A BigQuery binding names the provider, so it can never equal a SQL Server one; main supplies the key file's path
  // (the options carry only a reference) and the principal it pinned.
  if (options.provider === 'bigquery') return JSON.stringify(['bigquery', options.project, options.authentication, resolved.keyPath ?? '', options.impersonateServiceAccount?.toLowerCase() ?? '', resolved.principal ?? ''])
  return JSON.stringify([options.server.trim().toLowerCase(), options.authentication, options.username ?? '', options.encrypt ?? 'mandatory',
    options.encrypt !== 'strict' && options.trustServerCertificate, options.hostNameInCertificate ?? '', options.advanced?.serverCertificate ?? '',
    options.advanced?.failoverPartner ?? '', options.advanced?.networkProtocol ?? 'default'])
}
const recency = (profile: ConnectionProfile) => [profile.lastConnected ? 0 : profile.favorite ? 1 : 2, profile.lastConnected ?? ''] as const
/**
 * The saved entry whose remembered password the form would use: the selected entry when it has one for the same
 * credentials, otherwise the most recently connected such entry, then a favorite, then a registered one.
 */
export function rememberedProfile(profiles: readonly ConnectionProfile[], savedIds: ReadonlySet<string>, options: ConnectionOptions, selectedId?: string): ConnectionProfile | undefined {
  if (!canRememberPassword(options.authentication)) return undefined
  const binding = credentialBinding(options)
  const candidates = profiles.filter(profile => savedIds.has(profile.id) && credentialBinding(profile.options) === binding)
  const selected = candidates.find(profile => profile.id === selectedId)
  if (selected) return selected
  return candidates.sort((a, b) => { const [ra, la] = recency(a), [rb, lb] = recency(b); return ra - rb || lb.localeCompare(la) })[0]
}
/** The fourth argument of `varia:request`, for `connections.connect` and `.databases` only. `requestId` is what the
 *  dialog's Stop cancels the request by (varia:connections-cancel). `setsEnvironment` says the user set the form's
 *  Environment (or cleared it); without it a connect that carries no label keeps the one its entry has. */
// These inline shapes avoid a runtime cycle: connection-targets itself builds its allowlist from this module.
const contextCredential = z.object({ profileId: z.uuid(), revision: z.uuid() }).strict()
const visibleLine = (value: string) => !!value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
const principalText = z.string().min(1).max(256).refine(visibleLine, 'An account identifier must be a visible single line.')
/**
 * A verified account, tagged by provider: SQL Server's authentication mode and principal id, or BigQuery's billing project
 * and pinned identity. The 0.9.0 spelling `sqlServer` reads as `sqlserver`. connection-targets.ts re-exports it as the
 * target's expected principal; it lives here so this module needs nothing from that one.
 */
export const connectionPrincipalSchema = z.preprocess(value => value !== null && typeof value === 'object' && 'provider' in value ? { ...value, provider: normalizedProvider(value.provider) } : value, z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('sqlserver'), authentication: z.enum(authenticationModes), id: principalText }).strict(),
  z.object({ provider: z.literal('bigquery'), project: bigQueryProjectSchema, principal: principalText }).strict()
]))
const contextPrincipal = connectionPrincipalSchema
export const connectContextSchema = z.object({
  profileId: z.uuid().optional(), selectedProfileId: z.uuid().optional(), remember: z.boolean().optional(), requestId: z.uuid().optional(), setsEnvironment: z.boolean().optional(),
  autoReconnect: connectionAutoReconnectSchema.optional(), recordRecent: z.literal(true).optional(),
  targetId: z.uuid().optional(),
  mode: z.enum(['interactive', 'background']).optional(), credentialPolicy: z.enum(['preserve', 'remember', 'forget']).optional(),
  credential: contextCredential.optional(), expectedPrincipal: contextPrincipal.optional(), credentialIntent: z.enum(['preserve', 'update-credentials']).optional()
}).strict().refine(value => value.mode !== 'background' || ((!value.credentialPolicy || value.credentialPolicy === 'preserve') && value.remember === undefined && value.credentialIntent !== 'update-credentials'), 'Background connections preserve credentials.')
export type ConnectContext = z.infer<typeof connectContextSchema>
/** The library with the ids of the entries that have a remembered password (and any whose saved revision was rejected); never the password or its ciphertext. */
export interface ConnectionLibraryView { library: ConnectionLibrary; savedPasswords: string[]; rejectedPasswords?: string[] }
/** Save's answer: whether the password it was asked to remember was remembered (and replaced a different one), or to
 *  forget was forgotten (absent when neither was asked). */
export interface ConnectionSaveView extends ConnectionLibraryView { passwordSaved?: boolean; passwordReplaced?: boolean; passwordForgotten?: boolean }
