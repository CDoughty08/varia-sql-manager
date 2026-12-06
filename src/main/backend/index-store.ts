import { execFile } from 'node:child_process'
import { lstat, open, readdir, rmdir, unlink } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import type { BackendMethods, BackendState } from '../../shared/contracts'
import { objectSearchLimits } from '../../shared/explorer/search.ts'
import type { SearchIndexKey } from '../search-index-key'
import { indexStoreConfigureSchema } from '../validation'

type ConfigureParams = BackendMethods['explorer.indexStore.configure']['params']

export interface IndexStoreFolderOptions {
  /** Electron's default user-data path (join(app.getPath('appData'), app.getName())). */
  readonly defaultUserData: string
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly homeDir: string
  /** True when the user explicitly passed --user-data-dir on the command line. */
  readonly customUserDataDir?: boolean
}

const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean => {
  const pathApi = platform === 'win32' ? win32 : posix
  const left = pathApi.resolve(a), right = pathApi.resolve(b)
  return platform === 'linux' ? left === right : left.toLowerCase() === right.toLowerCase()
}

/**
 * The saved index's folder: always named `SearchIndex` (which the backend checks again).
 * In production on the default user-data profile, it lives under the per-machine OS cache root
 * (`%LOCALAPPDATA%\Varia\SearchIndex`, `~/Library/Caches/Varia/SearchIndex`, or
 * `$XDG_CACHE_HOME/varia/SearchIndex` / `~/.cache/varia/SearchIndex`) so multi-GiB rebuildable
 * SQLite caches stay out of roaming profiles and backups. Whenever `userData` is overridden
 * (tests, smoke profiles, custom `--user-data-dir`), or when no options are provided, it stays
 * directly under `userData`.
 */
export function indexStoreFolder(userData: string, options?: IndexStoreFolderOptions): string {
  const folderName = objectSearchLimits.store.folder
  if (!options) return join(userData, folderName)
  const pathApi = options.platform === 'win32' ? win32 : posix
  if (options.customUserDataDir || !samePath(userData, options.defaultUserData, options.platform)) return pathApi.join(userData, folderName)
  const home = options.homeDir.trim()
  if (options.platform === 'win32') {
    const localAppData = options.env.LOCALAPPDATA?.trim()
    if (localAppData && pathApi.isAbsolute(localAppData)) return pathApi.join(pathApi.resolve(localAppData), 'Varia', folderName)
    if (home && pathApi.isAbsolute(home)) return pathApi.join(pathApi.resolve(home), 'AppData', 'Local', 'Varia', folderName)
    return pathApi.join(userData, folderName)
  }
  if (options.platform === 'darwin') {
    if (home && pathApi.isAbsolute(home)) return pathApi.join(pathApi.resolve(home), 'Library', 'Caches', 'Varia', folderName)
    return pathApi.join(userData, folderName)
  }
  const xdgCache = options.env.XDG_CACHE_HOME?.trim()
  if (xdgCache && pathApi.isAbsolute(xdgCache)) return pathApi.join(pathApi.resolve(xdgCache), 'varia', folderName)
  if (home && pathApi.isAbsolute(home)) return pathApi.join(pathApi.resolve(home), '.cache', 'varia', folderName)
  return pathApi.join(userData, folderName)
}

export type LegacyIndexStoreCleanup = 'same-folder' | 'absent' | 'locked' | 'skipped' | 'removed' | 'partial'

export interface LegacyCleanupOptions {
  readonly platform?: NodeJS.Platform
  /** Test seam replacing the OS lock probe on `store.lock`. Returns true when the lock is held. */
  readonly probeLock?: (lockPath: string) => Promise<boolean>
}

const lockFileName = 'store.lock'
const dbFilePattern = /^(?:index-(?:0|[1-9][0-9]{0,8})|damaged-index)\.db$/
const sidecarFilePattern = /^(?:index-(?:0|[1-9][0-9]{0,8})|damaged-index)\.db(?:-wal|-shm|-journal)$/
const legacyDevPattern = /^(?:[0-9a-f]{32}-[0-9a-f]{32}\.vidx(?:\.[0-9a-f]{16}\.tmp)?|RF[0-9A-Fa-f]{0,16}\.TMP)$/i

const isBusyError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

const probeOpenReadWrite = async (lockPath: string): Promise<boolean> => {
  try {
    const handle = await open(lockPath, 'r+')
    await handle.close()
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT'
  }
}

const probeLinuxFlock = (lockPath: string): Promise<boolean> => new Promise(resolve => {
  execFile('flock', ['-n', '--', lockPath, 'true'], { timeout: 2000 }, error => {
    if (!error) return resolve(false)
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return void probeOpenReadWrite(lockPath).then(resolve, () => resolve(true))
    resolve(true)
  })
})

const defaultProbeLock = (platform: NodeJS.Platform) => (lockPath: string): Promise<boolean> =>
  platform === 'linux' ? probeLinuxFlock(lockPath) : probeOpenReadWrite(lockPath)

/**
 * Safely removes the legacy `userData/SearchIndex` directory on first run after moving the default store to the
 * per-machine OS cache root. Never touches the active folder, never follows or deletes symlinks/reparse points,
 * never deletes unknown user files, and aborts without deleting anything when `store.lock` or a database file
 * is locked/in-use. Never throws.
 */
export async function cleanupLegacyIndexStore(userData: string, activeFolder: string, options?: LegacyCleanupOptions): Promise<LegacyIndexStoreCleanup> {
  const platform = options?.platform ?? process.platform
  const legacyFolder = join(userData, objectSearchLimits.store.folder)
  if (samePath(legacyFolder, activeFolder, platform)) return 'same-folder'
  try {
    let dirStat
    try { dirStat = await lstat(legacyFolder) } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'skipped'
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 'skipped'

    const lockPath = join(legacyFolder, lockFileName)
    let hasLock = false
    try {
      const lockStat = await lstat(lockPath)
      if (lockStat.isSymbolicLink() || !lockStat.isFile()) return 'skipped'
      hasLock = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return 'skipped'
    }
    if (hasLock) {
      const probe = options?.probeLock ?? defaultProbeLock(platform)
      if (await probe(lockPath)) return 'locked'
    }

    const entries = await readdir(legacyFolder)
    const databases: string[] = []
    const sidecars: string[] = []
    const legacyDev: string[] = []
    let hasForeign = false
    for (const name of entries) {
      if (name === lockFileName) continue
      const entryPath = join(legacyFolder, name)
      let entryStat
      try { entryStat = await lstat(entryPath) } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue
        hasForeign = true
        continue
      }
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) { hasForeign = true; continue }
      if (dbFilePattern.test(name)) databases.push(name)
      else if (sidecarFilePattern.test(name)) sidecars.push(name)
      else if (legacyDevPattern.test(name)) legacyDev.push(name)
      else hasForeign = true
    }

    // Delete database files before their sidecars so a locked database keeps its -wal/-shm intact.
    const blockedDbs = new Set<string>()
    let anyBusy = false
    let anyFailed = false
    for (const name of databases) {
      try { await unlink(join(legacyFolder, name)) } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') continue
        blockedDbs.add(name)
        if (isBusyError(error)) anyBusy = true
        else anyFailed = true
      }
    }
    for (const name of sidecars) {
      const ownerDb = name.replace(/(?:-wal|-shm|-journal)$/, '')
      if (blockedDbs.has(ownerDb)) continue
      try { await unlink(join(legacyFolder, name)) } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') continue
        if (isBusyError(error)) anyBusy = true
        else anyFailed = true
      }
    }
    for (const name of legacyDev) {
      try { await unlink(join(legacyFolder, name)) } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') continue
        if (isBusyError(error)) anyBusy = true
        else anyFailed = true
      }
    }
    if (anyBusy) return 'locked'
    if (anyFailed || hasForeign) return 'partial'
    if (hasLock) {
      try { await unlink(lockPath) } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT') return isBusyError(error) ? 'locked' : 'partial'
      }
    }
    try { await rmdir(legacyFolder) } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') return isBusyError(error) ? 'locked' : 'partial'
    }
    return 'removed'
  } catch {
    return 'skipped'
  }
}

export const indexStoreSettingKeys = ['objectExplorer.search.saveIndex', 'objectExplorer.search.diskLimitMiB', 'objectExplorer.search.saveUnencrypted'] as const

/** The three Options values as the settings hold them, read loosely: anything out of range is the default. */
export interface IndexStoreSettings { save: boolean; limitMiB: number; clearText: boolean }
export function indexStoreSettings(values: { readonly [key: string]: unknown }): IndexStoreSettings {
  const { min, max, default: fallback } = objectSearchLimits.store.diskMiB
  const limit = values['objectExplorer.search.diskLimitMiB']
  return {
    save: values['objectExplorer.search.saveIndex'] !== false,
    limitMiB: typeof limit === 'number' && Number.isInteger(limit) && limit >= min && limit <= max ? limit : fallback,
    clearText: values['objectExplorer.search.saveUnencrypted'] === true
  }
}

export interface IndexStoreConfigDeps {
  /** The supervisor's request, bound to one generation so a later one is never sent another's configuration. */
  request(params: ConfigureParams, generation: number): Promise<unknown>
  onState(listener: (state: BackendState) => void): () => void
  /** The backend's state now: this is made after the supervisor has started. */
  state(): BackendState
  /** Undefined until the settings have been read, and while one of the three holds its default only because settings.json
   *  could not be read (SettingsStore.wasReset): a default acted on then could delete what the user's value kept. */
  settings(): IndexStoreSettings | undefined
  /** The store's folder (indexStoreFolder of the user-data directory). */
  folder: string
  keys: { key(): Promise<SearchIndexKey>; names(): Promise<Buffer | undefined> }
  /** How long to wait before asking a key store that did not answer again; doubles each time up to 10 minutes. */
  retryMs?: number
}

const maxRetryMs = 10 * 60_000

/**
 * Tells each backend how the saved Search Objects index stands (explorer.indexStore.configure): as each generation
 * becomes ready, and again when one of its three settings changes. The key travels only here, main to backend, in a
 * sensitive request whose frame is zeroed once written; no renderer sees the key, its ciphertext or the folder.
 *
 * Saving off sends `disabled` (the backend deletes what was saved). With saving on, a usable key store gives `encrypted`
 * with the data key; without one (no keyring, no backend), `clearText` only when the user opted in, else `noKeyStore`. A key
 * store that does not answer or is not reachable yet, settings not yet read, or a setting reset because settings.json was
 * unreadable, send nothing: an unconfigured backend saves nothing and deletes nothing. The key store is asked again later.
 * One request is in flight at a time and none is re-sent: a failure waits for the next change, recovery or launch, as
 * ResultMemoryLimit's does.
 */
export class IndexStoreConfig {
  private generation: number | undefined
  private applied: string | undefined
  private sending = false
  /** A change arrived while a configuration was being worked out: it is worked out again before giving up. */
  private dirty = false
  private disposed = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private retryMs: number
  private readonly unsubscribe: () => void

  constructor(private readonly deps: IndexStoreConfigDeps) {
    this.retryMs = deps.retryMs ?? 30_000
    const follow = (state: BackendState): void => {
      if (state.status === 'ready') {
        if (state.generation === this.generation) return void this.flush()
        this.generation = state.generation
        this.applied = undefined
        void this.flush()
      } else if (state.status !== 'unresponsive') this.generation = undefined
    }
    this.unsubscribe = deps.onState(follow)
    follow(deps.state())
  }

  /** The settings changed: sends the configuration if it differs from what the ready generation applied. */
  settingsChanged(): void {
    this.dirty = true
    void this.flush()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.retry)
    this.unsubscribe()
  }

  /** The key store did not answer: asks again after a while, backing off, unless a change or recovery asks first. */
  private later(): void {
    if (this.retry !== undefined || this.disposed) return
    const wait = this.retryMs
    this.retryMs = Math.min(wait * 2, maxRetryMs)
    this.retry = setTimeout(() => { this.retry = undefined; void this.flush() }, wait)
    this.retry.unref?.()
  }

  /** The configuration as the settings and the key store stand now; undefined when it cannot be said (settings unread or
   *  reset, or the folder's path is past the limit) and 'later' when the key store did not answer: nothing is then sent. */
  private async params(): Promise<ConfigureParams | 'later' | undefined> {
    const settings = this.deps.settings()
    if (!settings) return undefined
    const { save, limitMiB, clearText } = settings
    const base = { folder: this.deps.folder, limitMiB }
    let params: ConfigureParams
    if (!save) params = { mode: 'disabled', ...base }
    else {
      const key = await this.deps.keys.key()
      if (key.kind === 'unanswered') return 'later'
      if (key.kind === 'key') { this.retryMs = this.deps.retryMs ?? 30_000; params = { mode: 'encrypted', ...base, key: key.key.toString('base64'), ...key.reset ? { keyReset: true as const } : {} } }
      else {
        if (!clearText) params = { mode: 'noKeyStore', ...base }
        else {
          // Opted in, but the value that names files could not be read or written: noKeyStore would sweep the clear-text
          // files the user chose to keep, so nothing is sent and it is tried again.
          const names = await this.deps.keys.names()
          if (!names) return 'later'
          params = { mode: 'clearText', ...base, key: names.toString('base64') }
        }
      }
    }
    const checked = indexStoreConfigureSchema.safeParse(params)
    return checked.success ? checked.data : undefined
  }

  private async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      for (;;) {
        const generation = this.generation
        if (this.disposed || generation === undefined) return
        this.dirty = false
        const params = await this.params().catch(() => undefined)
        if (this.disposed) return
        // Settings changed while the key store was asked (saving turned off, say): what they want now is worked out at once.
        if (this.dirty) continue
        if (!params) return
        if (params === 'later') return void this.later()
        if (this.generation !== generation) continue
        const wanted = JSON.stringify(params)
        if (wanted === this.applied) return
        const sent = await this.deps.request(params, generation).then(() => true, () => false)
        // A generation that went meanwhile is the next one's to configure.
        if (this.generation !== generation) continue
        if (sent) { this.applied = wanted; continue }
        // What a failed request left the backend with is unknown (its answer may be what was lost), so whatever is wanted
        // next is sent, even what was applied before. It waits for the next change or recovery, unless the settings
        // changed while the request was in flight.
        this.applied = undefined
        const next = await this.params().catch(() => undefined)
        if (!this.dirty && JSON.stringify(next) === wanted) return
      }
    } finally {
      this.sending = false
    }
  }
}
