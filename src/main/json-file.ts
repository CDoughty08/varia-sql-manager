import { constants, type BigIntStats } from 'node:fs'
import { copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Why a file's content was rejected; fixed values, so callers can show them without echoing file content. */
export type JsonInvalidReason = 'size' | 'encoding' | 'json'
export type JsonRead = { kind: 'missing' } | { kind: 'invalid'; tooLarge: boolean; reason?: JsonInvalidReason } | { kind: 'ok'; value: unknown }
export type FileFingerprint =
  | { readonly missing: true }
  | { readonly missing: false; readonly dev: bigint; readonly ino: bigint; readonly size: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint }
export type FingerprintedJsonRead =
  | { kind: 'missing'; fingerprint: FileFingerprint }
  | { kind: 'invalid'; tooLarge: boolean; reason?: JsonInvalidReason }
  | { kind: 'ok'; value: unknown; fingerprint: FileFingerprint }

/** Compares two file stat fingerprints so in-memory caches detect external edits, replacements, and deletions. */
export function sameFingerprint(left: FileFingerprint, right: FileFingerprint): boolean {
  if (left.missing || right.missing) return left.missing === right.missing
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

/** Regular-file stat fingerprint for cache validation, or undefined when the path is non-regular or unreadable. */
export async function fileFingerprint(path: string): Promise<FileFingerprint | undefined> {
  try {
    const info = await stat(path, { bigint: true })
    if (!info.isFile()) return undefined
    return { missing: false, dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true }
    return undefined
  }
}

const posix = process.platform !== 'win32'
export interface RegularFileOptions {
  /** Refuse a symbolic link at the path itself (POSIX); Windows relies on `expect`. */
  followLinks?: boolean
  /** The file an earlier lstat saw: a file replaced since then, or a link it pointed at, is not read. */
  expect?: Pick<BigIntStats, 'dev' | 'ino'>
}

async function readRegularFileInfo(path: string, limit: number, options: RegularFileOptions = {}): Promise<{ bytes: Buffer; fingerprint: FileFingerprint } | undefined> {
  const flags = constants.O_RDONLY | (posix ? constants.O_NONBLOCK | (options.followLinks === false ? constants.O_NOFOLLOW : 0) : 0)
  const file = await open(path, flags)
  try {
    const info = await file.stat({ bigint: true })
    if (!info.isFile() || (options.expect && (info.dev !== options.expect.dev || info.ino !== options.expect.ino))) return undefined
    const capacity = Number(info.size < BigInt(limit) ? info.size : BigInt(limit)) + 1, buffer = Buffer.alloc(capacity)
    let length = 0
    while (length < capacity) {
      const { bytesRead } = await file.read(buffer, length, capacity - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    return {
      bytes: buffer.subarray(0, length),
      fingerprint: { missing: false, dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs }
    }
  } finally { await file.close() }
}

/**
 * Reads at most `limit` + 1 bytes of a regular file, or returns undefined when the path holds anything else. The
 * check runs on the opened handle, and O_NONBLOCK keeps a FIFO swapped in after an earlier check from hanging the read.
 */
export async function readRegularFile(path: string, limit: number, options: RegularFileOptions = {}): Promise<Buffer | undefined> {
  return (await readRegularFileInfo(path, limit, options))?.bytes
}

/**
 * Reads a bounded UTF-8 JSON file along with the opened file's stat fingerprint for cache validation. File-system
 * failures (permissions, locks, a directory at the path) are thrown so callers never overwrite data they could not
 * read; only content problems are reported as `invalid`.
 */
export async function readJsonFileWithFingerprint(path: string, limit: number): Promise<FingerprintedJsonRead> {
  let result: { bytes: Buffer; fingerprint: FileFingerprint } | undefined
  try { result = await readRegularFileInfo(path, limit) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', fingerprint: { missing: true } }
    throw error
  }
  if (!result) throw new Error('Expected a regular file at ' + path + '.')
  if (result.bytes.length > limit) return { kind: 'invalid', tooLarge: true, reason: 'size' }
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes) } catch { return { kind: 'invalid', tooLarge: false, reason: 'encoding' } }
  try { return { kind: 'ok', value: JSON.parse(text), fingerprint: result.fingerprint } }
  catch { return { kind: 'invalid', tooLarge: false, reason: 'json' } }
}

/**
 * Reads a bounded UTF-8 JSON file. File-system failures (permissions, locks, a directory at the path) are thrown so
 * callers never overwrite data they could not read; only content problems are reported as `invalid`.
 */
export async function readJsonFile(path: string, limit: number): Promise<JsonRead> {
  const result = await readJsonFileWithFingerprint(path, limit)
  if (result.kind === 'missing') return { kind: 'missing' }
  if (result.kind === 'ok') return { kind: 'ok', value: result.value }
  return result
}

/** Preserves an unreadable preferences file beside the original before defaults replace it. */
export async function quarantine(path: string): Promise<void> {
  await rename(path, path + '.invalid-' + randomUUID() + '.json')
}

/** Keep the original in place until atomic replacement. Moving it first could allow an old upgrade to replay. */
export async function copyForQuarantine(path: string): Promise<void> {
  await copyFile(path, path + '.invalid-' + randomUUID() + '.json', constants.COPYFILE_EXCL)
}

export interface AtomicWriteOptions {
  /** POSIX permissions of the new file, set on the temporary file before it is synced and renamed into place, so its
   *  content is never readable under the umask's default. Windows uses only its write bits: without them the file is
   *  created read-only. */
  readonly mode?: number
  /** True to let the umask narrow `mode` (no exact chmod): a file taking over a symlink's linked file's bits. */
  readonly umask?: boolean
  /** False to fail (ENOENT) when the folder is missing rather than create it: a file the user chose in a dialog. */
  readonly createFolder?: boolean
}
export async function writeJsonAtomic(path: string, value: unknown, limit: number, tooLarge: string, options: AtomicWriteOptions = {}): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  if (bytes.length > limit) throw new Error(tooLarge)
  await writeBytesAtomicCore(path, bytes, options, false)
}

/** Writes JSON atomically and returns the post-rename stat fingerprint only when it still identifies the file we wrote. */
export async function writeJsonAtomicWithFingerprint(path: string, value: unknown, limit: number, tooLarge: string, options: AtomicWriteOptions = {}): Promise<FileFingerprint | undefined> {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  if (bytes.length > limit) throw new Error(tooLarge)
  return writeBytesAtomicCore(path, bytes, options, true)
}

/** Writes a temporary file beside `path` and renames it over `path`, so a failed write leaves the old file as it was. */
export async function writeBytesAtomic(path: string, bytes: Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  await writeBytesAtomicCore(path, bytes, options, false)
}

async function writeBytesAtomicCore(path: string, bytes: Uint8Array, options: AtomicWriteOptions, verifyFingerprint: boolean): Promise<FileFingerprint | undefined> {
  if (options.createFolder !== false) await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.varia-${randomUUID()}.tmp`)
  let created = false
  let replaced = false
  let before: BigIntStats | undefined
  try {
    const file = await open(temporary, 'wx', options.mode ?? 0o666)
    created = true
    try {
      // Before any content: open's mode is masked by the umask, chmod's is not.
      if (options.mode !== undefined && posix && !options.umask) await file.chmod(options.mode)
      await file.writeFile(bytes)
      await file.sync()
      if (verifyFingerprint) before = await file.stat({ bigint: true })
    } finally { await file.close() }
    // Marked, so a caller can tell a target it could not replace (held open, a folder) from a folder it could not write.
    try { await replaceFile(temporary, path); replaced = true } catch (error) { throw Object.assign(error as object, { replacing: true }) }
  } finally {
    if (created && !replaced) await rm(temporary, { force: true })
  }
  if (!verifyFingerprint || !before) return undefined
  const after = await fileFingerprint(path)
  if (after && !after.missing && after.dev === before.dev && after.ino === before.ino && after.size === before.size && after.mtimeNs === before.mtimeNs) {
    return after
  }
  return undefined
}

const replaceAttempts = 8
/**
 * Windows refuses to replace a file while another process has it open (a reader, an antivirus or indexer scan) and
 * reports EPERM, EACCES, or EBUSY. Those holds are brief, so the rename is retried for about two seconds first.
 */
export async function replaceFile(from: string, to: string, platform: NodeJS.Platform = process.platform, move: typeof rename = rename): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { return await move(from, to) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (platform !== 'win32' || attempt === replaceAttempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      await new Promise(resolve => setTimeout(resolve, Math.min(25 * 2 ** attempt, 500)))
    }
  }
}
