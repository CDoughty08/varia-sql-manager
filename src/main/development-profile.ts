import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isolatedProfilePath } from './sandbox-guard'

interface DevelopmentApp {
  getAppPath(): string
  getName(): string
  getPath(name: 'appData' | 'userData' | 'sessionData'): string
  setPath(name: 'userData' | 'sessionData', path: string): void
}

/** Run before the single-instance lock, stores and Chromium sessions. Never fall back to installed preferences. */
export function configureDevelopmentProfile(app: DevelopmentApp): void {
  const directory = join(realpathSync.native(app.getAppPath()), '.varia-dev')
  const options = { defaultProfile: join(app.getPath('appData'), app.getName()), platform: process.platform }
  const profile = isolatedProfilePath(directory, options)
  if (!profile) throw new Error('Cannot isolate the development profile in this worktree.')
  mkdirSync(profile, { mode: 0o700, recursive: true })
  if (isolatedProfilePath(directory, options) !== profile) throw new Error('The development profile changed during startup.')
  for (const name of ['userData', 'sessionData'] as const) {
    app.setPath(name, profile)
    if (realpathSync.native(app.getPath(name)) !== profile) throw new Error('Electron did not select the development profile.')
  }
}
