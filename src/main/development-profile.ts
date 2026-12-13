import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { isolatedProfilePath } from './sandbox-guard'

interface DevelopmentApp {
  getAppPath(): string
  getName(): string
  getPath(name: 'appData' | 'userData' | 'sessionData' | 'home'): string
  setPath(name: 'userData' | 'sessionData', path: string): void
}

/** Main and Vite derive the same origin from the real path, even for a linked or network checkout.
 *  Keep below the usual ephemeral ranges. A busy port must stop Vite before it can change origins. */
export function developmentCheckout(realPath: string) {
  const hash = createHash('sha256').update(realPath).digest()
  return { key: hash.toString('hex').slice(0, 24), host: '127.0.0.1', port: 20000 + hash.readUInt32BE(0) % 12000 }
}

export function developmentDataRoot(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string | undefined {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    if (local && /^[A-Za-z]:[\\/]/.test(local)) return local
    return /^[A-Za-z]:[\\/]/.test(home) ? win32.join(home, 'AppData', 'Local') : undefined
  }
  if (platform === 'darwin') return posix.isAbsolute(home) ? posix.join(home, 'Library', 'Application Support') : undefined
  const data = env.XDG_DATA_HOME
  if (data && posix.isAbsolute(data)) return data
  return posix.isAbsolute(home) ? posix.join(home, '.local', 'share') : undefined
}

/** Run before the single-instance lock, stores and Chromium sessions. Never fall back to installed preferences. */
export function configureDevelopmentProfile(app: DevelopmentApp, rendererUrl: string, env = process.env): void {
  const worktree = realpathSync.native(app.getAppPath())
  const { key, host, port } = developmentCheckout(worktree)
  if (new URL(rendererUrl).origin !== 'http://' + host + ':' + port) throw new Error('Unexpected development renderer origin.')
  const root = developmentDataRoot(process.platform, env, app.getPath('home'))
  if (!root) throw new Error('No local application data directory.')
  const parent = join(root, 'Varia-dev')
  const directory = join(parent, key)
  const installed = join(app.getPath('appData'), app.getName())
  const verify = () => {
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) return null
    const profile = isolatedProfilePath(directory, { defaultProfile: installed, platform: process.platform })
    if (!profile || isolatedProfilePath(directory, { defaultProfile: worktree, platform: process.platform }) !== profile) return null
    if (lstatSync(join(profile, 'SearchIndex'), { throwIfNoEntry: false })?.isSymbolicLink()) return null
    return profile
  }
  const profile = verify()
  if (!profile) throw new Error('Cannot isolate the development profile.')
  mkdirSync(profile, { mode: 0o700, recursive: true })
  if (verify() !== profile) throw new Error('The development profile changed during startup.')
  if (process.platform !== 'win32' && (statSync(profile).mode & 0o777) !== 0o700) {
    chmodSync(profile, 0o700)
    if ((statSync(profile).mode & 0o777) !== 0o700) throw new Error('Cannot secure the development profile.')
  }
  for (const name of ['userData', 'sessionData'] as const) {
    app.setPath(name, profile)
    if (realpathSync.native(app.getPath(name)) !== profile) throw new Error('Electron did not select the development profile.')
  }
}
