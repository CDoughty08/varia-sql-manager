import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ssisRecentLimits, SsisRecentStore } from '../src/main/ssis-recent'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'varia-ssis-recent-')))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('SsisRecentStore', () => {
  it('uses the same Windows path identity before and after target changes reach disk (UI-674)', async () => {
    const store = new SsisRecentStore(join(await tempDir(), 'ssis-recent.json'), { platform: 'win32' })
    const path = 'C:\\repos\\Import.sln'
    const selecting = store.setExecutionTarget(path, 'local-dotnet')
    expect(store.executionTarget(path.toUpperCase())).toBe('local-dotnet')
    await selecting
    const clearing = store.setExecutionTarget(path.toUpperCase(), undefined)
    expect(store.executionTarget(path)).toBeUndefined()
    await clearing
    expect(store.executionTarget(path)).toBeUndefined()
  })

  it('writes atomically, deduplicates case-insensitively on Windows, orders pinned first, and resolves opaque ids', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    let tick = 0
    const now = () => new Date(Date.UTC(2026, 11, 4, 12, 0, tick++))

    const store = new SsisRecentStore(file, { platform: 'win32', now })
    await store.add({ path: 'C:\\repos\\EnterpriseDW\\EnterpriseDW.sln', kind: 'sln', targetSqlVersion: 'SQL 2022', projectCount: 4 })
    await store.add({ path: 'C:\\repos\\Marketing\\Marketing.dtproj', kind: 'dtproj', targetSqlVersion: 'SQL 2025' })
    await store.add({ path: 'C:\\temp\\AdHoc.dtsx', kind: 'dtsx' })

    const items = store.list()
    expect(items.map(item => [item.name, item.kind, item.pinned])).toEqual([
      ['AdHoc.dtsx', 'dtsx', false],
      ['Marketing.dtproj', 'dtproj', false],
      ['EnterpriseDW.sln', 'sln', false]
    ])
    expect(store.pathOf(items[2].id)).toBe('C:\\repos\\EnterpriseDW\\EnterpriseDW.sln')

    // Pin EnterpriseDW.sln and re-open with different casing: pinned flag stays and duplicate collapses.
    await store.setPinned(items[2].id, true)
    await store.add({ path: 'c:\\repos\\enterprisedw\\EnterpriseDW.sln', kind: 'sln', projectCount: 5 })
    const afterPin = store.list()
    expect(afterPin).toHaveLength(3)
    expect(afterPin[0]).toMatchObject({ name: 'EnterpriseDW.sln', pinned: true, projectCount: 5 })

    // Reload from disk in a fresh store: opaque ids are fresh and never persisted.
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(raw.version).toBe(2)
    expect(raw.entries[0]).not.toHaveProperty('id')
    expect(raw.entries[0].favorite).toBe(true)

    const reloaded = new SsisRecentStore(file, { platform: 'win32' })
    await reloaded.load()
    const loadedItems = reloaded.list()
    expect(loadedItems.map(item => item.name)).toEqual(['EnterpriseDW.sln', 'AdHoc.dtsx', 'Marketing.dtproj'])
    expect(loadedItems[0].pinned).toBe(true)
    expect(loadedItems[0].favorite).toBe(true)
    expect(loadedItems[0].id).not.toBe(afterPin[0].id)

    // Clear keeping pinned leaves only favorited entries; remove() protects favorites until unfavorited.
    await reloaded.clear({ keepPinned: true })
    expect(reloaded.list().map(item => item.name)).toEqual(['EnterpriseDW.sln'])
    const pinnedId = reloaded.list()[0].id
    await reloaded.remove(pinnedId)
    expect(reloaded.list().map(item => item.name)).toEqual(['EnterpriseDW.sln'])
    await reloaded.setFavorite(pinnedId, false)
    await reloaded.remove(pinnedId)
    expect(reloaded.list()).toEqual([])
    expect(reloaded.pathOf(pinnedId)).toBeUndefined()
  })

  it('quarantines corrupt JSON and schema-invalid files instead of overwriting them', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    await writeFile(file, '{ not valid json', 'utf8')

    const store = new SsisRecentStore(file)
    await store.load()
    expect(store.list()).toEqual([])

    const filesAfterCorrupt = await readdir(dir)
    expect(filesAfterCorrupt.some(name => name.startsWith('ssis-recent.json.invalid-'))).toBe(true)

    // Schema-invalid file (unknown field / bad kind) is also quarantined.
    await writeFile(file, JSON.stringify({ version: 1, entries: [{ path: '/a.sln', kind: 'bad', openedAt: '2026-12-04T00:00:00.000Z' }] }), 'utf8')
    const store2 = new SsisRecentStore(file)
    await store2.load()
    expect(store2.list()).toEqual([])
    const filesAfterSchema = await readdir(dir)
    expect(filesAfterSchema.filter(name => name.startsWith('ssis-recent.json.invalid-'))).toHaveLength(2)

    // Subsequent add writes a clean new file without losing quarantined files.
    await store2.add({ path: '/repos/demo.slnx', kind: 'slnx' })
    expect(store2.list()).toHaveLength(1)
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    expect(persisted.entries[0].path).toBe('/repos/demo.slnx')
  })

  it('does not overwrite an unreadable path (directory at target)', async () => {
    const dir = await tempDir()
    const target = join(dir, 'ssis-recent.json')
    await mkdir(target)

    const store = new SsisRecentStore(target)
    await store.load()
    await store.add({ path: '/repos/in-memory-only.sln', kind: 'sln' })
    expect(store.list().map(item => item.name)).toEqual(['in-memory-only.sln'])
    // Target directory was not replaced or quarantined.
    expect(await readdir(dir)).toEqual(['ssis-recent.json'])
  })

  it('honors profilePathsRefused(smokeProfile): never reads or writes disk during packaged smoke runs', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    const planted = JSON.stringify({
      version: 1,
      entries: [{ path: '/Users/victim/Documents/secret.sln', kind: 'sln', openedAt: '2026-12-04T00:00:00.000Z' }]
    })
    await writeFile(file, planted, 'utf8')

    const smokeStore = new SsisRecentStore(file, { smokeProfile: '/tmp/varia-smoke-profile' })
    await smokeStore.load()
    expect(smokeStore.list()).toEqual([])

    // Adding during the smoke session keeps it in memory only and leaves the disk file untouched.
    await smokeStore.add({ path: '/tmp/session-only.dtproj', kind: 'dtproj' })
    expect(smokeStore.list().map(item => item.name)).toEqual(['session-only.dtproj'])
    expect(await readFile(file, 'utf8')).toBe(planted)
  })

  it('enforces independent caps for favorites (100) and recents (50) without evicting favorites', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    const store = new SsisRecentStore(file, { platform: 'linux' })
    await store.add({ path: '/repos/pinned.sln', kind: 'sln', favorite: true })
    for (let index = 0; index < ssisRecentLimits.maxRecent + 15; index++) {
      await store.add({ path: `/repos/p${index}.dtproj`, kind: 'dtproj' })
    }
    const items = store.list()
    expect(items).toHaveLength(1 + ssisRecentLimits.maxRecent)
    expect(items[0]).toMatchObject({ name: 'pinned.sln', path: '/repos/pinned.sln', pinned: true, favorite: true })

    // Verify POSIX (darwin) basename does not split on backslashes while win32 does.
    const macStore = new SsisRecentStore(join(dir, 'ssis-recent-mac.json'), { platform: 'darwin' })
    await macStore.add({ path: '/Users/dev/etl/Sales.dtsx', kind: 'dtsx' })
    expect(macStore.list()[0]?.name).toBe('Sales.dtsx')
  })

  it('clamps list(count) for zero/negative bounds and serializes unawaited add + setPinned/remove across Windows case changes', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    const store = new SsisRecentStore(file, { platform: 'win32' })
    await store.add({ path: 'C:\\Repos\\Alpha\\Alpha.sln', kind: 'sln' })
    await store.add({ path: 'C:\\Repos\\Beta\\Beta.dtproj', kind: 'dtproj' })

    expect(store.list(0)).toEqual([])
    expect(store.list(-1)).toEqual([])
    expect(store.list(-50)).toEqual([])
    expect(store.list(1)).toHaveLength(1)

    const alphaId = store.list().find(item => item.name === 'Alpha.sln')!.id
    // Queue an unawaited Windows case-changing re-add immediately followed by setPinned using the existing opaque id.
    const p1 = store.add({ path: 'c:\\repos\\alpha\\Alpha.sln', kind: 'sln' })
    const p2 = store.setPinned(alphaId, true)
    await Promise.all([p1, p2])
    expect(store.list()[0]).toMatchObject({ path: 'c:\\repos\\alpha\\Alpha.sln', pinned: true, favorite: true })

    // Favorited entry is protected from remove(); unfavorite then remove drops it and invalidates its id.
    const p3 = store.add({ path: 'C:\\REPOS\\ALPHA\\Alpha.sln', kind: 'sln' })
    const p4 = store.remove(alphaId)
    await Promise.all([p3, p4])
    expect(store.list().map(item => item.name)).toEqual(['Alpha.sln', 'Beta.dtproj'])

    const p5 = store.setPinned(alphaId, false)
    const p6 = store.remove(alphaId)
    await Promise.all([p5, p6])
    expect(store.list().map(item => item.name)).toEqual(['Beta.dtproj'])
    expect(store.pathOf(alphaId)).toBeUndefined()
  })

  it('auto-migrates version 1 files losslessly to version 2 (pinned -> favorite)', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    await writeFile(file, JSON.stringify({
      version: 1,
      entries: [
        { path: '/repos/Finance.sln', kind: 'sln', openedAt: '2026-12-01T10:00:00.000Z', pinned: true, targetSqlVersion: 'SQL 2022', projectCount: 3 },
        { path: '/repos/AdHoc.dtsx', kind: 'dtsx', openedAt: '2026-12-02T10:00:00.000Z' }
      ]
    }), 'utf8')

    const store = new SsisRecentStore(file, { platform: 'linux' })
    await store.load()
    const items = store.list()
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      path: '/repos/Finance.sln',
      kind: 'sln',
      favorite: true,
      pinned: true,
      targetSqlVersion: 'SQL 2022',
      projectCount: 3
    })
    expect(items[1]).toMatchObject({ path: '/repos/AdHoc.dtsx', favorite: false, pinned: false })

    // Disk file was migrated atomically to version 2 with zero data loss and no quarantined copies.
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(raw.version).toBe(2)
    expect(raw.entries[0].favorite).toBe(true)
    const files = await readdir(dir)
    expect(files.filter(name => name.includes('.invalid-'))).toHaveLength(0)
  })

  it('preserves alias, color, and favorite on reopen, validates alias/color strictly, and supports upsertMetaByPath', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    const store = new SsisRecentStore(file, { platform: 'win32' })

    // Upsert metadata for a solution not yet in the store.
    await store.upsertMetaByPath(
      { path: 'C:\\Repos\\ProdDW\\ProdDW.sln', kind: 'sln', projectCount: 2 },
      { alias: '  Production DW  ', color: '#E06C75', favorite: true }
    )
    expect(store.list()[0]).toMatchObject({
      alias: 'Production DW',
      color: '#e06c75',
      favorite: true,
      pinned: true
    })

    // Reopening with different casing preserves alias, color, and favorite.
    await store.add({ path: 'c:\\repos\\proddw\\ProdDW.sln', kind: 'sln', projectCount: 4 })
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]).toMatchObject({
      alias: 'Production DW',
      color: '#e06c75',
      favorite: true,
      pinned: true,
      projectCount: 4
    })

    // Clear alias and color via null.
    const id = store.list()[0]!.id
    await store.updateMeta(id, { alias: null, color: null })
    expect(store.list()[0]?.alias).toBeUndefined()
    expect(store.list()[0]?.color).toBeUndefined()
    expect(store.list()[0]?.favorite).toBe(true)

    // Invalid color or control-character alias is rejected.
    await expect(store.updateMeta(id, { color: 'red' })).rejects.toThrow()
    await expect(store.updateMeta(id, { color: '#12345' })).rejects.toThrow()
    await expect(store.updateMeta(id, { alias: 'bad\nline' })).rejects.toThrow()
    await expect(store.updateMeta(id, { alias: 'a'.repeat(65) })).rejects.toThrow()
  })

  it('quarantines v2 files with invalid color or oversized alias and supports up to 1 MiB with 100 favorites + 50 recents', async () => {
    const dir = await tempDir()
    const file = join(dir, 'ssis-recent.json')
    await writeFile(file, JSON.stringify({
      version: 2,
      entries: [{ path: '/a.sln', kind: 'sln', openedAt: '2026-12-04T00:00:00.000Z', color: 'not-hex' }]
    }), 'utf8')

    const store = new SsisRecentStore(file, { platform: 'linux' })
    await store.load()
    expect(store.list()).toEqual([])
    expect((await readdir(dir)).some(n => n.startsWith('ssis-recent.json.invalid-'))).toBe(true)

    expect(ssisRecentLimits.fileBytes).toBe(1024 * 1024)
    expect(ssisRecentLimits.maxFavorites).toBe(100)
    expect(ssisRecentLimits.maxRecent).toBe(50)
    expect(ssisRecentLimits.entries).toBe(150)

    // Write 105 favorites + 60 recents: favorites cap at 100, recents cap at 50, total 150.
    const bulkFile = join(dir, 'bulk.json')
    const bulk = new SsisRecentStore(bulkFile, { platform: 'linux' })
    const entries = [
      ...Array.from({ length: 105 }, (_, i) => ({
        path: `/repos/long-favorite-workspace-segment-0123456789/fav-${i}.sln`,
        kind: 'sln' as const,
        openedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        favorite: true,
        alias: `Favorite Solution ${i}`,
        color: '#22c55e'
      })),
      ...Array.from({ length: 60 }, (_, i) => ({
        path: `/repos/long-recent-workspace-segment-0123456789/rec-${i}.dtproj`,
        kind: 'dtproj' as const,
        openedAt: new Date(Date.UTC(2026, 11, 2, 0, i)).toISOString()
      }))
    ]
    await writeFile(bulkFile, JSON.stringify({ version: 2, entries: entries.slice(0, 150) }), 'utf8')
    await bulk.load()
    expect(bulk.list().filter(e => e.favorite)).toHaveLength(100)
    expect(bulk.list().filter(e => !e.favorite)).toHaveLength(45)
    for (let i = 0; i < 15; i++) {
      await bulk.add({ path: `/repos/extra-rec-${i}.dtproj`, kind: 'dtproj' })
    }
    expect(bulk.list().filter(e => e.favorite)).toHaveLength(100)
    expect(bulk.list().filter(e => !e.favorite)).toHaveLength(50)
    expect(bulk.list()).toHaveLength(150)

    // At the 100-favorite cap, favoriting a 101st entry rejects explicitly without silently deleting any entry.
    const recentEntry = bulk.list().find(e => !e.favorite)!
    await expect(bulk.setFavorite(recentEntry.id, true)).rejects.toThrow(/100 favorite/)
    await expect(bulk.updateMeta(recentEntry.id, { favorite: true })).rejects.toThrow(/100 favorite/)
    await expect(bulk.upsertMetaByPath({ path: recentEntry.path, kind: 'dtproj' }, { favorite: true })).rejects.toThrow(/100 favorite/)
    await expect(bulk.upsertMetaByPath({ path: '/repos/brand-new-fav.sln', kind: 'sln' }, { favorite: true })).rejects.toThrow(/100 favorite/)
    expect(bulk.findByPath(recentEntry.path)).toBeDefined()
    expect(bulk.list().filter(e => e.favorite)).toHaveLength(100)

    // Unfavoriting an existing favorite when 50 recents exist moves it to the front rather than silently dropping it.
    const favToUnstar = bulk.list().find(e => e.favorite)!
    await bulk.setFavorite(favToUnstar.id, false)
    const afterUnstar = bulk.findByPath(favToUnstar.path)
    expect(afterUnstar).toBeDefined()
    expect(afterUnstar?.favorite).toBe(false)
    expect(bulk.list().filter(e => e.favorite)).toHaveLength(99)
    expect(bulk.list().filter(e => !e.favorite)).toHaveLength(50)
  })
})
