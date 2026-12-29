import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqlFormattingProfileStore } from '../src/main/sql-formatting-profiles'
import { formatProfileLimits, resolveScopedProfile, type SqlFormatProfile } from '../src/shared/formatting'

const tempDirs: string[] = []
function makeTempFile(name = 'sql-formatting-profiles.json'): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'varia-fmt-profiles-'))
  tempDirs.push(dir)
  return { dir, path: join(dir, name) }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SqlFormattingProfileStore (QOL-07a1)', () => {
  it('performs atomic CRUD, scoped defaults, and persistence across reloads', async () => {
    const { path } = makeTempFile()
    const store = new SqlFormattingProfileStore(path)

    const initial = await store.listState()
    expect(initial.builtInProfiles).toHaveLength(6)
    expect(initial.customProfiles).toEqual([])
    expect(initial.defaults).toEqual({
      global: 'varia-calm',
      dialect: { tsql: null, bigquery: null },
      connections: {}
    })

    const custom: SqlFormatProfile = {
      id: 'analytics-bq',
      name: 'Analytics BigQuery',
      description: '2-space BQ formatting',
      baseVersion: 1,
      extends: 'bigquery-standard',
      overrides: { maxLineWidth: 110, bqPipeIndent: false }
    }
    const afterSave = await store.saveProfile(custom)
    expect(afterSave.customProfiles).toHaveLength(1)
    expect(afterSave.customProfiles[0].id).toBe('analytics-bq')

    await store.setScopedDefault({ scope: 'dialect', dialect: 'bigquery', profileId: 'analytics-bq' })
    await store.setScopedDefault({ scope: 'connection', connectionKey: 'prod-warehouse', profileId: 'river' })

    // Reopen fresh store instance from disk
    const reloaded = await new SqlFormattingProfileStore(path).listState()
    expect(reloaded.customProfiles).toHaveLength(1)
    expect(reloaded.defaults.dialect.bigquery).toBe('analytics-bq')
    expect(reloaded.defaults.connections['prod-warehouse']).toBe('river')

    // Scoped resolution uses persisted custom profiles & defaults
    const resolvedConn = resolveScopedProfile({
      dialect: 'bigquery',
      connectionKey: 'prod-warehouse',
      defaults: reloaded.defaults,
      profiles: reloaded.customProfiles
    })
    expect(resolvedConn.source).toBe('connection')
    expect(resolvedConn.profileId).toBe('river')

    // Clearing connection scope with null falls back to dialect default
    const cleared = await store.setScopedDefault({ scope: 'connection', connectionKey: 'prod-warehouse', profileId: null })
    expect(cleared.defaults.connections['prod-warehouse']).toBeUndefined()
    const resolvedAfterClear = resolveScopedProfile({
      dialect: 'bigquery',
      connectionKey: 'prod-warehouse',
      defaults: cleared.defaults,
      profiles: cleared.customProfiles
    })
    expect(resolvedAfterClear.source).toBe('dialect')
    expect(resolvedAfterClear.profileId).toBe('analytics-bq')

    // Deleting custom profile automatically clears dialect default pointing to it
    const afterDelete = await store.deleteProfile({ profileId: 'analytics-bq' })
    expect(afterDelete.customProfiles).toEqual([])
    expect(afterDelete.defaults.dialect.bigquery).toBeNull()
  })

  it('refuses overwriting or deleting built-in profiles and rejects extends cycles', async () => {
    const { path } = makeTempFile()
    const store = new SqlFormattingProfileStore(path)

    await expect(store.saveProfile({
      id: 'varia-calm',
      name: 'Hijack',
      baseVersion: 1,
      overrides: {}
    })).rejects.toThrow(/cannot be overwritten/i)

    await expect(store.deleteProfile({ profileId: 'river' })).rejects.toThrow(/cannot be deleted/i)

    // Direct self-cycle
    await expect(store.saveProfile({
      id: 'self-loop',
      name: 'Self Loop',
      baseVersion: 1,
      extends: 'self-loop',
      overrides: {}
    })).rejects.toThrow(/circular/i)

    // Multi-node cycle (A -> varia-calm, B -> A, then update A -> B)
    await store.saveProfile({ id: 'prof-a', name: 'Profile A', baseVersion: 1, extends: 'varia-calm', overrides: { indentSize: 2 } })
    await store.saveProfile({ id: 'prof-b', name: 'Profile B', baseVersion: 1, extends: 'prof-a', overrides: { maxLineWidth: 90 } })
    await expect(store.saveProfile({
      id: 'prof-a',
      name: 'Profile A',
      baseVersion: 1,
      extends: 'prof-b',
      overrides: { indentSize: 2 }
    })).rejects.toThrow(/circular/i)

    // Refuses deleting prof-a while prof-b extends it
    await expect(store.deleteProfile({ profileId: 'prof-a' })).rejects.toThrow(/extends it/i)

    // Rejects unknown keys and [B] behavior keys
    await expect(store.saveProfile({
      id: 'bad-keys',
      name: 'Bad',
      baseVersion: 1,
      overrides: { formatOnSave: true }
    })).rejects.toThrow()
  })

  it('enforces max 64 custom profiles and max 512 scoped connection defaults', async () => {
    const { path } = makeTempFile()
    const store = new SqlFormattingProfileStore(path)

    const saveCustom = (i: number) => store.saveProfile({ id: `custom-${i}`, name: `Custom ${i}`, baseVersion: 1, extends: 'varia-calm', overrides: {} })
    await saveCustom(0)

    // Seed the profiles between the first and the last directly: a save per profile takes too long on a slow disk
    const seeded = JSON.parse(readFileSync(path, 'utf8'))
    const [first] = seeded.profiles
    for (let i = 1; i < formatProfileLimits.maxCustomProfiles - 1; i++) seeded.profiles.push({ ...first, id: `custom-${i}`, name: `Custom ${i}` })
    writeFileSync(path, JSON.stringify(seeded, null, 2))
    expect((await saveCustom(formatProfileLimits.maxCustomProfiles - 1)).customProfiles).toHaveLength(formatProfileLimits.maxCustomProfiles)
    await expect(store.saveProfile({
      id: 'custom-overflow',
      name: 'Overflow',
      baseVersion: 1,
      extends: 'varia-calm',
      overrides: {}
    })).rejects.toThrow(/at most 64/i)

    // Seed 512 connection defaults directly to test the 513th refusal quickly
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    for (let i = 0; i < formatProfileLimits.maxScopedConnections; i++) {
      raw.defaults.connections[`conn-${i}`] = 'varia-calm'
    }
    writeFileSync(path, JSON.stringify(raw, null, 2))

    await expect(store.setScopedDefault({
      scope: 'connection',
      connectionKey: 'conn-overflow',
      profileId: 'river'
    })).rejects.toThrow(/at most 512/i)

    // Updating an existing key still succeeds at capacity
    const updated = await store.setScopedDefault({
      scope: 'connection',
      connectionKey: 'conn-0',
      profileId: 'river'
    })
    expect(updated.defaults.connections['conn-0']).toBe('river')
  })

  it('quarantines corrupted JSON files rather than silently overwriting them', async () => {
    const { dir, path } = makeTempFile()
    writeFileSync(path, '{ invalid json', 'utf8')

    const store = new SqlFormattingProfileStore(path)
    const state = await store.listState()
    expect(state.customProfiles).toEqual([])
    expect(state.warning).toMatch(/invalid/i)
    const files = readdirSync(dir)
    expect(files.some(file => file.includes('.invalid-'))).toBe(true)
  })

  it('honors profilePathsRefused(smokeProfile) by refusing disk reads and writes', async () => {
    const { dir, path } = makeTempFile()
    writeFileSync(path, JSON.stringify({
      version: 1,
      profiles: [{ id: 'planted', name: 'Planted', baseVersion: 1, overrides: {} }],
      defaults: { global: 'planted', dialect: { tsql: null, bigquery: null }, connections: {} }
    }))

    const smokeStore = new SqlFormattingProfileStore(path, { smokeProfile: dir })
    const loaded = await smokeStore.listState()
    expect(loaded.customProfiles).toEqual([])
    expect(loaded.defaults.global).toBe('varia-calm')

    // Writes stay strictly in memory and do not overwrite disk file
    await smokeStore.saveProfile({ id: 'session-only', name: 'Session Only', baseVersion: 1, overrides: { indentSize: 2 } })
    const inMemory = await smokeStore.listState()
    expect(inMemory.customProfiles.map(p => p.id)).toEqual(['session-only'])
    expect(readFileSync(path, 'utf8')).toContain('planted')
  })

  it('rejects prototype-polluting keys (H7) and sanitizes filesystem errors without leaking userData paths (H8)', async () => {
    const { dir, path } = makeTempFile()
    const store = new SqlFormattingProfileStore(path)

    for (const unsafe of ['__proto__', 'constructor', 'prototype', 'toString']) {
      await expect(store.setScopedDefault({
        scope: 'connection',
        connectionKey: unsafe,
        profileId: 'varia-calm'
      })).rejects.toThrow(/reserved/i)

      await expect(store.saveProfile({
        id: unsafe,
        name: 'Unsafe',
        baseVersion: 1,
        overrides: {}
      })).rejects.toThrow()
    }

    // Point the store at an existing directory so readJsonFile throws a filesystem error; error must NOT echo path!
    const dirStore = new SqlFormattingProfileStore(dir)
    let caughtMessage = ''
    try {
      await dirStore.listState()
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(caughtMessage).toBe('Unable to read SQL formatting profiles from disk.')
    expect(caughtMessage).not.toContain(dir)

    let saveCaughtMessage = ''
    try {
      await dirStore.saveProfile({ id: 'ok-id', name: 'Ok', baseVersion: 1, overrides: {} })
    } catch (error) {
      saveCaughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(saveCaughtMessage).toBe('Unable to read SQL formatting profiles from disk.')
    expect(saveCaughtMessage).not.toContain(dir)
  })
})
