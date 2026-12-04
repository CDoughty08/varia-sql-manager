import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

// The saved Search Objects index's files (docs/object-search.md, Saved index): one SQLite database, index-<n>.db, with its
// -wal and -shm, beside store.lock. Units are the database's rows, so the smoke suites never open it: they look at which
// files are there, how large they are, and their raw bytes, and leave the unit count to the app's own Memory panel.

/** The names the store may leave in its folder. */
export const storeFile = /^(?:index-\d+\.db(?:-wal|-shm)?|store\.lock)$/

/** The folder's files, dot files left out. */
export const storeFiles = async folder => (await readdir(folder).catch(() => [])).filter(file => !file.startsWith('.')).sort()

/** The number of the store's database in `files`, the highest when more than one is there, or undefined. */
export const databaseNumber = files => {
  const numbers = files.map(file => /^index-(\d+)\.db$/.exec(file)?.[1]).filter(Boolean).map(Number)
  return numbers.length ? Math.max(...numbers) : undefined
}

/** The database's files of number `n` that are there: the database, its -wal and its -shm. */
export const databaseFamily = (files, n) => files.filter(file => file === `index-${n}.db` || file === `index-${n}.db-wal` || file === `index-${n}.db-shm`)

/** A look at the store's database: its number and the size and modification time of it and its -wal ('' with no database). */
export async function databaseLook(folder) {
  const n = databaseNumber(await storeFiles(folder))
  if (n === undefined) return ''
  const sizes = await Promise.all([`index-${n}.db`, `index-${n}.db-wal`].map(async file => {
    const info = await stat(join(folder, file)).catch(() => undefined)
    return info ? `${info.size}@${info.mtimeMs}` : '-'
  }))
  return `${n}:${sizes.join(',')}`
}

/** Every byte the database of number `n` and its -wal hold now (where saves land before a checkpoint), and their total size.
 *  The -shm holds only the WAL's index. */
export async function databaseBytes(folder, n) {
  const files = databaseFamily(await storeFiles(folder), n).filter(file => !file.endsWith('-shm'))
  const parts = await Promise.all(files.map(file => readFile(join(folder, file)).catch(() => Buffer.alloc(0))))
  const content = Buffer.concat(parts)
  return { content, bytes: content.length }
}
