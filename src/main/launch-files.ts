import { realpath } from 'node:fs/promises'
import { isAbsolute, posix, win32 } from 'node:path'
import { z } from 'zod'
import type { OpenedFiles } from '../shared/contracts'

/** Files opened at once from the command line, a second instance, macOS or a drop; more are refused or dropped. */
export const maxLaunchFiles = 32
const pathSchema = z.string().min(1).max(4096)
/** varia:files-dropped: what the preload read from a trusted drop. Main still requires absolute paths to allowed files. */
export const droppedPathsSchema = z.array(pathSchema).max(maxLaunchFiles)
/** SSIS Studio file extensions handled by the SSIS Studio workspace rather than SQL query tabs. */
export const ssisFileExtensions: ReadonlySet<string> = new Set(['.dtsx', '.ispac', '.dtproj', '.sln', '.slnx'])
/** Allowed file extensions (case-insensitive) for drag-and-drop onto the window; File > Open and CLI are unrestricted. */
export const droppedFileExtensions: ReadonlySet<string> = new Set(['.sql', '.sqlplan', '.xdl', '.xml', '.txt', '.ddl', '.tsql', ...ssisFileExtensions])
/** Classifies an SSIS Studio launch/drop path by extension, or undefined for non-SSIS files. */
export function ssisLaunchKind(filePath: string, platform: NodeJS.Platform = process.platform): 'solution' | 'project' | 'package' | 'ispac' | undefined {
  const pathApi = platform === 'win32' ? win32 : posix
  const ext = pathApi.extname(pathApi.basename(filePath)).toLowerCase()
  if (ext === '.sln' || ext === '.slnx') return 'solution'
  if (ext === '.dtproj') return 'project'
  if (ext === '.dtsx') return 'package'
  if (ext === '.ispac') return 'ispac'
  return undefined
}
export function isSsisFilePath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  return ssisLaunchKind(filePath, platform) !== undefined
}
/** Where a queued file came from: drops pass the extension and sensitive-folder guard; launch args and OS open-file do not. */
export type LaunchSource = 'launch' | 'drop'

export interface DroppedPathPolicy {
  readonly userData: string
  readonly home: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly realpath?: (path: string) => Promise<string>
}

const dropRefusals = {
  notAbsolute: 'The path is not absolute.',
  localPath: 'Only files on a local drive (without alternate data streams) can be opened by drag and drop. Use File > Open instead.',
  dotfile: 'Hidden files (names starting with ".") cannot be opened by drag and drop. Use File > Open instead.',
  extension: 'Only .sql, .sqlplan, .xdl, .xml, .txt, .ddl, .tsql, .sln, .slnx, .dtproj, .dtsx, and .ispac files can be opened by drag and drop. Use File > Open instead.',
  protectedFolder: 'Files inside protected application or credential folders cannot be opened by drag and drop.',
  unverifiable: 'The dropped file could not be verified.'
} as const

/** On Windows, require a plain local drive path (`C:\...` or `C:/...`) without UNC, device/NT prefixes, drive-relative paths, or NTFS ADS. */
function isValidWindowsLocalPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) && !value.slice(2).includes(':')
}

/** Protected roots whose files drag-and-drop always refuses: Varia's userData and standard credential folders. */
export function droppedRefusedRoots(policy: DroppedPathPolicy): string[] {
  const platform = policy.platform ?? process.platform
  const pathApi = platform === 'win32' ? win32 : posix
  const roots: string[] = []
  const add = (candidate: string | undefined) => {
    if (!candidate || !pathApi.isAbsolute(candidate)) return
    const normalized = pathApi.resolve(candidate)
    if (!roots.some(existing => platform === 'win32' || platform === 'darwin' ? existing.toLowerCase() === normalized.toLowerCase() : existing === normalized)) {
      roots.push(normalized)
    }
  }
  add(policy.userData)
  if (policy.home && pathApi.isAbsolute(policy.home)) {
    for (const folder of ['.ssh', '.aws', '.azure', '.gnupg']) add(pathApi.join(policy.home, folder))
    add(pathApi.join(policy.home, '.config', 'gcloud'))
    if (platform === 'win32') {
      const appData = policy.env?.APPDATA || pathApi.join(policy.home, 'AppData', 'Roaming')
      add(pathApi.join(appData, 'gcloud'))
      add(pathApi.join(appData, 'gnupg'))
    }
  }
  add(policy.env?.CLOUDSDK_CONFIG)
  return roots
}

function isInsideRoot(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? win32 : posix
  const normalize = (value: string) => {
    const resolved = pathApi.resolve(value)
    const rootPrefix = pathApi.parse(resolved).root
    let body = resolved.slice(rootPrefix.length)
    if (platform === 'win32') {
      // Win32 strips trailing dots and spaces on path segments, so `.ssh.` and `.ssh ` alias `.ssh`.
      body = body.split(/[\\/]+/).filter(Boolean).map(segment => segment.replace(/[. ]+$/, '')).join(pathApi.sep)
    } else if (body.length > 0) {
      body = body.replace(/\/+$/, '')
    }
    const rebuilt = body ? rootPrefix + body : rootPrefix
    return platform === 'win32' || platform === 'darwin' ? rebuilt.toLowerCase() : rebuilt
  }
  const target = normalize(candidate), base = normalize(root)
  if (target === base) return true
  const prefix = base.endsWith(pathApi.sep) ? base : base + pathApi.sep
  return target.startsWith(prefix)
}

function checkDroppedName(filePath: string, pathApi: typeof posix | typeof win32): void {
  const name = pathApi.basename(filePath)
  if (!name || name.startsWith('.')) throw new Error(dropRefusals.dotfile)
  const extension = pathApi.extname(name).toLowerCase()
  if (!droppedFileExtensions.has(extension)) throw new Error(dropRefusals.extension)
}

/**
 * Validates a drag-and-dropped file path before main reads it: on Windows requires a local drive path (no UNC, device/NT
 * prefixes, drive-relative paths, or NTFS ADS), enforces the extension allowlist and dotfile refusal on both the dropped
 * name and its canonical realpath, and refuses canonical paths inside Varia's userData or standard credential folders.
 * Returns the verified canonical path, or throws a clean user-facing refusal without leaking targets.
 */
export async function validateDroppedPath(rawPath: string, policy: DroppedPathPolicy): Promise<string> {
  const platform = policy.platform ?? process.platform
  const pathApi = platform === 'win32' ? win32 : posix
  const resolveReal = policy.realpath ?? realpath
  if (!rawPath || rawPath.includes('\0') || !pathApi.isAbsolute(rawPath)) throw new Error(dropRefusals.notAbsolute)
  if (platform === 'win32' && !isValidWindowsLocalPath(rawPath)) throw new Error(dropRefusals.localPath)
  checkDroppedName(rawPath, pathApi)
  const roots = droppedRefusedRoots(policy)
  if (roots.some(root => isInsideRoot(rawPath, root, platform))) throw new Error(dropRefusals.protectedFolder)
  let canonical: string
  try { canonical = await resolveReal(rawPath) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') throw error
    throw new Error(dropRefusals.unverifiable)
  }
  if (!canonical || canonical.includes('\0') || !pathApi.isAbsolute(canonical)) throw new Error(dropRefusals.unverifiable)
  if (platform === 'win32' && !isValidWindowsLocalPath(canonical)) throw new Error(dropRefusals.localPath)
  checkDroppedName(canonical, pathApi)
  const rootSpellings: string[] = [...roots]
  for (const root of roots) {
    const resolvedRoot = await resolveReal(root).catch(() => undefined)
    if (resolvedRoot && !rootSpellings.includes(resolvedRoot)) rootSpellings.push(resolvedRoot)
  }
  if (rootSpellings.some(root => isInsideRoot(canonical, root, platform))) throw new Error(dropRefusals.protectedFolder)
  return canonical
}
/** What a second instance hands the first (`requestSingleInstanceLock`'s additional data), which Chromium passes on as
 *  it was, unlike the command line it may reorder. */
export const secondInstanceSchema = z.object({ files: z.array(pathSchema).max(maxLaunchFiles) }).strict()
export type SecondInstanceData = z.infer<typeof secondInstanceSchema>

/** SSMS's command-line switches (ssms.exe -?): those that take the next argument, and those that stand alone. Varia
 *  ignores them for now; connecting from -S and -d is a follow-up. -log takes a file name only when one follows. */
const valued = new Set(['s', 'd', 'u', 'p'])
const flags = new Set(['e', 'g', 'nosplash', 'resetsettings', '?', 'log'])
export interface ArgumentOptions {
  readonly cwd: string
  /** Electron runs an app folder or script (`electron .`): the first argument that is not a switch is the app. */
  readonly defaultApp: boolean
  readonly platform?: NodeJS.Platform
}

/**
 * The files named on a command line: argv[0] (the executable) and, unpackaged, the app path are skipped, and so is every
 * switch: Chromium's and Electron's (`--inspect=0`), and SSMS's with their values (on Windows also written `/S`). The
 * rest resolve against `cwd`, without duplicates, at most 32. Whether each is a file is for the reader to find out.
 */
export function fileArguments(argv: readonly string[], options: ArgumentOptions): string[] {
  const platform = options.platform ?? process.platform
  const path = platform === 'win32' ? win32 : posix
  const files: string[] = []
  let appSkipped = !options.defaultApp
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]
    const ssms = /^[-/]([A-Za-z?]+)$/.exec(argument)?.[1]?.toLowerCase()
    const switchLike = argument.startsWith('-') || (platform === 'win32' && ssms !== undefined && argument.startsWith('/') && (valued.has(ssms) || flags.has(ssms)))
    if (switchLike) {
      if (ssms && valued.has(ssms)) index++
      else if (ssms === 'log' && index + 1 < argv.length && !argv[index + 1].startsWith('-')) index++
      continue
    }
    if (!argument) continue
    if (!appSkipped) { appSkipped = true; continue }
    const absolute = path.resolve(options.cwd, argument)
    if (!files.some(file => platform === 'win32' ? file.toLowerCase() === absolute.toLowerCase() : file === absolute)) files.push(absolute)
    if (files.length === maxLaunchFiles) break
  }
  return files
}

/**
 * Paths waiting for a page that can take them: main adds those from the command line, a second instance, macOS's
 * open-file and drops, and takes them all once the workbench is ready. At most 32 wait; later ones are dropped.
 * A queue made `closed` takes none: every file another program can hand main comes through here, so closing it is how a
 * packaged smoke run on its debugging port opens no launch file (sandbox-guard.ts's `launchFilesRefused`).
 */
export class LaunchQueue {
  private paths: string[] = []
  private readonly dropped = new Set<string>()
  constructor(private readonly closed = false) {}
  add(paths: readonly string[], source: LaunchSource = 'launch'): void {
    if (this.closed) return
    for (const path of paths) {
      if (!isAbsolute(path)) continue
      if (this.paths.includes(path)) {
        // A trusted launch source (CLI, open-file, second-instance) supersedes a drop of the same path.
        if (source === 'launch') this.dropped.delete(path)
        continue
      }
      if (this.paths.length >= maxLaunchFiles) continue
      this.paths.push(path)
      if (source === 'drop') this.dropped.add(path)
    }
  }
  /** Everything waiting, in arrival order; the queue is empty afterwards. */
  take(): string[] { this.dropped.clear(); return this.paths.splice(0) }
  /** Everything waiting, together with the subset that arrived via drag-and-drop. */
  takeBatch(): { paths: string[]; dropped: Set<string> } {
    const dropped = new Set(this.dropped)
    this.dropped.clear()
    return { paths: this.paths.splice(0), dropped }
  }
  get size(): number { return this.paths.length }
}

/** What delivering waiting files needs of main: the page's state, and how files are read and handed to it. */
export interface LaunchDeliveryHost {
  /** Whether a page can take files now (it said it is ready, and the window is there). */
  ready(): boolean
  /** The page's generation, which a reload or crash moves on. */
  generation(): number
  /** Reads the files, reporting each that fails; never rejects. `dropped` names paths that came from drag-and-drop. */
  open(paths: readonly string[], dropped?: ReadonlySet<string>): Promise<OpenedFiles>
  send(opened: OpenedFiles): void
}

/**
 * Opens the files waiting for the page, once it is ready. A page that resets while they are read lost them, so they
 * wait again (keeping each path's source), and go to the next page at once when it became ready meanwhile (it found the queue empty then).
 */
export function deliverLaunchFiles(queue: LaunchQueue, host: LaunchDeliveryHost): void {
  if (!host.ready() || !queue.size) return
  const { paths, dropped } = queue.takeBatch(), generation = host.generation()
  void (dropped.size ? host.open(paths, dropped) : host.open(paths)).then(opened => {
    if (generation === host.generation()) { host.send(opened); return }
    const launchPaths = paths.filter(path => !dropped.has(path))
    const droppedPaths = paths.filter(path => dropped.has(path))
    if (launchPaths.length) queue.add(launchPaths, 'launch')
    if (droppedPaths.length) queue.add(droppedPaths, 'drop')
    deliverLaunchFiles(queue, host)
  })
}

/**
 * Opens each path in turn, at most `maxLaunchFiles`: one that fails is reported as `describe` words it, and the rest
 * still open. `open` answers undefined for a path skipped without a word (a folder).
 */
export async function openEach<T>(paths: readonly string[], open: (path: string) => Promise<T | undefined>, describe: (path: string, error: unknown) => string): Promise<{ files: T[]; errors: string[] }> {
  const files: T[] = [], errors: string[] = []
  for (const path of paths.slice(0, maxLaunchFiles)) {
    try {
      const file = await open(path)
      if (file !== undefined) files.push(file)
    } catch (error) { errors.push(describe(path, error)) }
  }
  return { files, errors }
}
