import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The key file's atomic write, failing on demand: the rest of json-file is the real one.
const failing = vi.hoisted(() => ({ writes: 0 }))
vi.mock('../src/main/json-file', async original => {
  const real = await original<typeof import('../src/main/json-file')>()
  return {
    ...real,
    writeJsonAtomic: async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (failing.writes > 0) { failing.writes--; throw new Error('disk full') }
      return real.writeJsonAtomic(...args)
    }
  }
})

const { SearchIndexKeyStore, searchIndexKeyFile } = await import('../src/main/search-index-key')
const { testCipher } = await import('../src/main/secret-cipher')

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

describe('the saved search index key, reset with a failed write', () => {
  it('still says the saved indexes were reset when the new key is only written at a later call', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'varia-search-index-key-reset-'))
    directories.push(directory)
    const path = join(directory, searchIndexKeyFile)
    await writeFile(path, JSON.stringify({ version: 1, key: Buffer.from('not what this key store wrote').toString('base64') }))
    const store = new SearchIndexKeyStore(path, testCipher())
    failing.writes = 1
    // The ciphertext is set aside, then the new key's write fails: nothing is answered yet.
    expect(await store.key()).toEqual({ kind: 'unanswered' })
    expect((await readdir(directory)).filter(name => name.startsWith(searchIndexKeyFile + '.invalid-'))).toHaveLength(1)
    // The next call finds no key file and makes the key: the reset is still reported.
    expect(await store.key()).toMatchObject({ kind: 'key', reset: true })
    expect(await store.key()).toMatchObject({ kind: 'key', reset: true })
  })
})
