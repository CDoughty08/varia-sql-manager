import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open), stat: vi.fn(actual.stat) }
})

import { ConnectionStore } from '../src/main/connection-store'
import { BigQueryConnectionStore } from '../src/main/bigquery-connection-store'
import { BigQueryKeyFiles } from '../src/main/bigquery-credentials'
import { connectionLibrary } from '../src/main/connection-library'
import { SavedPasswordStore } from '../src/main/saved-passwords'
import { testCipher } from '../src/main/secret-cipher'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  await mkdir('artifacts', { recursive: true })
  const dir = await mkdtemp(join(resolve('artifacts'), 'varia-conn-cache-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementation(actual.open)
  vi.mocked(open).mockClear()
  vi.mocked(stat).mockImplementation(actual.stat)
  vi.mocked(stat).mockClear()
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('connection store stat-validated cache (M36)', () => {
  it('serves unchanged ConnectionStore reads from cache, isolates clones, and invalidates on external edit or deletion', async () => {
    const dir = await tempDir()
    const path = join(dir, 'mssql-connections.json')
    const store = new ConnectionStore(path)
    const openSpy = vi.mocked(open)

    // Missing file is cached so repeated loads do not reopen until created.
    openSpy.mockClear()
    expect((await store.load()).library.profiles).toEqual([])
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect((await store.load()).library.profiles).toEqual([])
    expect(openSpy).toHaveBeenCalledTimes(1)

    // Save refreshes cache directly; subsequent load does not reopen.
    await store.save({ options: { provider: 'sqlserver', server: 'srv1', database: 'master', authentication: 'windows', trustServerCertificate: true }, saved: true })
    openSpy.mockClear()
    const first = await store.load()
    expect(openSpy).not.toHaveBeenCalled()
    expect(first.library.profiles).toHaveLength(1)

    // Mutating the returned object must not poison the cache.
    first.library.profiles[0]!.options.server = 'mutated'
    const second = await store.load()
    expect(openSpy).not.toHaveBeenCalled()
    expect(second.library.profiles[0]!.options.server).toBe('srv1')

    // External modification on disk invalidates the cache via stat fingerprint.
    const external = structuredClone(second.library)
    external.profiles[0]!.options.database = 'SalesAnalytics'
    await writeFile(path, JSON.stringify(external, null, 2))
    openSpy.mockClear()
    const reloaded = await store.load()
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(reloaded.library.profiles[0]!.options.database).toBe('SalesAnalytics')

    // External corruption invalidates cache, quarantines the file, and marks trusted: false.
    await writeFile(path, '{ broken json')
    openSpy.mockClear()
    const quarantined = await store.load()
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(quarantined.trusted).toBe(false)
    expect(quarantined.warning).toBeTruthy()
  })

  it('caches BigQueryConnectionStore across peek/starred/sourceConfirmed, re-remembers keyFiles, and preserves pendingWarning & pathsRefused', async () => {
    const dir = await tempDir()
    const path = join(dir, 'bigquery-connections.json')
    const keyFiles = new BigQueryKeyFiles()
    const keyPath = join(dir, 'service-account.json')
    const keyRef = keyFiles.register(keyPath)
    const store = new BigQueryConnectionStore(path, keyFiles)
    const principal = 'bigquery:user:alice@example.com'
    await store.upsert({ options: { provider: 'bigquery', project: 'proj-alpha', authentication: 'serviceAccountKey', keyFile: keyRef }, saved: true })
    await store.setProjectStarForPrincipal(principal, 'proj-beta', true)
    await store.confirmSource(keyPath, join(dir, 'token.txt'))

    const openSpy = vi.mocked(open)
    openSpy.mockClear()
    // Cached reads perform zero disk opens.
    expect((await store.peek()).library.profiles).toHaveLength(1)
    expect(await store.starredProjectsFor(principal)).toEqual(['proj-beta'])
    expect((await store.loadStarredProjects()).byPrincipal[principal]).toEqual(['proj-beta'])
    expect(await store.sourceConfirmed(keyPath, join(dir, 'token.txt'))).toBe(true)
    expect(openSpy).not.toHaveBeenCalled()

    // Even if keyFiles evicted/forgot a reference, a cached peek() still re-registers it in memory without disk open.
    keyFiles.forget(keyRef)
    expect(keyFiles.path(keyRef)).toBeUndefined()
    await store.peek()
    expect(openSpy).not.toHaveBeenCalled()
    expect(keyFiles.path(keyRef)).toBe(keyPath)

    // External corruption read via peek() records pendingWarning without consuming it until load().
    await writeFile(path, '{ invalid')
    openSpy.mockClear()
    expect((await store.peek()).library.profiles).toEqual([])
    expect(openSpy).toHaveBeenCalledTimes(1)
    const consumed = await store.load()
    expect(consumed.warning).toBeTruthy()
    expect((await store.load()).warning).toBeUndefined()

    // pathsRefused keeps stripped view on cache hits too.
    const refusedKeyFiles = new BigQueryKeyFiles()
    const refusedPath = join(dir, 'refused-bq.json')
    await writeFile(refusedPath, JSON.stringify({
      version: 1,
      profiles: [{ id: '8f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f', options: { provider: 'bigquery', project: 'proj-alpha', authentication: 'serviceAccountKey', keyFile: keyRef }, favorite: false, keyPath }],
      confirmedSources: [{ keyPath, source: join(dir, 'token.txt') }]
    }))
    const refusedStore = new BigQueryConnectionStore(refusedPath, refusedKeyFiles, () => new Date(), { pathsRefused: true })
    expect((await refusedStore.load()).library.profiles[0]?.keyPath).toBeUndefined()
    openSpy.mockClear()
    expect((await refusedStore.load()).library.profiles[0]?.keyPath).toBeUndefined()
    expect(await refusedStore.sourceConfirmed(keyPath, join(dir, 'token.txt'))).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()
    expect(refusedKeyFiles.path(keyRef)).toBeUndefined()
  })

  it('avoids double mssql-connections.json reads during connectionLibrary.load() and parallelizes store reads', async () => {
    const dir = await tempDir()
    const sqlPath = join(dir, 'mssql-connections.json')
    const bqPath = join(dir, 'bigquery-connections.json')
    const pwPath = join(dir, 'mssql-saved-passwords.json')
    const seedSql = new ConnectionStore(sqlPath)
    const saved = await seedSql.saveEntry({ options: { provider: 'sqlserver', server: 'srv1', database: 'master', authentication: 'sql', username: 'sa', trustServerCertificate: true }, saved: true })
    const savedPasswords = new SavedPasswordStore(pwPath, testCipher())
    await savedPasswords.set(saved.id, { provider: 'sqlserver', server: 'srv1', database: 'master', authentication: 'sql', username: 'sa', password: 'pw', trustServerCertificate: true })
    await new BigQueryConnectionStore(bqPath, new BigQueryKeyFiles()).upsert({ options: { provider: 'bigquery', project: 'proj-a', authentication: 'gcloud' }, saved: true })

    // Fresh cold stores simulate first Connect dialog open.
    const coldSql = new ConnectionStore(sqlPath)
    const coldBq = new BigQueryConnectionStore(bqPath, new BigQueryKeyFiles())
    const lib = connectionLibrary({ connections: coldSql, savedPasswords, bigQuery: coldBq })
    const openSpy = vi.mocked(open)
    openSpy.mockClear()
    const loaded = await lib.load()
    expect(loaded.library.profiles).toHaveLength(1)
    expect(loaded.savedPasswords).toEqual([saved.id])
    expect(loaded.bigQuery.profiles).toHaveLength(1)
    // mssql-connections.json is opened once (not twice inside savedPasswords.reconcile), plus bigquery-connections.json and mssql-saved-passwords.json.
    const openedPaths = openSpy.mock.calls.map(call => String(call[0]))
    expect(openedPaths.filter(p => p === sqlPath)).toHaveLength(1)
    expect(openedPaths.filter(p => p === bqPath)).toHaveLength(1)

    // Subsequent load reuses both connection store caches (0 opens for SQL or BigQuery connection files).
    openSpy.mockClear()
    await lib.load()
    const secondOpenedPaths = openSpy.mock.calls.map(call => String(call[0]))
    expect(secondOpenedPaths.filter(p => p === sqlPath)).toHaveLength(0)
    expect(secondOpenedPaths.filter(p => p === bqPath)).toHaveLength(0)
  })

  it('never caches stale data when the file is deleted or externally replaced between replaceFile and post-write stat', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const dir = await tempDir()
    const sqlPath = join(dir, 'mssql-connections.json')
    const sqlStore = new ConnectionStore(sqlPath)

    // Case A: File disappears right after replaceFile before post-write stat -> must NOT cache { missing: true } with written profiles.
    const statSpy = vi.mocked(stat)
    let deleteOnce = true
    statSpy.mockImplementation((async (targetPath: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      if (deleteOnce && String(targetPath) === sqlPath) {
        deleteOnce = false
        await rm(sqlPath, { force: true })
      }
      return actual.stat(targetPath, options)
    }) as typeof actual.stat)
    await sqlStore.save({ options: { provider: 'sqlserver', server: 'ephemeral', database: 'master', authentication: 'windows', trustServerCertificate: true }, saved: true })
    statSpy.mockImplementation(actual.stat)
    expect((await sqlStore.load()).library.profiles).toEqual([])

    // Case B: External process atomically replaces the file between replaceFile and post-write stat -> must NOT pair external fingerprint with our stale write.
    const bqPath = join(dir, 'bigquery-connections.json')
    const bqStore = new BigQueryConnectionStore(bqPath, new BigQueryKeyFiles())
    let replaceOnce = true
    const externalPayload = JSON.stringify({
      version: 1,
      profiles: [{
        id: '8f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f',
        options: { provider: 'bigquery', project: 'external-winner', authentication: 'gcloud' },
        favorite: true
      }]
    })
    statSpy.mockImplementation((async (targetPath: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      if (replaceOnce && String(targetPath) === bqPath) {
        replaceOnce = false
        const other = join(dir, 'external-replacement.tmp')
        await writeFile(other, externalPayload)
        await actual.rename(other, bqPath)
      }
      return actual.stat(targetPath, options)
    }) as typeof actual.stat)
    await bqStore.upsert({ options: { provider: 'bigquery', project: 'stale-local', authentication: 'gcloud' }, saved: true })
    statSpy.mockImplementation(actual.stat)
    const afterExternal = await bqStore.load()
    expect(afterExternal.library.profiles.map(p => p.options.project)).toEqual(['external-winner'])
  })

  it('caches unchanged SavedPasswordStore read-only lookups via stat fingerprint and invalidates on external edit or corruption (P4)', async () => {
    const dir = await tempDir()
    const pwPath = join(dir, 'mssql-saved-passwords.json')
    const store = new SavedPasswordStore(pwPath, testCipher())
    const openSpy = vi.mocked(open)
    const opts = { provider: 'sqlserver' as const, server: 'srv1', database: 'master', authentication: 'sql' as const, username: 'sa', password: 'pw', trustServerCertificate: true }
    const profileId = '8f0c2b8e-4d1a-4c3b-9e2f-1a2b3c4d5e6f'

    // Missing file is cached so repeated loads do not reopen until created.
    openSpy.mockClear()
    expect((await store.load()).ids).toEqual([])
    expect(openSpy.mock.calls.filter(c => String(c[0]) === pwPath)).toHaveLength(1)
    expect((await store.load()).ids).toEqual([])
    expect(openSpy.mock.calls.filter(c => String(c[0]) === pwPath)).toHaveLength(1)

    // Save refreshes cache directly; subsequent read-only lookups perform zero disk opens.
    await store.set(profileId, opts)
    const ref = (await store.reference(profileId, opts))!
    expect(ref).toBeDefined()
    openSpy.mockClear()
    expect((await store.load()).ids).toEqual([profileId])
    expect(await store.reference(profileId, opts)).toEqual(ref)
    expect(await store.isRejected(ref, opts)).toBe(false)
    expect(await store.isBindingRejected(opts)).toBe(false)
    expect(await store.getReferenced(ref, opts)).toBe('pw')
    expect(openSpy.mock.calls.filter(c => String(c[0]) === pwPath)).toHaveLength(0)

    // External modification invalidates the cache via stat fingerprint.
    const emptyFile = JSON.stringify({ version: 1, entries: [] }, null, 2) + '\n'
    await writeFile(pwPath, emptyFile)
    openSpy.mockClear()
    expect((await store.load()).ids).toEqual([])
    expect(openSpy.mock.calls.filter(c => String(c[0]) === pwPath)).toHaveLength(1)

    // External corruption invalidates cache and quarantines the file.
    await writeFile(pwPath, '{ invalid json')
    openSpy.mockClear()
    const quarantined = await store.load()
    expect(openSpy.mock.calls.filter(c => String(c[0]) === pwPath)).toHaveLength(1)
    expect(quarantined.warning).toBeTruthy()
  })
})
