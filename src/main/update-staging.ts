import { spawn, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rm, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readRegularFile, writeJsonAtomic } from './json-file'
import { StagingBusy, type UpdateStaging } from './updater'

/** Where the installed Windows build stages a release, and the helper that unpacks and swaps it. */
export interface StagingPaths {
  /** The installation's folder (the executable's). */
  readonly installDir: string
  /** The executable's file name. */
  readonly exe: string
  /** A folder beside the installation, on its volume, so the swap is two renames. */
  readonly root: string
  /** `Varia.Updater.exe` in the installation's resources (backend/Varia.Updater). */
  readonly helper: string
}

export const stagingLimits = {
  /** Unpacking a release; the helper is stopped after this long. */
  stageTimeoutMs: 10 * 60_000,
  /** The helper's short answers: whether a release is staged, and forgetting a recovery. */
  askTimeoutMs: 30_000,
  markerBytes: 4096
} as const

/** The helper's exit codes that main tells apart (backend/Varia.Updater/Program.cs). */
const helperExit = { done: 0, busy: 4 } as const

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ReturnType<typeof spawn>
export interface StagingHost {
  readonly env: NodeJS.ProcessEnv
  /** Main's own record of the release that could not be staged or swapped in: a file in the profile, which only this user writes. */
  readonly record: string
  readonly spawn?: Spawn
}

/** A small JSON file, or undefined when it is missing, a link, too large or not an object. */
async function readMarker(path: string, parentDir?: string): Promise<Record<string, unknown> | undefined> {
  try {
    if (parentDir !== undefined) {
      const parent = await lstat(parentDir)
      if (!parent.isDirectory() || parent.isSymbolicLink()) return undefined
    }
    const link = await lstat(path, { bigint: true })
    if (!link.isFile() || link.isSymbolicLink() || link.size > BigInt(stagingLimits.markerBytes)) return undefined
    const bytes = await readRegularFile(path, stagingLimits.markerBytes, { followLinks: false, expect: link })
    if (!bytes || bytes.length > stagingLimits.markerBytes) return undefined
    const value: unknown = JSON.parse(bytes.toString('utf8'))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

const failedVersion = (value: Record<string, unknown> | undefined) => value && typeof value.version === 'string' && value.version.length <= 64 && versionPattern.test(value.version) ? value.version : undefined

/** Runs the installation's helper to its end; resolves to its exit code (null when it was stopped). */
function run(paths: StagingPaths, host: StagingHost, args: readonly string[], options: { readonly timeout: number; readonly signal?: AbortSignal; readonly env?: NodeJS.ProcessEnv }): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = (host.spawn ?? spawn)(paths.helper, args, {
      stdio: 'ignore', windowsHide: true, timeout: options.timeout,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.env ? { env: options.env } : {})
    })
    child.once('error', reject)
    child.once('exit', code => resolve(code))
  })
}

const where = (paths: StagingPaths) => ['--root', paths.root, '--install', paths.installDir] as const

async function writeFailure(host: StagingHost, version: string, reported: boolean): Promise<void> {
  await writeJsonAtomic(host.record, { version, reported }, stagingLimits.markerBytes, 'The update failure record is too large.')
}

/**
 * Staging through the helper: `stage` runs it from the installation to check the archive again and unpack it into
 * `<root>/app` (with the installer's uninstaller, which the archive lacks), leaving `staged.json`; the helper's `swap`
 * (`applyStaged`) leaves `failed.json` when it had to put the old version back.
 *
 * The staging folder's name can be guessed, and beside a custom installation other people may be able to make folders.
 * So the helper makes it for this user alone and refuses one that somebody else made, and main believes nothing in it
 * by itself: whether a release is staged is the helper's answer (`check`), which looks at whose folder it is first.
 * Main's own record that a release cannot be staged (it could not be unpacked, or the swap was started and did not
 * finish) is in the profile, and outlives `clear`, so that release keeps installing with the installer in later runs.
 * Nothing here asks for elevation: an installation this user cannot write to (per-machine, in Program Files) is not
 * staged and keeps the installer.
 */
export function helperStaging(paths: StagingPaths, host: StagingHost): UpdateStaging {
  let available: Promise<boolean> | undefined
  return {
    available: () => available ??= (async () => {
      // The swap renames the installation's folder and a sibling: this user must be able to write in the installation
      // and beside it. Windows reports only the read-only attribute through access(), so a file and a folder are
      // created and removed instead; the staging folder itself is not made until a release is staged.
      const suffix = randomUUID()
      const file = join(paths.installDir, `.varia-update-probe-${suffix}`), folder = join(dirname(paths.root), `.varia-update-probe-${suffix}`)
      try {
        await (await open(file, 'wx')).close()
        await mkdir(folder)
        return true
      } catch { return false } finally {
        await rm(file, { force: true }).catch(() => {})
        await rmdir(folder).catch(() => {})
      }
    })(),
    staged: (version, sha512) => run(paths, host, ['check', ...where(paths), '--exe', paths.exe, '--version', version, '--sha512', sha512], { timeout: stagingLimits.askTimeoutMs }).then(code => code === helperExit.done, () => false),
    async stage(archive, version, sha512, signal) {
      const code = await run(paths, host, ['stage', '--archive', archive, '--sha512', sha512, ...where(paths), '--exe', paths.exe, '--version', version], { timeout: stagingLimits.stageTimeoutMs, signal })
      if (code === helperExit.busy) throw new StagingBusy()
      if (code !== helperExit.done) throw new Error('The update could not be unpacked.')
    },
    // Not the failure's record, the log that says why, nor the journal of a swap the next sign-in is to finish.
    // Routed through the helper so `IsOwnRoot` / reparse-point checks guard every deletion inside `paths.root`.
    async clear() {
      await run(paths, host, ['clear', ...where(paths)], { timeout: stagingLimits.askTimeoutMs }).catch(() => {})
    },
    async remove() {
      // Routed through the helper so `IsOwnRoot` guards ending recovery and removing the staging tree.
      await run(paths, host, ['remove', ...where(paths)], { timeout: stagingLimits.askTimeoutMs }).catch(() => {})
      await rm(host.record, { force: true }).catch(() => {})
    },
    // The helper's record of a swap it had to undo carries only the version: nobody has been told yet. A record in a
    // folder somebody else made can at worst send this release to the installer.
    async failure() {
      const own = await readMarker(host.record), ownVersion = failedVersion(own)
      const helper = failedVersion(await readMarker(join(paths.root, 'failed.json'), paths.root))
      if (helper && helper !== ownVersion) return { version: helper, reported: false }
      return ownVersion ? { version: ownVersion, reported: own?.reported === true } : undefined
    },
    async markFailed(version, reported) {
      await writeFailure(host, version, reported)
      await run(paths, host, ['clear-failed', ...where(paths)], { timeout: stagingLimits.askTimeoutMs }).catch(() => {})
    }
  }
}

/**
 * Restart to Update for a staged release, once the app has closed: the installation's helper (`apply`) verifies
 * `IsOwnRoot` and the staged application, atomically copies itself into the user-owned staging folder, and launches
 * the detached `swap` process from there before exiting. That eliminates any Node-side copy/spawn TOCTOU window on
 * `paths.root`. When a file is still in use, `swap` puts everything back, starts the old version and leaves
 * `failed.json`, which the next start reports (`UpdateStaging.failure`).
 *
 * The attempt is recorded as failed before the helper is started, and nothing afterwards takes that back: the new
 * version ignores a record that is not newer than itself. So a helper that cannot be started or refuses the folder
 * (this rejects, and the caller starts Varia again as it is), and one that is ended before it can say anything (by
 * security software, or the power), both leave this release to the installer and are reported at the next start,
 * instead of leaving it "ready" for a restart that fails the same way every time.
 */
export async function applyStaged(paths: StagingPaths, update: { readonly version: string; readonly currentVersion: string; readonly pid: number; readonly sha512: string }, host: StagingHost): Promise<void> {
  const args = ['apply', '--pid', String(update.pid), ...where(paths), '--exe', paths.exe, '--version', update.version, '--sha512', update.sha512, '--from', update.currentVersion]
  await writeFailure(host, update.version, false).catch(() => {})
  const code = await run(paths, host, args, { timeout: stagingLimits.askTimeoutMs, env: host.env })
  if (code !== helperExit.done) throw new Error('The staged update could not be applied.')
}
