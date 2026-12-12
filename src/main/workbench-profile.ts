import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readdir, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './json-file'
import { migrationMarker, profileFiles } from './profile-migration'

// 0.11 parses connection options and session targets strictly. Never let a downgrade open records with
// Read-Only defaults, prune passwords against the wrong library or discard unfamiliar safety settings.
const directory = 'WorkbenchProfile-v2'
export const workbenchProfile = (userData: string): string => join(userData, directory)
const files = [
  profileFiles.connections.current, profileFiles.bigQueryConnections.current, profileFiles.savedPasswords.current,
  migrationMarker, 'settings.json', 'scripting-options.json'
]
const sessionFiles = ['session.json', 'previous.json', 'jobs.json']
const recoveryFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i
const abandoned = /^WorkbenchProfile-v2\.migrating-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function inspect(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function copyRecord(from: string, to: string, optional = false): Promise<void> {
  const info = await inspect(from)
  if (optional && !info) return
  if (!info?.isFile()) throw new Error('Expected a regular profile file.')
  // Keep sealed session data and encrypted credentials byte-for-byte. AutoRecover retention uses mtime.
  await copyFile(from, to, constants.COPYFILE_EXCL)
  if (process.platform !== 'win32') await chmod(to, 0o600)
  await utimes(to, info.atime, info.mtime)
}

async function copyFolder(from: string, to: string, kind: 'session' | 'recovery'): Promise<void> {
  const info = await inspect(from)
  if (!info) return
  if (!info.isDirectory()) throw new Error('Expected a profile folder.')
  // Even an empty session directory matters when resuming an incomplete 0.9 migration.
  await mkdir(to, { mode: 0o700 })
  // Use the store's exact lookup for session files on both case-sensitive and case-insensitive volumes.
  const names = kind === 'session' ? sessionFiles : (await readdir(from)).filter(name => recoveryFile.test(name))
  for (const name of names) await copyRecord(join(from, name), join(to, name), kind === 'session')
}

/** Called under the single-instance lock, before any store opens. The rename publishes the complete set
 *  and records the upgrade, including a first launch with no prior files. Never repopulate a deleted record. */
export async function prepareWorkbenchProfile(userData: string): Promise<void> {
  const destination = workbenchProfile(userData)
  const current = await inspect(destination)
  if (current?.isDirectory()) return
  if (current) throw new Error('Expected a workbench profile folder.')
  await mkdir(userData, { recursive: true, mode: 0o700 })
  // A crash before the rename can leave a private staging directory containing SQL and credentials.
  for (const entry of await readdir(userData, { withFileTypes: true })) {
    if (entry.isDirectory() && abandoned.test(entry.name)) await rm(join(userData, entry.name), { recursive: true })
  }
  const stage = destination + '.migrating-' + randomUUID()
  await mkdir(stage, { mode: 0o700 })
  try {
    for (const file of files) await copyRecord(join(userData, file), join(stage, file), true)
    const session = profileFiles.session.current, recovery = profileFiles.autoRecover.current
    await copyFolder(join(userData, session), join(stage, session), 'session')
    await copyFolder(join(userData, recovery), join(stage, recovery), 'recovery')
    await replaceFile(stage, destination)
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
