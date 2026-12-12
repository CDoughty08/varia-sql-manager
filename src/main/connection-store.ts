import { randomUUID } from 'node:crypto'
import { connectionAutoReconnectSchema, connectionEnvironmentInputSchema, connectionKey, connectionLibrarySchema, connectionProfileInputSchema, matchingAlias, savedConnection, type ConnectionEnvironmentInput, type ConnectionLibrary, type ConnectionProfile, type ConnectionProfileInput } from '../shared/connections'
import type { ConnectionOptions } from '../shared/contracts'
import { fileFingerprint, quarantine, readJsonFileWithFingerprint, sameFingerprint, writeJsonAtomicWithFingerprint, type FileFingerprint } from './json-file'

const limit = 2_000_000
export const connectionLibraryLimit = limit
/** History keeps the 30 most recent connections; an entry that is not a favorite, registered, saved or recent is dropped.
 *  Same-millisecond ties keep `touched` (if given), then entries later in `library.profiles`. */
function prune(library: ConnectionLibrary, touched?: ConnectionProfile) {
  const order = new Map(library.profiles.map((item, at) => [item, at]))
  const recent = library.profiles.filter(item => item.lastConnected).sort((a, b) =>
    b.lastConnected!.localeCompare(a.lastConnected!)
    || (b === touched ? 1 : a === touched ? -1 : 0)
    || order.get(b)! - order.get(a)!)
  for (const item of recent.slice(30)) delete item.lastConnected
  library.profiles = library.profiles.filter(item => item.favorite || item.registered || item.saved || item.lastConnected)
  if (library.profiles.length > 200) throw new Error('The connection library supports up to 200 saved servers.')
}
/** A recency timestamp strictly newer than existing same-millisecond entries without reordering `library.profiles`
 *  (which preserves Favorites order and duplicate-key lookup order). Bounded to 60 s ahead of `now()` so a far-future
 *  timestamp on disk cannot skew new writes. */
function recentTimestamp(profiles: readonly ConnectionProfile[], now: () => Date): string {
  const current = now().getTime(), cap = current + 60_000
  let latest = current
  for (const item of profiles) {
    if (!item.lastConnected) continue
    const ms = Date.parse(item.lastConnected)
    if (Number.isFinite(ms) && ms >= latest && ms <= cap) latest = Math.min(ms + 1, cap)
  }
  return new Date(latest).toISOString()
}
export class ConnectionStore {
  private writes: Promise<unknown> = Promise.resolve()
  /** The file was quarantined this run: the library read since is not the one the user had, so nothing keyed by its entry
   *  ids (remembered passwords) may be pruned against it until the next start, when the user may have restored the file. */
  private quarantined = false
  /** Stat-validated in-memory copy so unchanged reads avoid reopening, re-parsing, and re-validating disk JSON. */
  private cached: { fingerprint: FileFingerprint; library: ConnectionLibrary } | undefined
  constructor(private path: string, private now: () => Date = () => new Date()) {}
  private async read(): Promise<{ library: ConnectionLibrary; warning?: string; trusted: boolean }> {
    if (this.cached) {
      const current = await fileFingerprint(this.path)
      if (current && sameFingerprint(current, this.cached.fingerprint)) {
        return { library: structuredClone(this.cached.library), trusted: !this.quarantined }
      }
    }
    const read = await readJsonFileWithFingerprint(this.path, limit)
    if (read.kind === 'missing') {
      const library: ConnectionLibrary = { version: 1, profiles: [] }
      this.cached = { fingerprint: read.fingerprint, library: structuredClone(library) }
      return { library, trusted: !this.quarantined }
    }
    if (read.kind === 'ok') {
      const parsed = connectionLibrarySchema.safeParse(read.value)
      if (parsed.success) {
        this.cached = { fingerprint: read.fingerprint, library: structuredClone(parsed.data) }
        return { library: parsed.data, trusted: !this.quarantined }
      }
    }
    this.cached = undefined
    await quarantine(this.path)
    this.quarantined = true
    return { library: { version: 1, profiles: [] }, warning: 'The saved connection library was invalid. Its original file was preserved.', trusted: false }
  }
  load(): Promise<{ library: ConnectionLibrary; warning?: string; trusted: boolean }> {
    const next = this.writes.then(() => this.read())
    this.writes = next.catch(() => {})
    return next
  }
  private change<T = undefined>(update: (value: ConnectionLibrary) => T): Promise<{ library: ConnectionLibrary; value: T }> {
    const next = this.writes.then(async () => {
      const { library } = await this.read()
      const value = update(library)
      const valid = connectionLibrarySchema.parse(library)
      let fingerprint: FileFingerprint | undefined
      try {
        fingerprint = await writeJsonAtomicWithFingerprint(this.path, valid, limit, 'Too many saved connections.')
      } catch (error) {
        this.cached = undefined
        throw error
      }
      this.cached = fingerprint ? { fingerprint, library: structuredClone(valid) } : undefined
      return { library: valid, value }
    })
    this.writes = next.catch(() => {})
    return next
  }
  async save(value: ConnectionProfileInput, connected = false): Promise<ConnectionLibrary> { return (await this.upsert(value, connected)).library }
  /** save(), with the id of the entry it created or updated (Save remembers a checked password under it). */
  saveEntry(value: ConnectionProfileInput) { return this.upsert(value, false) }
  /**
   * Saves the profile and returns the id of the entry it created or updated, with the environment it now has. With
   * `keepEnvironment`, options without an environment keep the entry's label: a connect only clears it when the user
   * cleared the form's Environment, so typing a production server's name never drops its PROD tag.
   */
  private async upsert(value: ConnectionProfileInput, connected: boolean | 'reconnect', keepEnvironment = false, selectedProfileId?: string): Promise<{ library: ConnectionLibrary; id: string; environment?: string; readOnly?: boolean }> {
    const input = connectionProfileInputSchema.parse(value)
    const explicitReadOnly = input.options.readOnly
    const options = savedConnection(input.options)
    const changed = await this.change(library => {
      const key = connectionKey(options)
      const matches = library.profiles.filter(item => connectionKey(item.options) === key)
      const selected = connected === 'reconnect' ? matchingAlias(matches, options, selectedProfileId) : matches.find(item => item.id === selectedProfileId)
      let profile = input.id ? library.profiles.find(item => item.id === input.id) : selected ?? matches[0]
      if (input.id && !profile) throw new Error('This saved connection no longer exists.')
      if (!profile) { profile = { id: randomUUID(), options, favorite: false, registered: false, autoReconnect: input.autoReconnect ?? 'inherit' }; library.profiles.push(profile) }
      const kept = keepEnvironment && options.environment === undefined ? profile.options.environment : undefined
      const keptReadOnly = keepEnvironment && explicitReadOnly === undefined ? profile.options.readOnly : undefined
      if (connected !== 'reconnect') profile.options = { ...options, ...kept ? { environment: kept } : {}, ...keptReadOnly ? { readOnly: true } : {} }
      if (input.favorite !== undefined) profile.favorite = input.favorite
      if (input.registered !== undefined) profile.registered = input.registered
      // Restoring a removed recent entry keeps its original recency instead of turning it into a Saved-only entry.
      if (input.lastConnected !== undefined && !connected) { profile.lastConnected = input.lastConnected; delete profile.saved }
      // Saved marks only an entry that never connected; a connection makes it recent instead.
      if (input.saved && !profile.lastConnected) profile.saved = true
      if (connected !== 'reconnect' && input.autoReconnect !== undefined) profile.autoReconnect = input.autoReconnect
      if (connected) { profile.lastConnected = recentTimestamp(library.profiles, this.now); delete profile.saved }
      prune(library, profile)
      return { id: profile.id, environment: profile.options.environment, readOnly: profile.options.readOnly }
    })
    return { library: changed.library, ...changed.value }
  }
  /**
   * Set Connection Environment: changes only the label of the entry the connection's options name, so its name, colour,
   * favorite and recency stay as saved (a later edit is not reverted to the connect-time options). A connected server
   * whose entry was removed or fell out of history is saved again as a recent entry, since it is connected now; the
   * entry is always in the library written, or the call fails.
   */
  async setEnvironment(value: ConnectionEnvironmentInput): Promise<ConnectionLibrary> {
    const input = connectionEnvironmentInputSchema.parse(value)
    const options = savedConnection(input.options), key = connectionKey(options)
    return (await this.change(library => {
      let profile = library.profiles.find(item => connectionKey(item.options) === key)
      if (!profile) { profile = { id: randomUUID(), options, favorite: false, registered: false, autoReconnect: 'inherit', lastConnected: recentTimestamp(library.profiles, this.now) }; library.profiles.push(profile) }
      const next = { ...profile.options }
      if (input.environment) next.environment = input.environment
      else delete next.environment
      profile.options = next
      prune(library, profile)
      if (!library.profiles.includes(profile)) throw new Error('The connection could not be kept in the saved connections.')
    })).library
  }
  remember(options: ConnectionOptions) { return this.save({ options }, true) }
  async recordRecent(options: ConnectionOptions, selectedProfileId?: string, autoReconnect?: ConnectionProfile['autoReconnect']): Promise<void> {
    await this.upsert({ options, autoReconnect }, 'reconnect', false, selectedProfileId)
  }
  /** remember(), with the id of the history entry it touched (a remembered password is kept under that id) and the
   *  environment that entry now has. */
  rememberEntry(options: ConnectionOptions, keepEnvironment = false, autoReconnect?: ConnectionProfile['autoReconnect'], selectedProfileId?: string) { return this.upsert({ options, autoReconnect }, true, keepEnvironment, selectedProfileId) }
  /** A proven live reuse can save the caller's explicit profile policy without changing history, labels or credentials. */
  async setAutoReconnect(options: ConnectionOptions, value: NonNullable<ConnectionProfile['autoReconnect']>, selectedProfileId?: string): Promise<boolean> {
    const preference = connectionAutoReconnectSchema.parse(value), key = connectionKey(options)
    return (await this.change(library => {
      const selected = selectedProfileId ? library.profiles.find(profile => profile.id === selectedProfileId && connectionKey(profile.options) === key) : undefined
      const profile = selected ?? library.profiles.find(profile => connectionKey(profile.options) === key)
      if (!profile) return false
      profile.autoReconnect = preference
      return true
    })).value
  }
  async remove(id: string) { return (await this.change(library => { library.profiles = library.profiles.filter(item => item.id !== id) })).library }
}
