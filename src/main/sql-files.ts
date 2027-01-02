import { constants } from 'node:fs'
import { access, chmod, lstat, open, readlink, realpath, rm, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join, parse, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { documentKinds, openFileKinds, type DocumentKind, type FileChange, type FileEncoding, type OpenFileKind, type OpenSqlFile, type SaveSqlFile, type SqlFile } from '../shared/contracts'
import { documentMaxChars } from '../shared/files/session'
import { isDeadlockXml } from '../shared/deadlocks/parser'
import { readRegularFile, replaceFile } from './json-file'
import { detectAndDecode, detectEol, encodeText, type DecoderFactory } from './text-encoding'

export const maxSqlFileBytes = documentMaxChars.sql
interface FileKind { readonly title: string; readonly filters: { name: string; extensions: string[] }[]; readonly maxChars: number; readonly maxBytes: number; readonly tooLarge: string }
const valueFile = (title: string, filters: FileKind['filters'], maxChars = documentMaxChars.xml): FileKind => ({ title, filters, maxChars, maxBytes: 16 * 1024 * 1024, tooLarge: 'Files must be smaller than 16 MB.' })
/** Each document kind's save dialog and limits. A value opened from the results is at most 4,194,304 characters formatted. */
export const fileKinds: Readonly<Record<DocumentKind, FileKind>> = {
  sql: { title: 'Save SQL query', filters: [{ name: 'SQL files', extensions: ['sql'] }], maxChars: documentMaxChars.sql, maxBytes: maxSqlFileBytes, tooLarge: 'SQL files must be smaller than 5 MB.' },
  xml: valueFile('Save XML document', [{ name: 'XML files', extensions: ['xml'] }], documentMaxChars.xml),
  json: valueFile('Save JSON document', [{ name: 'JSON files', extensions: ['json'] }], documentMaxChars.json),
  sqlplan: valueFile('Save execution plan', [{ name: 'Execution plans', extensions: ['sqlplan'] }, { name: 'XML files', extensions: ['xml'] }], documentMaxChars.sqlplan),
  xdl: valueFile('Save deadlock graph', [{ name: 'Deadlock graphs', extensions: ['xdl'] }, { name: 'XML files', extensions: ['xml'] }], documentMaxChars.xdl)
}
export const maxDocumentCharacters = Math.max(...Object.values(fileKinds).map(kind => kind.maxChars))

/** Identify a Showplan exported as .xml from its root and namespace. The viewer parses the full document separately. */
function isShowplanXml(text: string): boolean {
  const space = /[ \t\r\n]*/y
  let at = 0
  while (true) {
    space.lastIndex = at
    space.test(text)
    at = space.lastIndex
    const end = text.startsWith('<!--', at) ? '-->' : text.startsWith('<?', at) ? '?>' : undefined
    if (!end) break
    const next = text.indexOf(end, at + 2)
    if (next < 0) return false
    at = next + end.length
  }
  const root = /<(?:([^\s<>/:="'?]+):)?ShowPlanXML(?=[\s/>])/y
  root.lastIndex = at
  const match = root.exec(text)
  if (!match) return false
  const binding = match[1] ? `xmlns:${match[1]}` : 'xmlns'
  const attribute = /[ \t\r\n]+([^\s=\/<>"']+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/y
  attribute.lastIndex = root.lastIndex
  for (let value; (value = attribute.exec(text));) {
    if (value[1] === binding) return (value[2] ?? value[3]) === 'http://schemas.microsoft.com/sqlserver/2004/07/showplan'
  }
  return false
}

/** varia:files-open: optional preferred dialog kind (`sql` default, or `xdl` for deadlock graph entry points). */
export const openFileKindSchema = z.enum(openFileKinds).optional()
/** Builds Electron's Open File dialog options with the active first filter matching `preferredKind` (Windows/GTK select filter[0]). */
export function openDialogOptions(preferredKind: OpenFileKind = 'sql'): {
  readonly title: string
  readonly filters: { name: string; extensions: string[] }[]
  readonly properties: ('openFile' | 'multiSelections')[]
} {
  if (preferredKind === 'xdl') {
    return {
      title: 'Open Deadlock Graph',
      filters: [
        ...fileKinds.xdl.filters,
        { name: 'SQL files', extensions: ['sql'] },
        ...fileKinds.sqlplan.filters.filter(filter => !filter.extensions.includes('xml')),
        { name: 'Text files', extensions: ['txt'] }
      ],
      properties: ['openFile', 'multiSelections']
    }
  }
  return {
    title: 'Open SQL query',
    filters: [
      { name: 'SQL files', extensions: ['sql'] },
      ...fileKinds.sqlplan.filters,
      { name: 'Deadlock graphs', extensions: ['xdl'] },
      { name: 'Text files', extensions: ['txt'] }
    ],
    properties: ['openFile', 'multiSelections']
  }
}
/** varia:files-save: the content's limit depends on the kind (a query by default). */
export const saveFileSchema = z.object({ fileId: z.uuid().optional(), name: z.string().min(1).max(512), content: z.string().max(maxDocumentCharacters), saveAs: z.boolean(), kind: z.enum(documentKinds).optional() }).strict()
  .refine(value => value.content.length <= fileKinds[value.kind ?? 'sql'].maxChars, 'The document is too large to save.')
/** varia:confirm-reload: main names the file from its own registration. */
export const reloadPromptSchema = z.object({ fileId: z.uuid(), dirty: z.boolean(), more: z.boolean() }).strict()
// Windows paths are case-insensitive; one file must map to one registration and one tab.
export const samePath = (left: string, right: string, platform: NodeJS.Platform = process.platform) => platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right

const posix = process.platform !== 'win32'
const readOnlyCodes = new Set(['EACCES', 'EPERM', 'EROFS'])
/** Whether the file at `path` exists and cannot be written: a read-only attribute on Windows, no write permission or a
 *  read-only file system elsewhere. A missing file is not read-only. */
export async function isReadOnly(path: string): Promise<boolean> {
  try { await access(path, constants.W_OK); return false }
  catch (error) { return readOnlyCodes.has((error as NodeJS.ErrnoException).code ?? '') }
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
// A file system that cannot change a file's group (or a user outside the group) leaves the saver's.
const ownershipCodes = new Set(['EPERM', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])

/** What the last read or save saw of a registered file, so a change by another program is noticed, and reported once.
 *  `missing` keeps the last content's hash: a file deleted and then written back unchanged is no change. */
interface Stamp { readonly size: number; readonly mtimeMs: number; readonly sha256: string; readonly missing?: true }
interface FileBaseline { readonly baseSha256?: string }
interface SaveConflict { readonly sha256: string }
interface RegisteredFile extends FileBaseline { readonly file: SqlFile; readonly kind: DocumentKind; identity?: FileIdentity }
interface FileReadOptions {
  /** A recovery must open detached if another buffer has already claimed this file. */
  readonly requireUnowned?: boolean
  readonly reload?: boolean
  readonly kind?: DocumentKind
  /** The version under the restored buffer. An older checkpoint may not know it. */
  readonly restore?: FileBaseline
  /** Resolved targets shared with the other opens of one burst (`SqlFileStore.targets`). */
  readonly targets?: TargetCache
}
/**
 * The write targets one burst of opens has resolved (a session restore, one Open dialog's files), by path: each open
 * compares its file with every registered one, so without it n files cost n² resolutions, seconds at the tab cap on a
 * network or OneDrive folder. Kept only for the burst, so a link retargeted later is seen.
 */
export type TargetCache = Map<string, Promise<FileIdentity>>
/** How a path is compared with another (`identity`): the file a save of it writes, and for a dangling link also the
 *  missing file it leads to, which a save of it would write once that file exists. */
interface FileIdentity { readonly writes: string; readonly leadsTo?: string }
/** Where a save of a path writes (`writeTarget`). `dangling` is set when the target is a link whose target is missing:
 *  the path the link leads to, which nothing may reach by following the link. */
interface WriteTarget { readonly target: string; readonly dangling?: string }
type Comparison = { readonly change?: FileChange['change']; readonly stamp: Stamp } | undefined
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/**
 * Comparisons running at once, counting those a check gave up on that have not settled, and how long one may take: a
 * slow network share counts as unchanged instead of stalling. A comparison that hangs holds one of libuv's four threads
 * (every fs call in main shares them), so at most two can ever be held, and a file whose comparison has not settled is
 * not compared again.
 */
export const fileCheckLimits = { concurrency: 2, timeoutMs: 2000 } as const
/** The largest file any document kind saves: a change check hashes up to this, so a large saved value is not misread. */
const maxStampBytes = Math.max(...Object.values(fileKinds).map(kind => kind.maxBytes))

interface OwnerFacts { readonly mode: number; readonly uid: number }
interface LinkFacts extends OwnerFacts { isSymbolicLink(): boolean }
/** Links a save follows at most, as Linux's own limit (MAXSYMLINKS). */
const maxLinkHops = 40

/**
 * Whether Linux's fs.protected_symlinks would refuse `uid` to follow `link` in `folder`: a world-writable sticky folder
 * (/tmp) where the link belongs neither to the follower nor to the folder's owner. Varia resolves a link before it saves,
 * and writes beside the target, so it must refuse what the kernel would: otherwise another user's link in /tmp would
 * point a save at any file the saver may write.
 */
export function protectedLinkRefused(folder: OwnerFacts, link: OwnerFacts, uid: number): boolean {
  return (folder.mode & 0o1002) === 0o1002 && link.uid !== uid && link.uid !== folder.uid
}

export interface SqlFileStoreOptions {
  /** The ANSI code page's WHATWG label for files that are neither UTF-8 nor UTF-16 (`legacyCodePage`); read when needed. */
  readonly legacyLabel?: () => string
  readonly decoder?: DecoderFactory
  readonly platform?: NodeJS.Platform
  /** The rename that replaces a file; tests watch it. */
  readonly replace?: typeof replaceFile
  /** Opens a temporary sibling file (`wx`); tests simulate create-denied folders (`EACCES`/`EPERM`). */
  readonly openTemp?: (path: string) => Promise<FileHandle>
  /** Resolves symbolic links on Windows, and names the walk's target on POSIX (`identity`); tests make it fail as it does
   *  on some volumes, map one path to another as a link would, or fold case as macOS does. */
  readonly realpath?: (path: string) => Promise<string>
  /** Looks at a path without following a link, and at a link's folder; tests give a link and its folder other owners. */
  readonly lstat?: (path: string) => Promise<LinkFacts>
  readonly folderStat?: (path: string) => Promise<OwnerFacts>
  /** Reads a link's text; tests let a regular file stand in for a link. */
  readonly readlink?: (path: string) => Promise<string>
  /** The saving user's id on POSIX (`process.getuid`); tests stand in for another user. */
  readonly uid?: number
  /** Looks at a registered file for a change check; tests make it slow, as a network share can be. */
  readonly stat?: (path: string) => Promise<{ isFile(): boolean; size: number; mtimeMs: number }>
}
export interface SaveOptions {
  /** Overrides the file's own encoding: Save files with a specific encoding, or a legacy file the user agreed to convert. */
  readonly encoding?: Exclude<FileEncoding, 'legacy'>
  /** Overwrite in Save of Read-Only File: a read-only file gets write permission just before it is replaced (which clears
   *  Windows' read-only attribute), and its mode back if the save fails. */
  readonly overwriteReadOnly?: boolean
}

/** Paths are granted by native dialogs, never accepted from renderer requests. */
export class SqlFileStore {
  private files = new Map<string, RegisteredFile>()
  private stamps = new Map<string, Stamp>()
  /** Files a check reported changed that were not reloaded since: their next Save asks before replacing that change. */
  private conflicts = new Set<string>()
  /** What each file's last reload replaced, kept while its registration is still the one that reload made, so `keep` can
   *  put it back when the page does not put the text it read in its tab. */
  private reloaded = new Map<string, { readonly before: RegisteredFile; readonly conflict: boolean; readonly stamp?: Stamp; readonly after: RegisteredFile }>()
  /** Change-check comparisons not settled yet, including ones a check stopped waiting for. */
  private comparing = new Map<string, Promise<Comparison>>()
  /** The last registration a read started (`serially`). */
  private registering: Promise<unknown> = Promise.resolve()
  constructor(private readonly options: SqlFileStoreOptions = {}) {}

  /**
   * Reads and registers the file at `path`. A file already registered keeps its id, and keeps what it was last read as:
   * an Open that finds its tab must not hide a change the tab has not seen (`reload` is the read that does show it).
   */
  async read(path: string, { reload = false, requireUnowned = false, kind: requestedKind, restore, targets }: FileReadOptions = {}): Promise<OpenSqlFile> {
    const absolutePath = resolve(path)
    const extension = extname(absolutePath).toLowerCase()
    const inferXml = requestedKind === undefined && extension === '.xml'
    const candidateKind = requestedKind ?? (extension === '.sqlplan' || inferXml ? 'sqlplan' : extension === '.xdl' ? 'xdl' : 'sql')
    const candidateLimits = fileKinds[candidateKind]
    // A FIFO or device is refused without blocking; only a regular file is read, and at most one byte past the limit.
    const bytes = await readRegularFile(absolutePath, candidateLimits.maxBytes)
    if (!bytes) throw new Error(`${basename(absolutePath)} is not a file.`)
    if (bytes.length > candidateLimits.maxBytes) throw new Error(candidateLimits.tooLarge)
    const decoded = detectAndDecode(bytes, this.options.legacyLabel?.() ?? 'windows-1252', this.options.decoder)
    const kind = inferXml ? (isShowplanXml(decoded.text) ? 'sqlplan' : isDeadlockXml(decoded.text) ? 'xdl' : 'sql') : candidateKind
    const limits = fileKinds[kind]
    if (bytes.length > limits.maxBytes) throw new Error(limits.tooLarge)
    if (decoded.text.length > limits.maxChars) throw new Error('The document is too large to open.')
    const { eol, mixed } = detectEol(decoded.text, this.platform)
    const [readOnly, info] = await Promise.all([isReadOnly(absolutePath), stat(absolutePath)])
    // One file keeps one registration, path and name, whatever case or link it is reached through, so the page finds
    // its tab instead of opening a second one that would save over the first.
    const finish = (existing: SqlFile | undefined, identity?: FileIdentity): OpenSqlFile => {
      if (existing && requireUnowned) throw new Error('This file is already open in another query tab.')
      // The tab of a file opened again keeps the text it has, so its Save must keep writing what that text was read as.
      const file: SqlFile = existing && !reload ? existing : {
        id: existing?.id ?? randomUUID(), name: existing?.name ?? basename(absolutePath), path: existing?.path ?? absolutePath, encoding: decoded.encoding,
        ...decoded.codePage ? { codePage: decoded.codePage } : {}, readOnly
      }
      if (!existing || reload || !this.stamps.has(file.id)) {
        const hash = sha256(bytes)
        const existingIdentity = existing ? this.files.get(existing.id)?.identity : undefined
        const resolvedIdentity = identity ?? existingIdentity
        if (!existing || reload) this.files.set(file.id, restore
          ? { file, kind, baseSha256: restore.baseSha256, ...(resolvedIdentity ? { identity: resolvedIdentity } : {}) }
          : { file, kind, baseSha256: hash, ...(resolvedIdentity ? { identity: resolvedIdentity } : {}) })
        this.stamps.set(file.id, { size: info.size, mtimeMs: info.mtimeMs, sha256: hash })
      }
      if (reload) this.conflicts.delete(file.id)
      return { ...file, content: decoded.text, eol, mixedEol: mixed, ...(kind === 'sqlplan' || kind === 'xdl') ? { kind } : {} }
    }
    // A file registered under this very path (every Reload, and an Open of a tab's own path) needs no resolution and
    // registers nothing new, so it does not wait in the queue behind another file's realpath, which a share that has
    // gone offline holds for its whole timeout. Found and finished in one step, so no registration comes between.
    const open = this.literalOwner(absolutePath)
    if (open) return finish(open)
    return this.serially(async () => {
      const burst = targets ?? new Map()
      const owner = await this.owner(absolutePath, undefined, burst)
      const resolved = owner ? undefined : await burst.get(absolutePath)?.catch(() => undefined)
      return finish(owner, resolved)
    })
  }
  /** Runs `task` once every registration started before it has settled: concurrent opens (one Open dialog's files) look
   *  for the owner and register one at a time, or a file and a link to it would both find none and both register. */
  private serially<T>(task: () => Promise<T>): Promise<T> {
    const next = this.registering.then(task)
    this.registering = next.catch(() => {})
    return next
  }

  /**
   * Registers the file at `path` again for a kept query, with its current encoding and stamp. A session restore
   * supplies the saved buffer's baseline separately. If the file cannot be read or is already open, the query
   * reopens without a file.
   */
  async register(path: string, kind: DocumentKind = 'sql', restore?: FileBaseline, targets: TargetCache = new Map()): Promise<SqlFile | undefined> {
    if (await this.owner(resolve(path), undefined, targets)) return undefined
    try {
      const { id, name, path: registered, encoding, codePage, readOnly } = await this.read(path, { kind, restore, targets, requireUnowned: true })
      return { id, name, path: registered, encoding, ...codePage ? { codePage } : {}, readOnly }
    } catch { return undefined }
  }

  private registered(fileId: string): RegisteredFile {
    const entry = this.files.get(fileId)
    if (!entry) throw new Error('This SQL file is no longer open. Use Save As to select a file.')
    return entry
  }
  get(fileId: string): SqlFile { return this.registered(fileId).file }

  /** The restore read already hashed the bytes. Keep the old baseline for Save's overwrite check. */
  changedAtRestore(fileId: string): boolean {
    const baseline = this.files.get(fileId)?.baseSha256, stamp = this.stamps.get(fileId)
    return !!baseline && !!stamp && stamp.sha256 !== baseline
  }

  /** The disk version underlying the editor buffer. Change checks can observe new bytes without accepting them. */
  sessionFile(fileId: string): { path: string; fileSha256?: string } | undefined {
    const entry = this.files.get(fileId)
    if (entry) return { path: entry.file.path, fileSha256: entry.baseSha256 }
  }

  /** Recovering over a reopened tab must keep the disk version the recovered text was based on. */
  resumeRecovery(fileId: string, path: string, kind: DocumentKind, baseSha256?: string): SqlFile | undefined {
    const entry = this.files.get(fileId)
    if (!entry || entry.kind !== kind || entry.file.path !== path) return undefined
    this.files.set(fileId, { ...entry, baseSha256 })
    return entry.file
  }

  /** Whether the registered file cannot be written now: its attribute may have changed since it was read. */
  async readOnly(fileId: string): Promise<boolean> {
    const { target, dangling } = await this.writeTarget(this.get(fileId).path)
    // A dangling link is replaced as a new file is (`save`): access would follow it to whatever it names by now.
    return dangling === undefined && isReadOnly(target)
  }

  /**
   * Writes `content` to a temporary file beside the real target (a symbolic link's target, so the link survives), with
   * the existing file's permissions and group on POSIX, then replaces the target with it: a failed save leaves the file
   * as it was. Falls back to an in-place write only for an existing regular writable file with extra hard links
   * (`nlink > 1`) or when temp-file creation fails with `EACCES`/`EPERM`. A read-only target is refused without
   * `overwriteReadOnly`, since POSIX's rename would replace it regardless.
   */
  async save(content: string, fileId?: string, selectedPath?: string, kind: DocumentKind = 'sql', options: SaveOptions = {}): Promise<SqlFile> {
    const existing = fileId ? this.files.get(fileId)?.file : undefined
    if (fileId && !existing) throw new Error('Unknown SQL file.')
    if (!selectedPath && !existing) throw new Error('Select a file using Save As first.')
    const path = resolve(selectedPath ?? existing!.path)
    // Resolve `path` fresh once for both owner conflict detection and the actual write target, while reusing cached
    // canonical identities for other already-registered tabs so Ctrl+S stays O(1) in syscalls regardless of tab count.
    let targetOutcome: { ok: true; value: WriteTarget } | { ok: false; error: unknown } | undefined
    const resolveSaveTarget = async (): Promise<{ ok: true; value: WriteTarget } | { ok: false; error: unknown }> => {
      return targetOutcome ??= await this.writeTarget(path).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
    }
    const saveIdentity = async (): Promise<FileIdentity> => {
      const outcome = await resolveSaveTarget()
      if (!outcome.ok) return { writes: path }
      return this.identityFromTarget(outcome.value)
    }
    const ownerTargets: TargetCache = new Map()
    const owner = await this.owner(path, existing?.id, ownerTargets, { useCached: true, pathIdentity: saveIdentity })
    if (owner) throw new Error(`${owner.name} is open in another query tab. Close that tab before saving over it.`)
    const encoding = options.encoding ?? existing?.encoding ?? 'utf8'
    if (encoding === 'legacy') throw new Error(`${existing?.name ?? basename(path)} was read as ${existing?.codePage ?? 'ANSI'}, which Varia SQL Manager does not write. Save it as Unicode.`)
    const bytes = encodeText(content, encoding)
    if (bytes.length > fileKinds[kind].maxBytes) throw new Error(fileKinds[kind].tooLarge)
    const outcome = await resolveSaveTarget()
    if (!outcome.ok) throw outcome.error
    const { target, dangling } = outcome.value
    let current: { mode: number; uid: number; gid: number; nlink: number; dev: bigint; ino: bigint } | undefined
    // A dangling link is a new file: stat, access and chmod would each follow it again, to a file that may have appeared
    // since the walk and that the walk never checked. With no `current`, nothing below looks through the link.
    if (dangling === undefined) try {
      const info = await stat(target, { bigint: true })
      if (!info.isFile()) throw new Error(`${basename(path)} is not a file.`)
      current = { mode: Number(info.mode) & 0o7777, uid: Number(info.uid), gid: Number(info.gid), nlink: Number(info.nlink), dev: info.dev, ino: info.ino }
    } catch (error) { if (!missing(error)) throw error }
    let restore: number | undefined
    if (current && await isReadOnly(target)) {
      if (!options.overwriteReadOnly) throw new Error(`${basename(path)} is read-only.`)
      restore = current.mode
      current.mode |= 0o200
      await chmod(target, current.mode)
    }
    const temporaryPath = join(dirname(target), `.varia-${randomUUID()}.tmp`)
    let temporaryCreated = false
    let replaced = false
    try {
      if (current && current.nlink > 1) {
        // Preserve hard links and inode for existing multi-link files instead of unlinking via rename.
        await this.writeInPlace(target, bytes, current)
        replaced = true
      } else {
        const openTemp = this.options.openTemp ?? ((filePath: string) => open(filePath, 'wx'))
        let temporaryFile: FileHandle | undefined
        try {
          temporaryFile = await openTemp(temporaryPath)
          temporaryCreated = true
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          // Fallback only for an existing writable regular file when creating a sibling temp file is denied; never create new files in-place.
          if (current && (code === 'EACCES' || code === 'EPERM')) {
            await this.writeInPlace(target, bytes, current)
            replaced = true
          } else throw error
        }
        if (temporaryFile) {
          try {
            await temporaryFile.writeFile(bytes)
            if (posix && current) {
              // The new file is the saver's: a group-shared file keeps its group, and root keeps the owner too. Before chmod,
              // since a change of owner clears set-user-ID and set-group-ID.
              await temporaryFile.chown(process.getuid?.() === 0 ? current.uid : -1, current.gid).catch((error: NodeJS.ErrnoException) => { if (!ownershipCodes.has(error.code ?? '')) throw error })
              // A 0600 file must not become 0644 (the umask's default) when it is replaced.
              await temporaryFile.chmod(current.mode)
            }
            await temporaryFile.sync()
          } finally { await temporaryFile.close() }
          // Retries Windows' brief holds (antivirus, indexer, OneDrive) instead of failing the save.
          await (this.options.replace ?? replaceFile)(temporaryPath, target)
          replaced = true
        }
      }
    } finally {
      if (temporaryCreated && !replaced) await rm(temporaryPath, { force: true })
      if (!replaced && restore !== undefined) await chmod(target, restore).catch(() => {})
    }
    const file: SqlFile = { id: existing?.id ?? randomUUID(), name: basename(path), path, encoding, readOnly: false }
    const hash = sha256(bytes)
    // Replacing a dangling symlink produces a regular file with no `leadsTo`, and creating a new file on macOS gives it
    // its real on-disk casing rather than the pre-write lowercased missing identity.
    const savedIdentity = dangling !== undefined || (!current && this.platform === 'darwin')
      ? { writes: this.walkingUid === undefined ? target : await this.named(target).catch(() => target) }
      : await ownerTargets.get(path)?.catch(() => undefined) ?? await this.identityFromTarget({ target, dangling }).catch(() => undefined)
    this.files.set(file.id, { file, kind, baseSha256: hash, ...(savedIdentity ? { identity: savedIdentity } : {}) })
    const info = await (dangling === undefined ? stat : lstat)(target)
    this.stamps.set(file.id, { size: info.size, mtimeMs: info.mtimeMs, sha256: hash })
    this.conflicts.delete(file.id)
    return file
  }

  /**
   * Targeted in-place write for an existing regular writable file (`nlink > 1` or create-denied folder). Opens without
   * `O_CREAT` so it can never silently create a new file, and verifies on the handle that the target is still the same
   * regular file before writing and truncating.
   */
  private async writeInPlace(target: string, bytes: Uint8Array, expected: { readonly dev: bigint; readonly ino: bigint }): Promise<void> {
    const flags = constants.O_WRONLY | (posix ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0)
    const file = await open(target, flags)
    try {
      const info = await file.stat({ bigint: true })
      if (!info.isFile()) throw new Error(`${basename(target)} is not a file.`)
      if (info.dev !== expected.dev || info.ino !== expected.ino) throw new Error('The file changed before it could be saved.')
      await file.writeFile(bytes)
      await file.truncate(bytes.length)
      await file.sync()
    } finally { await file.close() }
  }

  /** Reads a registered file again (Yes in File changed), keeping its id; what it sees becomes the file's stamp. */
  async reload(fileId: string): Promise<OpenSqlFile> {
    const before = this.registered(fileId), conflict = this.conflicts.has(fileId), stamp = this.stamps.get(fileId), { file, kind } = before
    this.reloaded.delete(fileId)
    const opened = await this.read(file.path, { kind, reload: true })
    if (opened.id !== fileId) throw new Error('This SQL file is no longer open. Use Save As to select a file.')
    const after = this.files.get(fileId)
    if (after) this.reloaded.set(fileId, { before, conflict, stamp, after })
    return opened
  }

  /**
   * No after a reload read the file (the user typed while it was read and then kept that text): the file is registered
   * as it was before that read, so its next Save asks before replacing the change, as after any No. Nothing happens once
   * a save, another reload or a release has replaced what that reload registered.
   */
  keep(fileId: string): void {
    const reloaded = this.reloaded.get(fileId)
    this.reloaded.delete(fileId)
    if (!reloaded || this.files.get(fileId) !== reloaded.after) return
    this.files.set(fileId, reloaded.before)
    if (reloaded.conflict) this.conflicts.add(fileId)
    // What the last check saw, so a change made since (before or during the read) is still reported by the next one.
    if (reloaded.stamp) this.stamps.set(fileId, reloaded.stamp)
  }

  /**
   * The registered files another program changed or deleted since they were last read, saved or checked, each reported
   * once: the stamp moves as the change is reported. Only different content counts (a touched file is no change), and
   * a file that cannot be read in time counts as unchanged and is checked again next time.
   */
  async check(limits: { concurrency: number; timeoutMs: number } = fileCheckLimits): Promise<FileChange[]> {
    // A file still being compared (its share has not answered) counts as unchanged; it is compared once that settles.
    const ids = [...this.files.keys()].filter(id => !this.comparing.has(id)), found = new Map<string, FileChange['change']>()
    let next = 0
    const worker = async () => {
      // Past the limit, the rest count as unchanged until a later check, rather than queue behind a hung call.
      while (next < ids.length && this.comparing.size < limits.concurrency) {
        const id = ids[next++]
        const comparing = this.compare(id).catch(() => undefined).finally(() => { if (this.comparing.get(id) === comparing) this.comparing.delete(id) })
        this.comparing.set(id, comparing)
        let timer: NodeJS.Timeout | undefined
        const late = new Promise<undefined>(resolve => { timer = setTimeout(resolve, limits.timeoutMs, undefined) })
        const result = await Promise.race([comparing, late])
        clearTimeout(timer)
        // A comparison that finishes after its time is dropped with its stamp, so the change is reported next time.
        if (!result || !this.files.has(id)) continue
        this.stamps.set(id, result.stamp)
        if (result.change) found.set(id, result.change)
        if (result.change === 'modified') this.conflicts.add(id)
        // A deleted file has nothing left to replace: Save writes it again without asking.
        else if (result.change === 'deleted') this.conflicts.delete(id)
      }
    }
    await Promise.all(Array.from({ length: Math.min(Math.max(0, limits.concurrency - this.comparing.size), ids.length) }, worker))
    return ids.flatMap(fileId => { const change = found.get(fileId); return change ? [{ fileId, change }] : [] })
  }

  /** Whether another program changed the registered file's content since it was last read or saved (a change a check
   *  reported and the user did not reload counts): Save asks before replacing that. A deleted file is no change here,
   *  since Save writes it again. */
  async changedOnDisk(fileId: string): Promise<boolean> {
    return (await this.saveConflict(fileId)) !== undefined
  }

  /** The disk version that Save would replace, if it differs from the version the buffer was based on. */
  async saveConflict(fileId: string): Promise<SaveConflict | undefined> {
    const { baseSha256 } = this.registered(fileId)
    // A sync or copy can preserve the size and timestamp. Verify the bytes immediately before offering to replace them.
    // A file that cannot be read now (an antivirus or sync hold) is judged by what was last seen, rather than reported
    // as modified outside: the write that follows reports a lasting failure itself.
    const comparison = await this.compare(fileId, true).catch(() => undefined)
    const stamp = comparison?.stamp ?? this.stamps.get(fileId)
    if (stamp && !stamp.missing && (this.conflicts.has(fileId) || stamp.sha256 !== baseSha256)) return { sha256: stamp.sha256 }
  }

  /** How the file differs from its stamp, and the stamp that records what was seen; undefined when it cannot tell. */
  private async compare(fileId: string, verifyContents = false): Promise<Comparison> {
    const file = this.files.get(fileId)?.file, stamp = this.stamps.get(fileId)
    if (!file || !stamp) return undefined
    let info
    try { info = await (this.options.stat ?? stat)(file.path) }
    catch (error) {
      if (!missing(error)) return undefined
      if (stamp.missing) return verifyContents ? { stamp } : undefined
      return { change: 'deleted', stamp: { ...stamp, missing: true } }
    }
    if (!info.isFile()) return undefined
    if (!verifyContents && !stamp.missing && info.size === stamp.size && info.mtimeMs === stamp.mtimeMs) return undefined
    // Hashed up to the largest file a save writes: a 6 MB XML document touched by another program is no change.
    const bytes = await readRegularFile(file.path, maxStampBytes)
    if (!bytes) return undefined
    const seen: Stamp = { size: info.size, mtimeMs: info.mtimeMs, sha256: sha256(bytes) }
    return seen.sha256 === stamp.sha256 ? { stamp: seen } : { change: 'modified', stamp: seen }
  }

  /** A cache for one burst of opens: pass it to each `read` or `register` of the burst, then drop it. */
  targets(): TargetCache { return new Map() }
  release(fileId: string): void { this.files.delete(fileId); this.stamps.delete(fileId); this.conflicts.delete(fileId); this.reloaded.delete(fileId) }
  clear(): void { this.files.clear(); this.stamps.clear(); this.conflicts.clear(); this.reloaded.clear() }
  private get platform(): NodeJS.Platform { return this.options.platform ?? process.platform }
  /**
   * Where a save writes: a symbolic link's target, so the link stays a link; the path itself for a new file. On POSIX the
   * path is resolved here (`resolveCheckingLinks`) rather than by realpath, which follows links through readlink and so
   * escapes the kernel's fs.protected_symlinks rule.
   */
  private async writeTarget(path: string): Promise<WriteTarget> {
    const uid = this.walkingUid
    if (uid !== undefined) return this.resolveCheckingLinks(path, uid)
    try { return { target: await (this.options.realpath ?? realpath)(path) } }
    catch (error) {
      if (missing(error)) return { target: path }
      // Windows' realpath fails on some volumes (RAM disks, some virtual drives); only a link needs resolving.
      if (!(await lstat(path)).isSymbolicLink()) return { target: path }
      throw error
    }
  }
  /** The saving user's id where `resolveCheckingLinks` resolves paths (POSIX), undefined where realpath does (Windows). */
  private get walkingUid(): number | undefined {
    return this.platform === 'win32' ? undefined : this.options.uid ?? process.getuid?.()
  }
  /**
   * Resolves `path` component by component as realpath does, but refuses every link, at any component, that Linux's
   * fs.protected_symlinks would not let `uid` follow (`protectedLinkRefused`, judged against the real folder holding the
   * link). It fails closed: a component it cannot look at is an error, unless it is missing, when it and the rest of the
   * path are a new file. Its result is the write target, so no unchecked resolution runs after the check.
   * A dangling link at the end of the path (its target, or a folder on the way to it, is missing) is itself the target,
   * as it was when realpath failed on it: Save replaces the link with the file rather than create its target's file, or
   * fail on its target's missing folder. That target is the one result that still is a link, so it comes with `dangling`
   * (the missing path it leads to) and its callers must not follow it: they treat it as a new file.
   */
  private async resolveCheckingLinks(path: string, uid: number): Promise<WriteTarget> {
    const lookAt = this.options.lstat ?? lstat
    const linkText = this.options.readlink ?? ((link: string) => readlink(link))
    const parts = (text: string) => text.split(sep).filter(part => part !== '' && part !== '.')
    const absolute = resolve(path)
    let resolved = parse(absolute).root
    let rest = parts(absolute.slice(resolved.length))
    let hops = 0
    // The first link followed as the path's last component: everything resolved after it is that link's target.
    let finalLink: string | undefined
    while (rest.length > 0) {
      const part = rest.shift() as string
      if (part === '..') { resolved = dirname(resolved); continue }
      const candidate = join(resolved, part)
      let facts: LinkFacts
      try { facts = await lookAt(candidate) }
      catch (error) {
        if (!missing(error)) throw error
        const reached = join(candidate, ...rest)
        return finalLink === undefined ? { target: reached } : { target: finalLink, dangling: reached }
      }
      if (!facts.isSymbolicLink()) { resolved = candidate; continue }
      if (rest.length === 0) finalLink ??= candidate
      if (++hops > maxLinkHops) throw new Error(`${basename(path)} goes through too many symbolic links.`)
      if (protectedLinkRefused(await (this.options.folderStat ?? stat)(resolved), facts, uid)) {
        throw new Error(`${basename(path)} goes through a symbolic link another user made in a shared folder. Varia SQL Manager does not save through it; use Save As to choose another file.`)
      }
      const target = await linkText(candidate)
      const root = parse(target).root
      if (root !== '') resolved = root
      rest = [...parts(target.slice(root.length)), ...rest]
    }
    return { target: resolved }
  }
  /**
   * The names that identify the file at `path`, so two spellings of one file compare equal: its write target, and on
   * POSIX that target's realpath. The walk keeps the caller's case, but macOS's realpath gives each name its case on
   * disk, so on a case-insensitive volume /Users/u/Q/Report.sql and /Users/u/q/report.sql are one file, as they were
   * before the walk replaced realpath. realpath runs only after the walk, which has refused any link the kernel would,
   * and only names the file for this comparison: the save still writes the walk's target. A dangling link is named
   * without being followed, and also by the missing file it leads to (`leadsTo`): once another tab creates that file,
   * the link's own Save would write it too.
   */
  private async identityFromTarget({ target, dangling }: WriteTarget): Promise<FileIdentity> {
    if (this.walkingUid === undefined) return { writes: target }
    if (dangling === undefined) return { writes: await this.named(target) }
    return { writes: await this.named(target, true), leadsTo: await this.named(dangling) }
  }
  private async identity(path: string): Promise<FileIdentity> {
    return this.identityFromTarget(await this.writeTarget(path))
  }
  /**
   * `path` as realpath spells it. A path realpath cannot resolve (a missing file, or with `asMissing` a dangling link,
   * which must not be followed) is its deepest folder realpath can resolve plus the rest of its components, so two
   * spellings of one missing file still compare equal: through a link at a folder, or in another case where the volume
   * folds case. Only macOS's realpath gives a name its case on disk, so only there can a volume be seen to fold case:
   * it does when realpath gives the folder's other case the same spelling, and then the missing components compare in
   * lower case. Elsewhere a link named as the folder's other case would pass for folding.
   */
  private async named(path: string, asMissing = false): Promise<string> {
    const real = this.options.realpath ?? realpath
    if (!asMissing) try { return await real(path) } catch { /* named by its folder below */ }
    const rest: string[] = []
    for (let folder = path, parent = dirname(folder); parent !== folder; folder = parent, parent = dirname(folder)) {
      rest.unshift(basename(folder))
      let base: string
      try { base = await real(parent) } catch { continue }
      const otherCase = base.toLowerCase() !== base ? base.toLowerCase() : base.toUpperCase()
      // A folder without a letter in its path cannot be asked: macOS's volumes fold case unless formatted not to.
      const folds = this.platform === 'darwin' && (otherCase === base || await real(otherCase).then(found => found === base, () => false))
      return join(base, ...folds ? rest.map(part => part.toLowerCase()) : rest)
    }
    return path
  }
  /** The registration, other than `except`, at exactly `path` (in any case on Windows): found without resolving anything. */
  private literalOwner(path: string, except?: string): SqlFile | undefined {
    for (const { file } of this.files.values()) if (file.id !== except && samePath(file.path, path, this.platform)) return file
    return undefined
  }
  /**
   * The registration, other than `except`, of the file at `path`: the same path (in any case on Windows), or the file a
   * save of `path` would write, reached through a symbolic link or, on a case-insensitive macOS volume, in another case
   * (`identity`). A registered dangling link also owns the missing file it leads to.
   */
  private async owner(path: string, except: string | undefined, targets: TargetCache, options?: { readonly useCached?: boolean; readonly pathIdentity?: () => Promise<FileIdentity> }): Promise<SqlFile | undefined> {
    const others = [...this.files.values()].filter(entry => entry.file.id !== except)
    const literal = this.literalOwner(path, except)
    if (literal || !others.length) return literal
    // A file this burst registers is cached under its own path, so the next open does not resolve it again.
    const resolved = (candidate: string, custom?: () => Promise<FileIdentity>) => {
      let target = targets.get(candidate)
      if (!target) targets.set(candidate, target = (custom ? custom() : this.identity(candidate)).catch(() => ({ writes: candidate })))
      return target
    }
    const { writes } = await resolved(path, options?.pathIdentity)
    for (const entry of others) {
      let other = options?.useCached && entry.identity
        ? entry.identity
        : await resolved(entry.file.path).then(identity => {
          if (this.files.get(entry.file.id) === entry) entry.identity = identity
          return identity
        })
      // On macOS, a cached identity taken while the file existed preserves on-disk case, while a missing target on a
      // case-folding volume is lowercased by `named()`. Re-resolve only on a case-only near-miss.
      if (options?.useCached && this.platform === 'darwin'
        && !samePath(other.writes, writes, this.platform)
        && (other.writes.toLowerCase() === writes.toLowerCase() || (other.leadsTo !== undefined && other.leadsTo.toLowerCase() === writes.toLowerCase()))) {
        other = await resolved(entry.file.path)
        if (this.files.get(entry.file.id) === entry) entry.identity = other
      }
      if (samePath(other.writes, writes, this.platform) || (other.leadsTo !== undefined && samePath(other.leadsTo, writes, this.platform))) return entry.file
    }
    return undefined
  }
}

/** The questions a save may ask, as main's native dialogs. */
export interface SavePrompts {
  /** Save of Read-Only File, for the registered file at `path`. */
  readOnly(path: string): Promise<'saveAs' | 'overwrite' | 'cancel'>
  /** File changed: another program changed the registered file since it was read; true saves over that change. */
  changed(path: string): Promise<boolean>
  /** Save as Unicode, for a file read in the ANSI code page. */
  unicode(name: string, codePage: string): Promise<boolean>
  /** The Save dialog, at the registered file's path (undefined for a document never saved); undefined when cancelled. */
  saveDialog(registeredPath: string | undefined): Promise<string | undefined>
}

/**
 * varia:files-save once validated: Save of Read-Only File, File changed (while `detectChanges`, Tools › Options' Detect
 * when file is changed outside the environment), Save as Unicode and the Save dialog. Changes during confirmation are
 * checked again before writing. A Cancel writes and changes nothing, so Overwrite's write permission waits for the save itself.
 * `specificEncoding` is Save files with a specific encoding's Save encoding while that is on: every file is converted
 * without asking, a legacy one too.
 */
export async function saveDocument(files: SqlFileStore, request: SaveSqlFile, specificEncoding: SaveOptions['encoding'], prompts: SavePrompts, detectChanges = false): Promise<SqlFile | null> {
  let saveAs = !request.fileId || request.saveAs, overwriteReadOnly = false
  if (!saveAs && request.fileId && await files.readOnly(request.fileId)) {
    const answer = await prompts.readOnly(files.get(request.fileId).path)
    if (answer === 'cancel') return null
    if (answer === 'saveAs') saveAs = true
    else overwriteReadOnly = true
  }
  const checkedFile = !saveAs && detectChanges ? request.fileId : undefined
  let accepted: string | undefined
  // A confirmation covers the version the user was asked about. An external write while a dialog is open needs its own.
  const confirmChanges = async (): Promise<boolean> => {
    if (!checkedFile) return true
    let conflict = await files.saveConflict(checkedFile)
    while (conflict && conflict.sha256 !== accepted) {
      if (!await prompts.changed(files.get(checkedFile).path)) return false
      accepted = conflict.sha256
      conflict = await files.saveConflict(checkedFile)
    }
    return true
  }
  if (!await confirmChanges()) return null
  const registered = request.fileId ? files.get(request.fileId) : undefined
  let encoding = specificEncoding
  if (!encoding && registered?.encoding === 'legacy') {
    if (!await prompts.unicode(registered.name, registered.codePage ?? 'ANSI') || !await confirmChanges()) return null
    encoding = 'utf8bom'
  }
  let selectedPath: string | undefined
  if (saveAs) {
    selectedPath = await prompts.saveDialog(registered?.path)
    if (!selectedPath) return null
  }
  return files.save(request.content, request.fileId, selectedPath, request.kind, { ...encoding ? { encoding } : {}, ...overwriteReadOnly ? { overwriteReadOnly } : {} })
}

const saveErrnoMessages: Partial<Record<string, string>> = {
  EACCES: 'Could not save the file: access was denied.',
  EPERM: 'Could not save the file: access was denied.',
  EBUSY: 'Could not save the file: the file is open in another program.',
  ENOSPC: 'Could not save the file: the disk is full.',
  EROFS: 'Could not save the file: the drive or folder is read-only.',
  ENOENT: 'Could not save the file: the folder no longer exists.',
  EISDIR: 'Could not save the file: the target is a folder.'
}

/**
 * Why a file did not save, in a clean user-facing sentence without leaking raw Node errno text or internal
 * `.varia-*.tmp` paths, while keeping Varia's own validation sentences intact.
 */
export function saveFileError(error: unknown, fallback = 'The file could not be saved.'): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string') return saveErrnoMessages[code] ?? fallback
  if (error instanceof Error && error.message && !/\.varia-[0-9a-f-]{36}\.tmp/i.test(error.message)) return error.message
  return fallback
}
