import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mapBounded } from '../src/main/async-pool'
import { RecoveryStore, recoveryDiscardSchema, recoveryTakeSchema, recoveryWriteSchema, retentionDays } from '../src/main/recovery-store'
import { sanitizeRecoveryWriteTarget, writePageRecovery } from '../src/main/recovery-write'
import { SettingsStore } from '../src/main/settings-store'
import { writeJsonAtomic } from '../src/main/json-file'
import { SqlFileStore } from '../src/main/sql-files'
import { bigQueryLoss, lossDetails, recoveryCapMessage, recoveryLimits, type RecoveryWrite } from '../src/shared/files/recovery'

let directory: string, folder: string
beforeEach(async () => {
  await mkdir('artifacts', { recursive: true })
  directory = await mkdtemp(join(resolve('artifacts'), 'recovery-test-'))
  folder = join(directory, 'AutoRecover')
})
afterEach(async () => {
  expect(directory.startsWith(resolve('artifacts') + sep)).toBe(true)
  await rm(directory, { recursive: true, force: true })
})
const posix = process.platform !== 'win32'
const query = (patch: Partial<RecoveryWrite> = {}): RecoveryWrite => ({ id: randomUUID(), name: 'SQLQuery2.sql', kind: 'sql', eol: 'crlf', text: 'SELECT 1', ...patch })
const day = 86_400_000
const records = async () => (await readdir(folder).catch(() => [] as string[])).sort()

describe('the AutoRecover store', () => {
  it('resumes equal session copies by id, keeping a different text, name or file available for recovery', async () => {
    const store = new RecoveryStore(folder)
    const [same, changed, renamed, moved, other] = Array.from({ length: 5 }, () => query())
    for (const doc of [same, changed, renamed, moved, other]) await store.write(doc, 1)
    const restarted = new RecoveryStore(folder)
    const tab = { kind: 'sql' as const, eol: same.eol, name: same.name, text: same.text, dirty: true }
    const restored = await restarted.bindSession([
      { ...tab, recoveryId: same.id },
      { ...tab, recoveryId: changed.id, text: 'older' },
      { ...tab, recoveryId: renamed.id, name: 'Other' },
      { ...tab, recoveryId: moved.id, file: { id: randomUUID(), name: same.name, path: '/file.sql', encoding: 'utf8', readOnly: false } },
      { ...tab, recoveryId: randomUUID() },
      tab
    ], 2)
    expect(restored.map(doc => doc.recoveryState)).toEqual(['current', 'pending', 'pending', 'pending', 'new', undefined])
    expect((await restarted.list(2)).map(record => record.id).sort()).toEqual([changed.id, renamed.id, moved.id, other.id].sort())
    await expect(restarted.write({ ...same, text: 'later' }, 2)).resolves.toBeUndefined()
    await expect(restarted.write(changed, 2)).rejects.toThrow()
  })

  it.each(['tableDesigner', 'agentJob'] as const)('adopts an identical %s draft but offers a newer draft on its own ID', async kind => {
    const store = new RecoveryStore(folder)
    const targetId = randomUUID(), state = '{"version":1,"name":"same"}'
    const same = query({ kind, targetId, database: 'Sales', text: state })
    const newer = { ...same, id: randomUUID(), text: '{"version":1,"name":"newer"}' }
    for (const copy of [same, newer]) await store.write(recoveryWriteSchema.parse(copy), 1)
    const restarted = new RecoveryStore(folder)
    const restored = await restarted.bindSession([same, newer].map(copy => ({
      recoveryId: copy.id, kind, name: copy.name, text: state, dirty: true, eol: copy.eol, database: 'Sales', targetId
    })), 2)
    expect(restored.map(doc => doc.recoveryState)).toEqual(['current', 'pending'])
    expect((await restarted.list(2)).map(entry => entry.id)).toEqual([newer.id])
  })

  it('keeps only a single query target ID and offers a changed target or database even when text is unchanged', async () => {
    const store = new RecoveryStore(folder)
    const targetId = randomUUID(), server = 'sql01', database = 'Reporting'
    const copies = [query({ server, database, targetId }), query({ server, database, targetId })]
    for (const copy of copies) await store.write(recoveryWriteSchema.parse(copy), 1)
    const restarted = new RecoveryStore(folder)
    const restored = await restarted.bindSession(copies.map((copy, index) => ({
      recoveryId: copy.id, kind: 'sql', name: copy.name, text: copy.text, dirty: true, eol: copy.eol, server,
      database: index === 0 ? database : 'reporting', targetId: index === 0 ? randomUUID() : targetId
    })), 2)
    expect(restored.map(doc => doc.recoveryState)).toEqual(['pending', 'pending'])
    expect(await restarted.list(2)).toHaveLength(2)
    expect(await restarted.take(copies[0].id, 2)).toMatchObject({ server, database, targetId })
  })

  it('does not offer an identical copy for a deliberately disconnected query with a saved target', async () => {
    const store = new RecoveryStore(folder)
    const copy = query({ server: 'sql01', database: 'Reporting' })
    await store.write(copy, 1)
    const restarted = new RecoveryStore(folder)
    const [tab] = await restarted.bindSession([{
      recoveryId: copy.id, kind: 'sql', name: copy.name, text: copy.text, dirty: true, eol: copy.eol,
      server: copy.server, database: copy.database, targetId: randomUUID(), attachWanted: false
    }], 2)
    expect(tab).toMatchObject({ recoveryState: 'current', attachWanted: false })
    expect(await restarted.list(2)).toEqual([])
  })

  it('offers changes to the provider, BigQuery job or multi-server targets even when text is unchanged', async () => {
    const store = new RecoveryStore(folder)
    const previous = query({ provider: 'bigquery', jobKey: randomUUID() })
    const multi = query({ multiMode: 'same', multiTargets: [{ provider: 'sqlserver', database: 'Test', enabled: true }] })
    const switched = query({ provider: 'bigquery' })
    for (const copy of [previous, multi, switched]) await store.write(copy, 1)
    const restarted = new RecoveryStore(folder)
    const tab = { kind: 'sql' as const, eol: previous.eol, name: previous.name, text: previous.text, dirty: true }
    const restored = await restarted.bindSession([
      { ...tab, recoveryId: previous.id, provider: 'bigquery', jobKey: randomUUID() },
      { ...tab, recoveryId: multi.id, multiMode: 'same', multiTargets: [{ provider: 'sqlserver', database: 'Prod', enabled: true }] },
      { ...tab, recoveryId: switched.id }
    ], 2)
    expect(restored.map(doc => doc.recoveryState)).toEqual(['pending', 'pending', 'pending'])
    expect(await restarted.list(2)).toHaveLength(3)
  })

  it('keeps the recovered file baseline when the session first reopened the newer disk file as clean', async () => {
    const path = join(directory, 'shared.sql')
    await writeFile(path, 'original')
    const first = new SqlFileStore()
    const saved = first.sessionFile((await first.read(path)).id)!
    const copy = query({ name: 'shared.sql', text: 'later unsaved edit', provider: 'bigquery' })
    await new RecoveryStore(folder).write({ ...copy, ...saved }, 1)
    await writeFile(path, 'external edit')
    const files = new SqlFileStore(), opened = await files.read(path)
    const restarted = new RecoveryStore(folder)
    await restarted.bindSession([{
      kind: 'sql', recoveryId: copy.id, file: opened, name: copy.name, text: opened.content, dirty: false, eol: opened.eol
    }], 2)
    await restarted.list(2)
    const record = await restarted.take(copy.id, 2)
    expect(record.restoredFileId).toBe(opened.id)
    expect(await files.changedOnDisk(opened.id)).toBe(false)
    expect(files.resumeRecovery(record.restoredFileId!, record.path!, 'sql', record.fileSha256)?.id).toBe(opened.id)
    expect(await files.changedOnDisk(opened.id)).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('external edit')
  })

  it.each([true, false])('preserves the recovered buffer’s file baseline across a restart (known: %s)', async known => {
    const path = join(directory, 'external.sql'), files = new SqlFileStore()
    await writeFile(path, 'SELECT original')
    const original = await files.read(path), baseline = files.sessionFile(original.id)!
    const copy = query({ text: 'SELECT local_edits' })
    await new RecoveryStore(folder).write({ ...copy, path, ...known ? { fileSha256: baseline.fileSha256 } : {} }, 1)
    await writeFile(path, 'SELECT external_edits')
    const restarted = new RecoveryStore(folder)
    await restarted.list(1)
    const record = await restarted.take(copy.id, 1)
    expect(record.fileSha256).toBe(known ? baseline.fileSha256 : undefined)
    const reopened = new SqlFileStore()
    const file = await reopened.register(record.path!, record.kind as 'sql', { baseSha256: record.fileSha256 })
    expect(await reopened.changedOnDisk(file!.id)).toBe(true)
    await writeFile(path, 'SELECT original')
    expect(await reopened.changedOnDisk(file!.id)).toBe(!known)
  })

  it('keeps a query, lists it for a later page or run without its text, and hands its text to whoever takes it', async () => {
    const store = new RecoveryStore(folder, { now: () => new Date('2026-10-19T09:00:00Z') })
    const kept = query({ server: 'sql01', database: 'Sales', text: 'SELECT secret FROM dbo.T' })
    await store.write({ ...kept, path: 'C:\\Queries\\orders.sql' }, 1)
    expect(store.hasRecords(1)).toBe(true)
    expect(store.hasRecords(2)).toBe(false)
    // The page that wrote it is not offered its own copies.
    expect(await store.list(1)).toEqual([])
    const entry = { id: kept.id, name: 'SQLQuery2.sql', kind: 'sql', path: 'C:\\Queries\\orders.sql', savedAt: '2026-10-19T09:00:00.000Z', characters: 24, server: 'sql01', database: 'Sales' }
    // The next page (a crash's reload) and the next run are.
    expect(await store.list(2)).toEqual([entry])
    expect(JSON.stringify(await store.list(2))).not.toContain('secret')
    const next = new RecoveryStore(folder)
    expect(await next.list(1)).toEqual([entry])
    // The record names its owner and holds the text; it is the only file there.
    const stored = JSON.parse(await readFile(join(folder, kept.id + '.json'), 'utf8'))
    expect(stored).toMatchObject({ version: 3, id: kept.id, owner: { instance: store.instance, generation: 1 }, text: 'SELECT secret FROM dbo.T', eol: 'crlf' })
    expect(await records()).toEqual([kept.id + '.json'])
    // Taken, it is the taker's: no longer offered to it, and it may write and discard it.
    expect(await next.take(kept.id, 1)).toMatchObject({ text: 'SELECT secret FROM dbo.T', name: 'SQLQuery2.sql', kind: 'sql', eol: 'crlf', path: 'C:\\Queries\\orders.sql' })
    expect(await next.list(1)).toEqual([])
    expect(next.hasRecords(1)).toBe(true)
    await next.write({ ...kept, text: 'SELECT 2' }, 1)
    // A later generation of that run is offered it again (the reopened query's page crashed too).
    expect((await next.list(2)).map(item => item.characters)).toEqual([8])
    await next.discard([kept.id], 1)
    expect(await records()).toEqual([])
  })

  it("keeps a BigQuery query's job key, so a recovered copy re-attaches to its jobs", async () => {
    const store = new RecoveryStore(folder), jobKey = randomUUID()
    const kept = query({ provider: 'bigquery', jobKey, database: 'sales', server: 'example-project' })
    await store.write(kept, 1)
    await store.list(2)
    expect(await store.take(kept.id, 2)).toMatchObject({ provider: 'bigquery', jobKey })
    expect(recoveryWriteSchema.safeParse({ ...query(), jobKey: 'x' }).success).toBe(false)
  })

  it("lists every copy's job key, whoever owns it, so jobs a copy may still re-attach to are not asked about", async () => {
    const store = new RecoveryStore(folder), jobKey = randomUUID()
    await store.write(query({ provider: 'bigquery', jobKey, database: 'sales', server: 'example-project' }), 1)
    await store.write(query(), 1)
    expect(await store.jobKeys()).toEqual([jobKey])
    expect(await new RecoveryStore(folder).jobKeys()).toEqual([jobKey])
  })

  // sandbox-guard.ts's profilePathsRefused: a packaged smoke run's profile belongs to whoever started it.
  it('hands a record over without its file path while paths are refused', async () => {
    const kept = query({ text: 'SELECT 7' })
    await new RecoveryStore(folder).write({ ...kept, path: 'C:\\Queries\\orders.sql' }, 1)
    const refusing = new RecoveryStore(folder, { pathsRefused: true })
    // The Recover dialog still shows where the query was saved.
    expect((await refusing.list(1)).map(entry => entry.path)).toEqual(['C:\\Queries\\orders.sql'])
    const taken = await refusing.take(kept.id, 1)
    expect(taken).toMatchObject({ id: kept.id, text: 'SELECT 7', name: 'SQLQuery2.sql', kind: 'sql', eol: 'crlf' })
    expect('path' in taken).toBe(false)
    // Its own later write, with a path from main's registry, is handed back the same way.
    await refusing.write({ ...kept, text: 'SELECT 8', path: 'C:\\Queries\\other.sql' }, 1)
    expect((await refusing.list(2)).map(entry => entry.characters)).toEqual([8])
    expect('path' in await refusing.take(kept.id, 2)).toBe(false)
  })

  it('refuses writes to records another run or generation owns, and takes or discards only what it offered or owns', async () => {
    const first = new RecoveryStore(folder), kept = query()
    await first.write(kept, 1)
    // A later page cannot overwrite what an earlier one left before it is offered, nor can another run.
    await expect(first.write({ ...kept, text: 'DROP TABLE x' }, 2)).rejects.toThrow('This AutoRecover copy belongs to an earlier window.')
    const second = new RecoveryStore(folder)
    await expect(second.write({ ...kept, text: 'DROP TABLE x' }, 1)).rejects.toThrow('This AutoRecover copy belongs to an earlier window.')
    // Not listed to it yet: nothing to take or discard.
    await expect(second.take(kept.id, 1)).rejects.toThrow('This document is no longer offered for recovery.')
    await second.discard([kept.id], 1)
    expect(await records()).toEqual([kept.id + '.json'])
    await second.list(1)
    // Offered to generation 1: generation 2 still cannot take it.
    await expect(second.take(kept.id, 2)).rejects.toThrow('This document is no longer offered for recovery.')
    expect((await second.take(kept.id, 1)).text).toBe('SELECT 1')
    // Taking it moved it to generation 1 of this run, which deletes it as its window closes.
    await second.discardOwned(1)
    expect(await records()).toEqual([])
  })

  it('deletes the copies a closing page owns, and leaves those it was offered and did not take', async () => {
    const earlier = new RecoveryStore(folder), left = query()
    await earlier.write(left, 1)
    const store = new RecoveryStore(folder), mine = query(), other = query()
    await store.write(mine, 3)
    await store.write(other, 4)
    expect((await store.list(3)).map(entry => entry.id).sort()).toEqual([left.id, other.id].sort())
    await store.discardOwned(3)
    expect(await records()).toEqual([left.id, other.id].map(id => id + '.json').sort())
    expect(store.hasRecords(3)).toBe(false)
  })

  it('resumes a source-owned reservation through reload even when its last edit followed the timer', async () => {
    const store = new RecoveryStore(folder)
    const copy = query({ text: 'v2' })
    const tab = { kind: 'sql' as const, name: copy.name, eol: copy.eol, text: 'v1', dirty: true, recoveryId: copy.id }
    await store.bindSession([tab], 1)
    expect(store.reserved(copy.id, 1)).toBe(true)
    await store.write(copy, 1)
    const reload = { ...tab, text: 'v3' }
    expect(await store.resumeReloaded(copy.id, 1, 2, reload)).toBe(true)
    const [restored] = await store.bindSession([reload], 2)
    expect(restored.recoveryState).not.toBe('pending')
    await store.write({ ...copy, text: reload.text }, 2)
    const restarted = new RecoveryStore(folder)
    await restarted.bindSession([tab], 3)
    expect(await restarted.resumeReloaded(copy.id, 3, 4, reload)).toBe(false)
    await restarted.list(3)
    expect((await restarted.take(copy.id, 3)).text).toBe('v3')
  })

  it('resumes a reloaded pin\'s matching copy and still offers a different or unrelated copy', async () => {
    const store = new RecoveryStore(folder)
    const pinned = query(), newer = query({ text: 'SELECT 2' }), unpinned = query()
    for (const entry of [pinned, newer, unpinned]) await store.write(entry, 1)
    expect(await store.resumeReloaded(pinned.id, 1, 2, pinned)).toBe(true)
    expect(await store.resumeReloaded(newer.id, 1, 2, pinned)).toBe(false)
    expect((await store.list(2)).map(entry => entry.id).sort()).toEqual([newer.id, unpinned.id].sort())
    // If that renderer crashes mid-restore, its replacement can still take the matching copy.
    expect(await store.resumeReloaded(pinned.id, 1, 4, pinned)).toBe(true)
    expect(await store.resumeReloaded(pinned.id, 1, 3, pinned)).toBe(false)
    expect((await store.list(4)).map(entry => entry.id).sort()).toEqual([newer.id, unpinned.id].sort())
    await store.write({ ...pinned, text: 'SELECT 3' }, 4)
    await store.discardOwned(4)
    expect(await records()).toEqual([newer.id, unpinned.id].sort().map(id => id + '.json'))
  })

  it('refuses a write past 64 records or 256 MB in all, counting the copy it replaces once', async () => {
    const store = new RecoveryStore(folder, { caps: { records: 3, totalBytes: 2000 } })
    const kept = [query(), query(), query()]
    for (const item of kept) await store.write(item, 1)
    await expect(store.write(query(), 1)).rejects.toThrow(recoveryCapMessage)
    await store.write({ ...kept[0], text: 'SELECT 2' }, 1)
    await expect(store.write({ ...kept[0], text: 'x'.repeat(2000) }, 1)).rejects.toThrow(recoveryCapMessage)
    expect(await records()).toHaveLength(3)
    expect(recoveryCapMessage).toBe('AutoRecover keeps at most 64 documents (256 MB).')
    expect([recoveryLimits.records, recoveryLimits.totalBytes, recoveryLimits.recordBytes]).toEqual([64, 268_435_456, 33_554_432])
    // The largest query, escaped as JSON could be, fits one record.
    expect(JSON.stringify({ text: '\u0001'.repeat(5_000_000) }).length).toBeLessThan(recoveryLimits.recordBytes)
  })

  it('quarantines an invalid record, never offers it, and purges it with the others', async () => {
    const store = new RecoveryStore(folder, { now: () => new Date(Date.now() + 8 * day) }), id = randomUUID()
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, id + '.json'), '{"version":1,"id":"' + id + '"}')
    // Another record's name in a file, and one in another's.
    const swapped = randomUUID(), good = query()
    await store.write(good, 1)
    await writeFile(join(folder, swapped + '.json'), await readFile(join(folder, good.id + '.json')))
    expect((await store.list(2)).map(entry => entry.id)).toEqual([good.id])
    const names = await records()
    expect(names.filter(name => name.includes('.invalid-')).length).toBe(2)
    expect(names).toContain(good.id + '.json')
    // A week later (the default) they are all purged but this run's own copy.
    await store.purge(Promise.resolve(7))
    expect(await records()).toEqual([good.id + '.json'])
  })

  it('purges by Keep AutoRecover information for, after settings load, and not at all when they cannot be read', async () => {
    let now = Date.now()
    const writer = new RecoveryStore(folder), old = query(), recent = query()
    await writer.write(old, 1)
    await writer.write(recent, 1)
    await utimes(join(folder, old.id + '.json'), new Date(now - 3 * day), new Date(now - 3 * day))
    // An interrupted write's temporary file holds query text and is never offered: it always goes.
    await writeFile(join(folder, `.varia-${randomUUID()}.tmp`), 'SELECT 1')
    const unrelated = join(folder, 'notes.txt')
    await writeFile(unrelated, 'kept')
    const store = new RecoveryStore(folder, { now: () => new Date(now) })
    await store.purge(Promise.reject(new Error('settings.json could not be read')))
    expect(await records()).toHaveLength(4)
    await store.purge(Promise.resolve(7))
    expect(await records()).toEqual([old.id + '.json', recent.id + '.json', 'notes.txt'].sort())
    await store.purge(Promise.resolve(2))
    expect(await records()).toEqual([recent.id + '.json', 'notes.txt'].sort())
    now += 10 * day
    // purge() resolves keepDays outside the serial lock so list() is never stalled behind slow settings I/O;
    // once keepDays resolves, the purge runs and deletes the expired record.
    let resolveDays!: (days: number) => void
    const purged = store.purge(new Promise<number>(done => { resolveDays = done }))
    const listed = await store.list(1)
    expect(listed.map(entry => entry.id)).toEqual([recent.id])
    resolveDays(9)
    await purged
    expect(await records()).toEqual(['notes.txt'])
  })

  it('keeps the purge from deleting under a retention reset because settings.json was invalid', async () => {
    const now = Date.now(), settingsPath = join(directory, 'settings.json'), legacy = join(directory, 'scripting-options.json')
    const writer = new RecoveryStore(folder), old = query(), kept = old.id + '.json'
    await writer.write(old, 1)
    await utimes(join(folder, kept), new Date(now - 30 * day), new Date(now - 30 * day))
    const purgeWith = async (content: string) => {
      await writeFile(settingsPath, content)
      await new RecoveryStore(folder, { now: () => new Date(now) }).purge(retentionDays(new SettingsStore(settingsPath, legacy)))
    }
    // The user keeps copies 90 days; a trailing comma makes the file invalid, so it loads as the defaults (7).
    await purgeWith('{"version":1,"values":{"environment.autoRecover.keepDays":90},}')
    expect(await records()).toContain(kept)
    // Only that value is unsupported: salvaged, it is the default too.
    await purgeWith('{"version":1,"values":{"environment.autoRecover.keepDays":500}}')
    expect(await records()).toContain(kept)
    // Read intact, 90 days keeps it, and the default (only another value salvaged) does not.
    await purgeWith('{"version":1,"values":{"environment.autoRecover.keepDays":90}}')
    expect(await records()).toContain(kept)
    await purgeWith('{"version":1,"values":{"environment.autoRecover.intervalMinutes":500}}')
    expect(await records()).not.toContain(kept)
    // A setting the user chooses again is theirs, whatever the file held before.
    await writeFile(settingsPath, '{"version":1,"values":{"environment.autoRecover.keepDays":"x"}}')
    const settings = new SettingsStore(settingsPath, legacy)
    await settings.load()
    expect(settings.wasReset('environment.autoRecover.keepDays')).toBe(true)
    expect(settings.wasReset('environment.autoRecover.intervalMinutes')).toBe(false)
    await settings.update({ 'environment.autoRecover.keepDays': 7 })
    expect(settings.wasReset('environment.autoRecover.keepDays')).toBe(false)
    expect(await retentionDays(settings)).toBe(7)
  })

  it('names records only by lower-case ids, and counts, quarantines and purges a file named in upper case', async () => {
    const upper = randomUUID().toUpperCase()
    expect(recoveryWriteSchema.safeParse({ ...query(), id: upper }).success).toBe(false)
    expect(recoveryTakeSchema.safeParse({ id: upper }).success).toBe(false)
    expect(recoveryDiscardSchema.safeParse({ ids: [upper] }).success).toBe(false)
    const store = new RecoveryStore(folder, { caps: { records: 2, totalBytes: 1_000_000 }, now: () => new Date(Date.now() + 8 * day) })
    const kept = query()
    await store.write(kept, 1)
    // An upper-case record, as an earlier build or a hand could leave it, takes a place under the caps.
    await writeFile(join(folder, upper + '.json'), (await readFile(join(folder, kept.id + '.json'), 'utf8')).replace(kept.id, upper))
    await expect(store.write(query(), 1)).rejects.toThrow(recoveryCapMessage)
    // It is never offered: list quarantines it, and the purge deletes it with the other leftovers.
    expect(await store.list(2)).toEqual([expect.objectContaining({ id: kept.id })])
    expect((await records()).filter(name => name.startsWith(upper + '.json.invalid-'))).toHaveLength(1)
    await store.purge(Promise.resolve(7))
    expect(await records()).toEqual([kept.id + '.json'])
    // One never listed is purged as it is.
    await writeFile(join(folder, upper + '.json'), 'SELECT 1')
    await store.purge(Promise.resolve(7))
    expect(await records()).toEqual([kept.id + '.json'])
  })

  it('hands a record over once: a second take by the same page is refused', async () => {
    const earlier = new RecoveryStore(folder), kept = query()
    await earlier.write(kept, 1)
    const store = new RecoveryStore(folder)
    await store.list(1)
    expect((await store.take(kept.id, 1)).text).toBe('SELECT 1')
    await expect(store.take(kept.id, 1)).rejects.toThrow('This document is no longer offered for recovery.')
    // Nor once it wrote its own copy since.
    await store.write({ ...kept, text: 'SELECT 2' }, 1)
    await expect(store.take(kept.id, 1)).rejects.toThrow('This document is no longer offered for recovery.')
  })

  it.skipIf(!posix)('makes the folder 0700 and each record 0600', async () => {
    await mkdir(folder, { recursive: true, mode: 0o755 })
    const store = new RecoveryStore(folder), kept = query()
    await store.write(kept, 1)
    expect((await stat(folder)).mode & 0o777).toBe(0o700)
    expect((await stat(join(folder, kept.id + '.json'))).mode & 0o777).toBe(0o600)
  })

  it('validates what the page sends: ids, kinds, bounds and no path of its own', () => {
    const fileId = randomUUID(), valid = { ...query(), fileId, server: 's', database: 'd' }
    expect(recoveryWriteSchema.safeParse(valid).success).toBe(true)
    for (const patch of [{ id: 'x' }, { fileId: 'x' }, { kind: 'txt' }, { eol: 'cr' }, { name: '' }, { name: 'x'.repeat(513) }, { server: 'x'.repeat(257) }, { database: 'x'.repeat(129) },
      { path: 'C:\\x.sql' }, { owner: { instance: randomUUID(), generation: 0 } }, { text: 'x'.repeat(5_000_001) }, { kind: 'xml', text: 'x'.repeat(4_194_305) }]) {
      expect(recoveryWriteSchema.safeParse({ ...valid, ...patch }).success, JSON.stringify(Object.keys(patch))).toBe(false)
    }
    expect(recoveryWriteSchema.safeParse({ ...valid, kind: 'xml', text: 'x'.repeat(4_194_304) }).success).toBe(true)
    expect(recoveryDiscardSchema.safeParse({ ids: [fileId] }).success).toBe(true)
    for (const value of [{ ids: [] }, { ids: ['x'] }, { ids: Array.from({ length: 257 }, () => fileId) }, { ids: [fileId], extra: 1 }, [fileId]]) expect(recoveryDiscardSchema.safeParse(value).success).toBe(false)
    expect(recoveryTakeSchema.safeParse({ id: fileId }).success).toBe(true)
    for (const value of [{ id: 'x' }, fileId, { id: fileId, path: 'C:\\x.sql' }]) expect(recoveryTakeSchema.safeParse(value).success).toBe(false)
  })

  it('words the crash, hang and reload prompts for AutoRecover only once it kept the page\'s queries', () => {
    const lost = lossDetails({ enabled: true, minutes: 5, saved: false })
    // With a BigQuery handle open, the crash and reload prompts say its jobs carry on (docs/bigquery.md, Re-attaching to jobs).
    const bigQuery = lossDetails({ enabled: true, minutes: 5, saved: false }, undefined, true)
    expect(bigQuery.stopped).toBe(lost.stopped + ' ' + bigQueryLoss)
    expect(bigQuery.reload).toBe(lost.reload + ' ' + bigQueryLoss)
    expect(lost.reload).not.toContain('BigQuery')
    expect(lossDetails({ enabled: false, minutes: 5, saved: true })).toEqual(lost)
    expect(lost).toEqual({
      stopped: 'Unsaved queries were lost. Connections were closed and uncommitted transactions were rolled back.',
      unresponsive: 'The workbench is not responding. Unsaved queries will be lost.',
      reload: 'Unsaved queries will be lost. Connections are closed and uncommitted transactions are rolled back.'
    })
    expect(lossDetails({ enabled: true, minutes: 5, saved: true })).toEqual({
      stopped: 'Queries saved by AutoRecover can be recovered after reloading; changes from the last 5 minutes may be lost. Connections were closed and uncommitted transactions were rolled back.',
      unresponsive: 'The workbench is not responding. Changes since the last AutoRecover save will be lost; the rest is offered when Varia SQL Manager starts again.',
      reload: 'Changes since the last AutoRecover save will be lost. Connections are closed and uncommitted transactions are rolled back.'
    })
    expect(lossDetails({ enabled: true, minutes: 1, saved: true }).stopped).toContain('changes from the last minute may be lost')
    expect(lossDetails({ enabled: false, minutes: 5, saved: false }, 'pins').stopped).toContain('Pinned tabs reopen with their text.')
    expect(lossDetails({ enabled: false, minutes: 5, saved: false }, 'session').stopped).toContain('Reload retries opening the saved tabs.')
    expect(lossDetails({ enabled: false, minutes: 5, saved: false }, 'session').reload).toContain('Kept queries reopen; tabs outside the session limits may be lost.')
    expect(lossDetails({ enabled: true, minutes: 5, saved: true }, 'session').reload).not.toContain('Changes since the last AutoRecover save will be lost.')
  })
})

describe('atomic writes with a mode', () => {
  it.skipIf(!posix)('creates the file with the mode before any content reaches it', async () => {
    const path = join(directory, 'private.json')
    await writeJsonAtomic(path, { secret: 1 }, 1024, 'Too large.', { mode: 0o600 })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    // Without one, the umask decides, as before.
    await writeJsonAtomic(path, { secret: 2 }, 1024, 'Too large.')
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ secret: 2 })
  })
})

describe('registering a recovered query\'s file', () => {
  it('registers the file again without a tab, and refuses one a tab already has or that is gone', async () => {
    const files = new SqlFileStore(), path = join(directory, 'orders.sql')
    await writeFile(path, Buffer.from('\ufeffSELECT 1', 'utf8'))
    const registered = await files.register(path)
    expect(registered).toMatchObject({ name: 'orders.sql', path, encoding: 'utf8bom', readOnly: false })
    expect(registered).not.toHaveProperty('content')
    expect(files.get(registered!.id).path).toBe(path)
    // One file, one registration (and one tab): a second recovered copy of it opens without a file.
    expect(await files.register(path)).toBeUndefined()
    expect(await files.register(join(directory, 'missing.sql'))).toBeUndefined()
  })

  it('round-trips version 3 multiTargets hints, reads version 2 files forward, and rejects invalid shapes', async () => {
    const multi = query({
      multiMode: 'cross',
      crossView: 'file',
      multiTargets: [
        { provider: 'sqlserver', database: 'Sales', enabled: true, lastServer: 'sql01' },
        { provider: 'bigquery', database: 'd'.repeat(1024), enabled: false }
      ]
    })
    expect(recoveryWriteSchema.safeParse(multi).success).toBe(true)
    const store = new RecoveryStore(folder)
    await store.write(multi, 1)
    expect(await store.list(2)).toHaveLength(1)
    expect(await store.take(multi.id, 2)).toMatchObject({
      multiMode: 'cross',
      crossView: 'file',
      multiTargets: multi.multiTargets
    })
    for (const invalid of [
      { ...multi, targetId: randomUUID() },
      { ...multi, jobKey: randomUUID() },
      { ...multi, multiMode: 'same' as const, crossView: 'split' as const },
      { ...multi, multiTargets: Array.from({ length: 33 }, (_, i) => ({ provider: 'sqlserver' as const, database: `db${i}`, enabled: true })) },
      { ...multi, multiTargets: [{ provider: 'sqlserver', database: 'd'.repeat(129), enabled: true }] },
      { ...multi, multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true, targetId: randomUUID() }] },
      { ...multi, multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true, attachWanted: true }] },
      { ...multi, multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true, connectionId: randomUUID() }] },
      { ...multi, multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true, jobKey: randomUUID() }] },
      { ...query(), kind: 'agentJob', multiMode: 'same', multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true }] }
    ]) expect(recoveryWriteSchema.safeParse(invalid).success).toBe(false)
    // Version 2 record on disk reads forward to version 3; version 2 with multiTargets quarantines.
    const v2Id = randomUUID(), badV2Id = randomUUID()
    const owner = { instance: randomUUID(), generation: 1 }
    const baseRecord = { owner, name: 'Legacy', kind: 'sql', eol: 'lf', savedAt: '2026-11-01T10:00:00.000Z', text: 'SELECT 1' }
    await writeFile(join(folder, `${v2Id}.json`), JSON.stringify({ ...baseRecord, version: 2, id: v2Id, provider: 'bigquery', database: 'analytics' }))
    await writeFile(join(folder, `${badV2Id}.json`), JSON.stringify({ ...baseRecord, version: 2, id: badV2Id, multiMode: 'same', multiTargets: [{ provider: 'sqlserver', database: 'Sales', enabled: true }] }))
    const listed = await new RecoveryStore(folder).list(3)
    expect(listed.some(entry => entry.id === v2Id)).toBe(true)
    expect(listed.some(entry => entry.id === badV2Id)).toBe(false)
  })

  it('preserves file path and baseline across reload reset, and skips writes once a replacement page commits or close is approved', async () => {
    const store = new RecoveryStore(folder)
    const sqlPath = join(directory, 'query.sql')
    await writeFile(sqlPath, 'SELECT 1')
    const oldFiles = new SqlFileStore()
    const opened = await oldFiles.read(sqlPath)
    let pageGeneration = 1
    let pageFiles = oldFiles
    let closeApproved = false
    // Reload begins: resetRendererState replaces `files`, while `pageFiles` and `pageGeneration` stay on the outgoing page until `did-navigate`.
    let resolveSettings!: (enabled: boolean) => void
    const pendingSettings = new Promise<boolean>(done => { resolveSettings = done })
    const item = query({ fileId: opened.id, text: 'SELECT 2' })
    const duringReload = writePageRecovery(store, item, {
      pageGeneration: () => pageGeneration,
      pageFiles: () => pageFiles,
      autoRecoverEnabled: () => pendingSettings,
      closeApproved: () => closeApproved
    })
    resolveSettings(true)
    expect(await duringReload).toBe(true)
    await store.list(2)
    const recovered = await store.take(item.id, 2)
    expect(recovered.path).toBe(opened.path)
    expect(recovered.fileSha256).toMatch(/^[0-9a-f]{64}$/)

    // Replacement page commits (`did-navigate`) while settings.load() is still pending -> stale write is dropped and creates no orphan.
    let resolveStale!: (enabled: boolean) => void
    const staleItem = query({ fileId: opened.id, text: 'SELECT 3' })
    const staleWrite = writePageRecovery(store, staleItem, {
      pageGeneration: () => pageGeneration,
      pageFiles: () => pageFiles,
      autoRecoverEnabled: () => new Promise<boolean>(done => { resolveStale = done }),
      closeApproved: () => closeApproved
    })
    pageGeneration = 2
    pageFiles = new SqlFileStore()
    resolveStale(true)
    expect(await staleWrite).toBe(false)
    expect(await records()).not.toContain(`${staleItem.id}.json`)

    // Close approved while settings.load() is pending -> write is skipped.
    let resolveClosing!: (enabled: boolean) => void
    const closingItem = query({ text: 'SELECT 4' })
    const closingWrite = writePageRecovery(store, closingItem, {
      pageGeneration: () => pageGeneration,
      pageFiles: () => pageFiles,
      autoRecoverEnabled: () => new Promise<boolean>(done => { resolveClosing = done }),
      closeApproved: () => closeApproved
    })
    closeApproved = true
    resolveClosing(true)
    expect(await closingWrite).toBe(false)
    expect(await records()).not.toContain(`${closingItem.id}.json`)

    // Wired in main: `did-navigate` advances `pageFiles` alongside `pageGeneration`, and `varia:recovery-write` uses `writePageRecovery` with `pageFiles`.
    const main = await readFile(join(resolve('src'), 'main', 'index.ts'), 'utf8')
    expect(main).toContain("contents.on('did-navigate', () => { pageGeneration = rendererGeneration; pageFiles = files })")
    expect(main).toContain('await writePageRecovery(recovery, request, {')
    expect(main).toContain('pageFiles: () => pageFiles,')
  })

  it('lists, extracts job keys, and purges 64 records in parallel while preserving sort order and skipping invalid records', async () => {
    let clock = Date.parse('2026-11-10T00:00:00.000Z')
    const writer = new RecoveryStore(folder, { now: () => new Date(clock += 1000) })
    const ids: string[] = []
    for (let index = 0; index < 60; index++) {
      const id = randomUUID()
      ids.push(id)
      await writer.write(query({
        id,
        name: `Query${String(index).padStart(2, '0')}.sql`,
        text: `SELECT ${index}`,
        ...(index % 10 === 0 ? { jobKey: randomUUID() } : {})
      }), 1)
    }
    // Add a corrupt record alongside valid ones.
    const badId = randomUUID()
    await writeFile(join(folder, `${badId}.json`), '{ not valid json')

    const reader = new RecoveryStore(folder, { now: () => new Date(Date.now() + 10 * 24 * 60 * 60 * 1000) })
    const listed = await reader.list(2)
    expect(listed).toHaveLength(60)
    // Newest savedAt first (descending index order).
    expect(listed.map(entry => entry.name)).toEqual(Array.from({ length: 60 }, (_, index) => `Query${String(59 - index).padStart(2, '0')}.sql`))
    expect(await reader.jobKeys()).toHaveLength(6)
    // Corrupt file was quarantined rather than offered.
    expect((await records()).some(name => name.startsWith(`${badId}.json.invalid-`))).toBe(true)

    // Subsequent purge removes all expired files concurrently.
    await reader.purge(Promise.resolve(7))
    expect(await records()).toEqual([])
  })

  it('keeps non-expired records tracked in listed and offered after purge() runs (H6)', async () => {
    const now = Date.now()
    const writer = new RecoveryStore(folder, { now: () => new Date(now) })
    const recent = query(), expired = query()
    await writer.write(recent, 1)
    await writer.write(expired, 1)
    await utimes(join(folder, expired.id + '.json'), new Date(now - 10 * day), new Date(now - 10 * day))
    const reader = new RecoveryStore(folder, { now: () => new Date(now) })
    const listed = await reader.list(2)
    expect(listed.map(entry => entry.id).sort()).toEqual([recent.id, expired.id].sort())
    await reader.purge(Promise.resolve(7))
    // Non-expired record stays offered and can still be taken without re-listing.
    expect((await reader.take(recent.id, 2)).text).toBe('SELECT 1')
    // Expired record was deleted and evicted from offered.
    await expect(reader.take(expired.id, 2)).rejects.toThrow('no longer offered')
  })

  it('drains all in-flight mapBounded workers and stops claiming new items before rejecting on error', async () => {
    const claimed: number[] = []
    let releaseSlow!: () => void
    let slowSettled = false
    let rejected = false
    const run = mapBounded([0, 1, 2, 3, 4, 5], 2, async item => {
      claimed.push(item)
      if (item === 0) {
        await new Promise<void>(resolve => { releaseSlow = resolve })
        slowSettled = true
        return 'slow-ok'
      }
      if (item === 1) throw new Error('boom-1')
      return `item-${item}`
    })
    const handled = run.catch(error => { rejected = true; return error })
    // Let worker 1 fail while worker 0 is still blocked on releaseSlow.
    await vi.waitFor(() => expect(claimed).toEqual([0, 1]))
    await new Promise<void>(resolve => setImmediate(resolve))
    // Neither has mapBounded rejected early nor have items 2..5 been claimed.
    expect(rejected).toBe(false)
    expect(slowSettled).toBe(false)
    expect(claimed).toEqual([0, 1])
    // Once worker 0 settles, mapBounded rejects with worker 1's error and still never claims 2..5.
    releaseSlow()
    const error = await handled
    expect(slowSettled).toBe(true)
    expect(rejected).toBe(true)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('boom-1')
    expect(claimed).toEqual([0, 1])
  })

  it('round-trips non-secret target registration on kept custom documents, rejects secrets and invalid shapes, and reads older copies without target', async () => {
    const store = new RecoveryStore(folder)
    const targetId = randomUUID(), profileId = randomUUID(), revision = randomUUID()
    const target = {
      options: { server: 'server-a', database: 'master', authentication: 'sql' as const, username: 'sa', trustServerCertificate: true, encrypt: 'mandatory' as const },
      details: { displayName: 'Server A', autoReconnect: 'inherit' as const },
      profileId,
      expectedPrincipal: { provider: 'sqlserver' as const, authentication: 'sql' as const, id: 'sa' }
    }
    const copy: RecoveryWrite = {
      id: randomUUID(), name: 'Schedules - server-a', kind: 'agentSchedules', eol: 'lf', server: 'server-a', database: 'msdb', targetId, target, text: '{}'
    }
    expect(recoveryWriteSchema.safeParse(copy).success).toBe(true)
    await store.write(copy, 1)
    const raw = await readFile(join(folder, `${copy.id}.json`), 'utf8')
    expect(raw).not.toContain('password')
    await store.list(2)
    expect(await store.take(copy.id, 2)).toMatchObject({ kind: 'agentSchedules', targetId, target })

    // Strict schema checks: never passwords, never credential references, never BigQuery options, never without targetId, never on SQL query tabs, never mismatched principal.
    for (const invalid of [
      { ...copy, target: { ...target, options: { ...target.options, password: 'secret' } } },
      { ...copy, target: { ...target, credential: { profileId, revision } } },
      { ...copy, target: { ...target, options: { provider: 'bigquery', project: 'p1', authentication: 'gcloud' } } },
      { ...copy, targetId: undefined },
      { ...query(), targetId, target },
      { ...copy, target: { ...target, expectedPrincipal: { provider: 'sqlserver', authentication: 'windows', id: 'CONTOSO\\user' } } }
    ]) expect(recoveryWriteSchema.safeParse(invalid).success).toBe(false)

    // Backwards compatibility: older v2 and v3 kept custom records lacking `target` still list and take cleanly.
    const legacyV2 = randomUUID(), legacyV3 = randomUUID(), owner = { instance: randomUUID(), generation: 1 }
    const base = { owner, name: 'Schedules - server-a', kind: 'agentSchedules', eol: 'lf', server: 'server-a', database: 'msdb', targetId, savedAt: '2026-11-01T10:00:00.000Z', text: '{}' }
    await writeFile(join(folder, `${legacyV2}.json`), JSON.stringify({ ...base, version: 2, id: legacyV2 }))
    await writeFile(join(folder, `${legacyV3}.json`), JSON.stringify({ ...base, version: 3, id: legacyV3 }))
    const reader = new RecoveryStore(folder)
    const listed = await reader.list(3)
    expect(listed.map(entry => entry.id)).toEqual(expect.arrayContaining([legacyV2, legacyV3]))
    const takenV2 = await reader.take(legacyV2, 3)
    const takenV3 = await reader.take(legacyV3, 3)
    expect(takenV2.targetId).toBe(targetId)
    expect(takenV2.target).toBeUndefined()
    expect(takenV3.targetId).toBe(targetId)
    expect(takenV3.target).toBeUndefined()
  })

  it('enforces main trust boundary on RecoveryWrite.target via sanitizeRecoveryWriteTarget', () => {
    const targetId = randomUUID(), profileId = randomUUID()
    const realOptions = { server: 'real-server', database: 'master', authentication: 'sql' as const, username: 'real-user', trustServerCertificate: false, encrypt: 'mandatory' as const }
    const forgedOptions = { server: 'evil-server', database: 'master', authentication: 'sql' as const, username: 'evil-user', trustServerCertificate: true, encrypt: 'optional' as const }
    const details = { displayName: 'Primary', autoReconnect: 'inherit' as const }
    const request: RecoveryWrite = {
      id: randomUUID(), name: 'Schedules - Primary', kind: 'agentSchedules', eol: 'lf', server: 'Primary', database: 'msdb', targetId, text: '{}',
      target: {
        options: forgedOptions,
        details,
        profileId,
        expectedPrincipal: { provider: 'sqlserver', authentication: 'sql', id: 'evil-user' }
      }
    }

    // Authoritative SQL Server pin overrides options and expectedPrincipal while keeping non-secret details/profileId.
    const pinned = sanitizeRecoveryWriteTarget(request, {
      options: realOptions,
      expectedPrincipal: { provider: 'sqlserver', authentication: 'sql', id: 'real-user' }
    })
    expect(pinned.target).toEqual({
      options: realOptions,
      details,
      profileId,
      expectedPrincipal: { provider: 'sqlserver', authentication: 'sql', id: 'real-user' }
    })

    // Authoritative BigQuery pin drops any forged SQL Server target metadata.
    const bigQueryDropped = sanitizeRecoveryWriteTarget(request, {
      options: { provider: 'bigquery', project: 'proj-1', authentication: 'gcloud' }
    })
    expect(bigQueryDropped.target).toBeUndefined()

    // Unpinned target strips renderer-forged expectedPrincipal while keeping non-secret options/details/profileId.
    const unpinned = sanitizeRecoveryWriteTarget(request, undefined)
    expect(unpinned.target).toEqual({ options: forgedOptions, details, profileId })
    expect(unpinned.target?.expectedPrincipal).toBeUndefined()

    // Non-kept-custom writes pass through unchanged.
    const sqlWrite = query()
    expect(sanitizeRecoveryWriteTarget(sqlWrite, undefined)).toBe(sqlWrite)
  })
})
