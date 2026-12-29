import { lstat } from 'node:fs/promises'
import {
  allProfilesWithBuiltIns,
  BUILT_IN_FORMAT_PROFILES,
  defaultScopedDefaults,
  deleteProfileRequestSchema,
  formatProfileLimits,
  isBuiltInProfileId,
  isSafeRecordKey,
  setScopedDefaultRequestSchema,
  sqlFormatProfileSchema,
  sqlFormatProfileStoreFileSchema,
  validateProfileInheritance,
  VARIA_FORMAT_CONFIG_MAX_BYTES,
  VARIA_FORMAT_CONFIG_MAX_JSON_DEPTH,
  VARIA_FORMAT_PROFILE_MAX_JSON_KEYS,
  type SqlFormatProfile,
  type SqlFormatProfileStoreFile,
  type SqlFormatProfilesState,
  type SqlFormatScopedDefaults
} from '../shared/formatting'
import { quarantine, readJsonFile, readRegularFile, writeJsonAtomic } from './json-file'
import { checkJsonComplexity } from './varia-format-config'
import { profilePathsRefused } from './sandbox-guard'

export interface SqlFormattingProfileStoreOptions {
  /** Packaged smoke profile (`smokeDebuggingProfile`); when non-null, `profilePathsRefused` prevents disk reads/writes. */
  readonly smokeProfile?: string | null
  /** Explicit override for `profilePathsRefused(smokeProfile)`. */
  readonly pathsRefused?: boolean
}

const invalidStoreWarning = 'Saved SQL formatting profiles were invalid. The original file was preserved; built-in defaults have been restored.'
const readErrorMessage = 'Unable to read SQL formatting profiles from disk.'
const quarantineErrorMessage = 'Unable to quarantine invalid SQL formatting profiles file.'
const writeErrorMessage = 'Unable to save SQL formatting profiles to disk.'
/** Fixed sentences for a file that cannot be imported: never its path, its content or a parser's words. */
export const profileImportMessages = {
  invalid: 'This file is not a Varia formatting profile. Nothing was changed.',
  unreadable: 'This file could not be read. Nothing was changed.',
  notRegular: 'Choose a regular file, not a folder or a symlink. Nothing was changed.'
} as const
const sizeLimitMessage = 'SQL formatting profiles file exceeds its size limit.'

function copySafeConnections(source: Record<string, string | null>, excludeProfileId?: string): Record<string, string | null> {
  const target: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!isSafeRecordKey(key)) continue
    if (excludeProfileId !== undefined && value === excludeProfileId) continue
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return target
}

function setSafeConnectionEntry(target: Record<string, string | null>, key: string, value: string): void {
  if (!isSafeRecordKey(key)) throw new Error('Reserved scope key is not allowed.')
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function emptyStoreFile(): SqlFormatProfileStoreFile {
  return {
    version: 1,
    profiles: [],
    defaults: {
      global: defaultScopedDefaults.global,
      dialect: { ...defaultScopedDefaults.dialect },
      connections: {}
    }
  }
}

function validateStoreContents(file: SqlFormatProfileStoreFile): SqlFormatProfileStoreFile {
  const seenIds = new Set<string>()
  const sanitizedProfiles: SqlFormatProfile[] = []
  for (const profile of file.profiles) {
    if (isBuiltInProfileId(profile.id)) {
      throw new Error(`Custom profile cannot reuse built-in profile ID '${profile.id}'.`)
    }
    if (seenIds.has(profile.id)) {
      throw new Error(`Duplicate formatting profile ID '${profile.id}'.`)
    }
    seenIds.add(profile.id)
    const { builtIn: _ignored, ...rest } = profile
    sanitizedProfiles.push(rest)
  }
  const combined = allProfilesWithBuiltIns(sanitizedProfiles)
  for (const profile of sanitizedProfiles) {
    const check = validateProfileInheritance(profile, combined)
    if (!check.ok) throw new Error(check.error ?? 'Invalid profile inheritance chain.')
  }
  return {
    version: 1,
    profiles: sanitizedProfiles,
    defaults: {
      global: file.defaults.global,
      dialect: { ...file.defaults.dialect },
      connections: copySafeConnections(file.defaults.connections)
    }
  }
}

/**
 * Atomic `<userData>/sql-formatting-profiles.json` store for custom all-dialect SQL formatting profiles
 * and scoped defaults (`global`, `dialect.tsql`, `dialect.bigquery`, `connections[id]`).
 * Honors `profilePathsRefused(smokeProfile)` and quarantines corrupted files rather than overwriting them.
 */
export class SqlFormattingProfileStore {
  private queue: Promise<void> = Promise.resolve()
  private readonly refused: boolean
  private memoryState: SqlFormatProfileStoreFile = emptyStoreFile()
  /** Tracks transient filesystem read failures so a subsequent save never silently overwrites unreadable disk state. */
  private readFailed = false

  constructor(private readonly filePath: string, options: SqlFormattingProfileStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private toPublicState(file: SqlFormatProfileStoreFile, warning?: string): SqlFormatProfilesState {
    return {
      builtInProfiles: BUILT_IN_FORMAT_PROFILES,
      customProfiles: structuredClone(file.profiles),
      defaults: structuredClone(file.defaults),
      ...warning ? { warning } : {}
    }
  }

  private async readOrDefault(): Promise<{ file: SqlFormatProfileStoreFile; warning?: string }> {
    if (this.refused) return { file: structuredClone(this.memoryState) }
    let read: Awaited<ReturnType<typeof readJsonFile>>
    try {
      read = await readJsonFile(this.filePath, formatProfileLimits.maxStoreBytes)
    } catch {
      this.readFailed = true
      throw new Error(readErrorMessage)
    }
    this.readFailed = false
    if (read.kind === 'missing') return { file: emptyStoreFile() }
    if (read.kind === 'ok') {
      try {
        const parsed = sqlFormatProfileStoreFileSchema.parse(read.value)
        return { file: validateStoreContents(parsed) }
      } catch { /* Quarantined below. */ }
    }
    try {
      await quarantine(this.filePath)
    } catch {
      this.readFailed = true
      throw new Error(quarantineErrorMessage)
    }
    return { file: emptyStoreFile(), warning: invalidStoreWarning }
  }

  private async persist(file: SqlFormatProfileStoreFile): Promise<void> {
    if (this.refused) {
      this.memoryState = structuredClone(file)
      return
    }
    if (this.readFailed) {
      throw new Error(readErrorMessage)
    }
    try {
      await writeJsonAtomic(
        this.filePath,
        file,
        formatProfileLimits.maxStoreBytes,
        sizeLimitMessage
      )
    } catch (error) {
      if (error instanceof Error && error.message === sizeLimitMessage) throw error
      throw new Error(writeErrorMessage)
    }
  }

  listState(): Promise<SqlFormatProfilesState> {
    return this.enqueue(async () => {
      const { file, warning } = await this.readOrDefault()
      return this.toPublicState(file, warning)
    })
  }

  saveProfile(rawProfile: unknown): Promise<SqlFormatProfilesState> {
    return this.enqueue(async () => {
      const parsed = sqlFormatProfileSchema.parse(rawProfile)
      if (isBuiltInProfileId(parsed.id)) {
        throw new Error(`Built-in profile '${parsed.id}' cannot be overwritten.`)
      }
      const { builtIn: _ignored, ...cleanProfile } = parsed
      const { file, warning } = await this.readOrDefault()
      const index = file.profiles.findIndex(entry => entry.id === cleanProfile.id)
      if (index < 0 && file.profiles.length >= formatProfileLimits.maxCustomProfiles) {
        throw new Error(`At most ${formatProfileLimits.maxCustomProfiles} custom formatting profiles are allowed.`)
      }
      const nextProfiles = index >= 0
        ? file.profiles.map((entry, idx) => idx === index ? cleanProfile : entry)
        : [...file.profiles, cleanProfile]

      const combined = allProfilesWithBuiltIns(nextProfiles)
      for (const candidate of nextProfiles) {
        const check = validateProfileInheritance(candidate, combined)
        if (!check.ok) throw new Error(check.error ?? 'Invalid profile inheritance.')
      }

      const nextFile: SqlFormatProfileStoreFile = {
        version: 1,
        profiles: nextProfiles,
        defaults: file.defaults
      }
      await this.persist(nextFile)
      return this.toPublicState(nextFile, warning)
    })
  }

  deleteProfile(rawRequest: unknown): Promise<SqlFormatProfilesState> {
    return this.enqueue(async () => {
      const { profileId } = deleteProfileRequestSchema.parse(rawRequest)
      if (isBuiltInProfileId(profileId)) {
        throw new Error(`Built-in profile '${profileId}' cannot be deleted.`)
      }
      const { file, warning } = await this.readOrDefault()
      const exists = file.profiles.some(entry => entry.id === profileId)
      if (!exists) {
        throw new Error(`Formatting profile '${profileId}' was not found.`)
      }
      const dependent = file.profiles.find(entry => entry.extends === profileId)
      if (dependent) {
        throw new Error(`Cannot delete profile '${profileId}' because '${dependent.name}' extends it.`)
      }
      const nextProfiles = file.profiles.filter(entry => entry.id !== profileId)
      const nextConnections = copySafeConnections(file.defaults.connections, profileId)
      const nextDefaults: SqlFormatScopedDefaults = {
        global: file.defaults.global === profileId ? 'varia-calm' : file.defaults.global,
        dialect: {
          tsql: file.defaults.dialect.tsql === profileId ? null : file.defaults.dialect.tsql,
          bigquery: file.defaults.dialect.bigquery === profileId ? null : file.defaults.dialect.bigquery
        },
        connections: nextConnections
      }
      const nextFile: SqlFormatProfileStoreFile = {
        version: 1,
        profiles: nextProfiles,
        defaults: nextDefaults
      }
      await this.persist(nextFile)
      return this.toPublicState(nextFile, warning)
    })
  }

  setScopedDefault(rawRequest: unknown): Promise<SqlFormatProfilesState> {
    return this.enqueue(async () => {
      const request = setScopedDefaultRequestSchema.parse(rawRequest)
      const { file, warning } = await this.readOrDefault()
      if (request.profileId !== null) {
        const known = allProfilesWithBuiltIns(file.profiles).some(entry => entry.id === request.profileId)
        if (!known) {
          throw new Error(`Formatting profile '${request.profileId}' was not found.`)
        }
      }

      const nextDefaults: SqlFormatScopedDefaults = {
        global: file.defaults.global,
        dialect: { ...file.defaults.dialect },
        connections: copySafeConnections(file.defaults.connections)
      }

      if (request.scope === 'global') {
        nextDefaults.global = request.profileId
      } else if (request.scope === 'dialect') {
        nextDefaults.dialect[request.dialect] = request.profileId
      } else {
        if (request.profileId === null) {
          delete nextDefaults.connections[request.connectionKey]
        } else {
          if (!Object.hasOwn(nextDefaults.connections, request.connectionKey)
            && Object.keys(nextDefaults.connections).length >= formatProfileLimits.maxScopedConnections) {
            throw new Error(`At most ${formatProfileLimits.maxScopedConnections} scoped connection defaults are allowed.`)
          }
          setSafeConnectionEntry(nextDefaults.connections, request.connectionKey, request.profileId)
        }
      }

      const nextFile: SqlFormatProfileStoreFile = {
        version: 1,
        profiles: file.profiles,
        defaults: nextDefaults
      }
      await this.persist(nextFile)
      return this.toPublicState(nextFile, warning)
    })
  }

  /** Exports a validated formatting profile atomically to a user-selected file path. */
  async exportProfileToFile(filePath: string, rawProfile: unknown): Promise<boolean> {
    if (this.refused) throw new Error('Profile export is disabled in smoke profile mode.')
    const profile = sqlFormatProfileSchema.parse(rawProfile)
    await writeJsonAtomic(filePath, profile, VARIA_FORMAT_CONFIG_MAX_BYTES, 'Formatting profile exceeds 64 KiB export limit.')
    return true
  }

  /** Imports and strictly validates a bounded regular formatting profile JSON file (rejecting symlinks & TOCTOU swaps). */
  async importProfileFromFile(filePath: string): Promise<SqlFormatProfile> {
    if (this.refused) throw new Error('Profile import is disabled in smoke profile mode.')
    const st = await lstat(filePath, { bigint: true }).catch(() => { throw new Error(profileImportMessages.unreadable) })
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(profileImportMessages.notRegular)
    const bytes = await readRegularFile(filePath, VARIA_FORMAT_CONFIG_MAX_BYTES, {
      followLinks: false,
      expect: { dev: st.dev, ino: st.ino }
    }).catch(() => undefined)
    // Nothing comes back for a file swapped since it was looked at.
    if (!bytes) throw new Error(profileImportMessages.unreadable)
    if (bytes.length > VARIA_FORMAT_CONFIG_MAX_BYTES) throw new Error(profileImportMessages.invalid)
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (!checkJsonComplexity(parsed, VARIA_FORMAT_CONFIG_MAX_JSON_DEPTH, VARIA_FORMAT_PROFILE_MAX_JSON_KEYS).ok) throw new Error(profileImportMessages.invalid)
      return sqlFormatProfileSchema.parse(parsed)
    } catch { throw new Error(profileImportMessages.invalid) }
  }
}
