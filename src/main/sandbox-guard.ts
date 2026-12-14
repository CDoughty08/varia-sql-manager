import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

/** Chromium's switches that open the DevTools protocol to another program, which the fuses (RunAsNode, `--inspect`) do not cover. */
export const remoteDebuggingSwitches = ['remote-debugging-port', 'remote-debugging-pipe'] as const

/** Set to 1 by scripts/packaged-smoke.mjs and scripts/portable-smoke.mjs, which drive a packaged build over its debugging port. */
export const packagedSmokeVariable = 'VARIA_PACKAGED_SMOKE'

interface SwitchReader { hasSwitch(name: string): boolean; getSwitchValue(name: string): string }

/** Strips Windows' extended-length local drive prefix (`\\?\C:\`) so local paths compare identically to `resolve()`. */
function stripExtendedDrivePrefix(path: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? path.replace(/^\\\\\?\\([A-Za-z]:[\\/])/, '$1') : path
}

function isLink(path: string): boolean | null {
  try { return lstatSync(path).isSymbolicLink() }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null
  }
}

/**
 * Resolves `target` through symlinks, junctions and Windows 8.3 short names by canonicalizing its deepest existing
 * ancestor and re-attaching any non-existent suffix. Refuses dangling symlinks/junctions along the path and unexpected
 * filesystem errors (fail closed).
 */
function canonicalPath(
  target: string,
  realpath: (path: string) => string,
  checkLink: (path: string) => boolean | null,
  platform: NodeJS.Platform
): string | null {
  const resolved = resolve(target)
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = stripExtendedDrivePrefix(realpath(current), platform)
      return tail.length ? resolve(real, ...tail.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
      // A dangling symlink/junction fails realpath with ENOENT; fail closed so a link to a not-yet-created profile never slips past.
      if (checkLink(current) !== false) return null
      const parent = dirname(current)
      if (parent === current) return resolved
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * The profile a packaged smoke run may keep its debugging port on, or null. With --inspect fused off, Chromium's debugging
 * port is the only way the packaged and portable smoke tests reach the page, so a packaged build keeps
 * --remote-debugging-port only when all of these hold: the environment sets VARIA_PACKAGED_SMOKE=1, the command line gives
 * no --remote-debugging-pipe or --remote-debugging-address (Chromium then listens on loopback alone), and it names an
 * absolute --user-data-dir that does not alias or overlap the user's own profile (even through symlinks, junctions or
 * Windows 8.3 short names). Main then runs on that profile and never decrypts a saved
 * password (secret-cipher.ts's lockedCipher): the Keychain key on macOS belongs to the app, not the profile, so a
 * saved-passwords.json copied into a throwaway profile would otherwise be readable through the port.
 */
export function smokeDebuggingProfile(options: {
  packaged: boolean
  env: NodeJS.ProcessEnv
  commandLine: SwitchReader
  defaultProfile: string
  platform: NodeJS.Platform
  realpath?: (path: string) => string
  isSymlink?: (path: string) => boolean | null
}): string | null {
  const { commandLine } = options
  if (!options.packaged || options.env[packagedSmokeVariable] !== '1') return null
  if (!commandLine.hasSwitch('remote-debugging-port') || commandLine.hasSwitch('remote-debugging-pipe') || commandLine.hasSwitch('remote-debugging-address')) return null
  const profile = commandLine.hasSwitch('user-data-dir') ? commandLine.getSwitchValue('user-data-dir') : ''
  return isolatedProfilePath(profile, options)
}

/** Keep scratch profiles separate from the installed profile, even through links or short names. */
export function isolatedProfilePath(profile: string, options: {
  defaultProfile: string
  platform: NodeJS.Platform
  realpath?: (path: string) => string
  isSymlink?: (path: string) => boolean | null
}): string | null {
  if (!profile || !isAbsolute(profile) || /^[\\/]{2}/.test(profile)) return null
  const resolvedProfile = resolve(profile)
  const checkLink = options.isSymlink ?? (options.realpath ? () => false : isLink)
  if (checkLink(resolvedProfile) !== false) return null
  const realpath = options.realpath ?? realpathSync.native
  const canonicalProfile = canonicalPath(resolvedProfile, realpath, checkLink, options.platform)
  const canonicalDefault = canonicalPath(options.defaultProfile, realpath, checkLink, options.platform)
  if (!canonicalProfile || !canonicalDefault || /^[\\/]{2}/.test(canonicalProfile)) return null
  const fold = (path: string) => options.platform === 'linux' ? path : path.toLowerCase()
  const platformSep = options.platform === 'win32' ? '\\' : '/'
  const withSep = (path: string) => path.endsWith('/') || path.endsWith('\\') ? path : path + platformSep
  const overlaps = (a: string, b: string) => a === b || a.startsWith(withSep(b)) || b.startsWith(withSep(a))
  if (overlaps(fold(canonicalProfile), fold(canonicalDefault)) || overlaps(fold(resolvedProfile), fold(resolve(options.defaultProfile)))) return null
  return canonicalProfile
}

/**
 * Whether main opens no file another program hands it: the command line's, a second instance's, macOS's open-file and
 * drops. A smoke run that keeps its debugging port lets any program of the same user read the page, and macOS grants
 * file access (TCC's Files and Folders) to the app, not to the profile: a program without that grant could start Varia
 * on a throwaway profile with ~/Documents/secret.sql as its argument and read the editor's text through the port. The
 * smoke scripts hand over no files.
 */
export function launchFilesRefused(smokeProfile: string | null): boolean { return smokeProfile !== null }

/**
 * Whether main reads no file whose path comes from its profile. The program that starts a smoke run chooses the profile,
 * and can write it while the run lasts, so every path stored there is that program's: a planted Session/session.json,
 * AutoRecover record or recent-files.json naming ~/Documents/secret.sql would have main read it (hot exit's restore,
 * Recover, File › Recent Files) and hand its text to the page, which the debugging port shows, for the reason
 * `launchFilesRefused` gives. So in a smoke run the session and AutoRecover stores hand out their records without the
 * file's path (the query reopens with its kept text and no file; a clean tab that kept only its path does not reopen),
 * and Recent Files neither reads nor writes its file: it lists only what this run's own dialogs opened. Main's Open and
 * Save dialogs stay, since only the person at the screen answers them. The smoke scripts start on a fresh profile and use
 * none of the three.
 */
export function profilePathsRefused(smokeProfile: string | null): boolean { return smokeProfile !== null }

/**
 * Takes the remote debugging switches off a packaged build's command line, and says whether there were any. Main runs it
 * as its module loads, before Chromium starts the DevTools handler (which reads its command line once the app is getting
 * ready), so a shortcut, file association or other program that adds one never gets a debugging port, even for the
 * moment before the refusal. Unpackaged runs, and a packaged smoke run on its own profile (smokeDebuggingProfile), are left alone.
 */
export function stripRemoteDebugging(commandLine: { hasSwitch(name: string): boolean; removeSwitch(name: string): void }, packaged: boolean, smokeProfile: string | null = null): boolean {
  if (!packaged || smokeProfile) return false
  const found = remoteDebuggingSwitches.filter(name => commandLine.hasSwitch(name))
  for (const name of found) commandLine.removeSwitch(name)
  return found.length > 0
}

/**
 * Why a packaged build must refuse to start, or null. The renderer is untrusted, so Varia never runs it without the
 * Chromium sandbox: electron-builder 26.18's AppImage launcher adds --no-sandbox by itself where unprivileged user
 * namespaces are unavailable (Ubuntu 23.10+ restricts them through AppArmor), and anyone can pass the switch. Nor does it
 * run with remote debugging, which would let another program drive the page and main's IPC. Unpackaged runs are left
 * alone: smoke tests as root (cloud sessions) need --no-sandbox, and development may debug.
 */
export function sandboxRefusal(options: { packaged: boolean, platform: NodeJS.Platform, noSandbox: boolean, remoteDebugging?: boolean }): string | null {
  if (!options.packaged) return null
  if (options.noSandbox) {
    const remedy = options.platform === 'linux'
      ? ' On Linux this happens when unprivileged user namespaces are restricted (Ubuntu 23.10 and later restrict them through AppArmor). Allow userns for Varia with an AppArmor profile (see the Linux install notes in README.md) and start it without --no-sandbox.'
      : ''
    return `Varia SQL Manager was started with the Chromium sandbox turned off (--no-sandbox) and will not run without it.${remedy}`
  }
  if (options.remoteDebugging) return 'Varia SQL Manager was started with remote debugging turned on (--remote-debugging-port or --remote-debugging-pipe), which would let another program control it, and will not run with it. Start it without those switches.'
  return null
}
