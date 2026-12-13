import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as jsonFile from '../src/main/json-file'
import { legacyLayoutStore } from './fixtures/legacy-layout-store'
import { migrateProfile, migrationMarker, migrationSteps, profileFiles, recordEditorOutput } from '../src/main/profile-migration'
import { SqlLayoutStore, sqlLayoutName } from '../src/main/sql-layout-store'
import { workbenchProfile } from '../src/main/workbench-profile'
import { defaultWorkspaceLayout, maxLayoutStateBytes } from '../src/shared/legacy-sql-layouts'
import { defaultSqlLayout, emptySqlLayoutState, sqlLayoutFile } from '../src/shared/sql-layouts-v4'

const { copyForQuarantine, writeBytesAtomic, writeJsonAtomic } = jsonFile
let directory: string, profile: string
beforeEach(async () => {
  await mkdir('artifacts', { recursive: true })
  directory = await mkdtemp(join(resolve('artifacts'), 'sql-layout-'))
  profile = workbenchProfile(directory)
  await mkdir(profile)
})
afterEach(async () => {
  vi.restoreAllMocks()
  expect(directory.startsWith(resolve('artifacts') + sep)).toBe(true)
  await rm(directory, { recursive: true, force: true })
})

const legacy = 'workspace-layouts.json', ssis = 'ssis-layouts.json', exported = 'export.json'
const folder = (name: string) => name === migrationMarker ? profile : directory
const path = (name: string) => join(folder(name), name)
const migrate = () => migrateProfile(profile, { legacyDirectory: directory })
const text = (name: string) => readFile(path(name), 'utf8')
const read = async (name: string) => JSON.parse(await text(name))
const put = (name: string, value: unknown) => writeFile(path(name), typeof value === 'string' ? value : JSON.stringify(value))
const backups = async (name: string) => Promise.all((await readdir(folder(name))).filter(file => file.startsWith(name + '.invalid-')).map(file => readFile(join(folder(name), file), 'utf8')))
const store = (options?: ConstructorParameters<typeof SqlLayoutStore>[2], migrated: Promise<unknown> = Promise.resolve()) =>
  new SqlLayoutStore(directory, migrated, options)
const old = { version: 3, current: defaultWorkspaceLayout(1200, 800), saved: [{ id: randomUUID(), name: 'Broken', layout: null }] }
const report = { dropped: ['Broken'], outputMoved: false }
const pending = { id: randomUUID(), seed: 0.34, report }
const empty = emptySqlLayoutState()
const state = (width: number) => ({ ...empty, current: defaultSqlLayout(width, 800) })
const current = state(1300)
const previous = { version: 1, done: [...migrationSteps], copied: ['Session/previous.json'] }
const completed = { ...previous, done: [...migrationSteps, 'editorOutput'] }
const later = { version: 1, done: [...migrationSteps, 'futureStep'] }
const interrupted = async () => { throw new Error('Interrupted write') }
async function blocked(sql: SqlLayoutStore) {
  await Promise.all([
    expect(sql.save(current)).rejects.toThrow(/restart/i),
    expect(sql.acknowledge({ id: pending.id, part: 'report' })).rejects.toThrow(/restart/i)
  ])
}

describe('SQL layout recovery', () => {
  it('starts a fresh profile without an upgrade notice', async () => {
    const loaded = await store({}, migrate()).load()
    expect(loaded).toEqual({ state: empty })
    expect(await read(sqlLayoutName)).toEqual(empty)
    expect(await read(migrationMarker)).toEqual({ version: 1, done: completed.done })
  })

  it('records completion only after all older steps finish', async () => {
    const incomplete = { ...previous, done: ['session'] }
    await put(migrationMarker, incomplete)
    await store().load()
    expect(await read(migrationMarker)).toEqual(incomplete)
    await store({}, migrate()).load()
    await store().load()
    expect(await read(migrationMarker)).toEqual(completed)
  })

  it.each(['missing', 'incomplete', 'eligible'])('upgrades once with a %s marker and ignores later changes from a downgrade', async marker => {
    if (marker !== 'missing') await put(migrationMarker, marker === 'eligible' ? previous : { ...previous, done: ['session'] })
    const original = JSON.stringify(old, null, 4) + '\r\n'
    await put(legacy, original)
    await put(ssis, 'unrelated workspace')
    const sql = store()
    const loaded = await sql.load()
    expect(loaded.state).toEqual(state(1200))
    expect(loaded.pending).toMatchObject({ id: expect.any(String), seed: 0.34, report })
    expect(await read(sqlLayoutName)).toEqual({ ...loaded.state, pending: loaded.pending })
    await sql.save(current)
    expect(await text(legacy)).toBe(original)
    const downgrade = legacyLayoutStore(path(legacy))
    await downgrade.save({ ...old, current: defaultWorkspaceLayout(900, 700), saved: [] })
    const edited = await text(legacy)
    expect(await store().load()).toMatchObject({ state: current, pending: loaded.pending })
    expect(await text(legacy)).toBe(edited)
    expect(await text(ssis)).toBe('unrelated workspace')
    if (marker === 'eligible') expect(await read(migrationMarker)).toEqual(completed)
    if (marker === 'missing') expect(await readdir(profile)).not.toContain(migrationMarker)
  })

  it('ignores the former marker even when the new one is missing or a downgrade changes the old profile', async () => {
    const former = join(directory, migrationMarker)
    await writeFile(former, '{')
    await put(legacy, old)
    expect((await store().load()).state).toEqual(state(1200))
    expect(await readFile(former, 'utf8')).toBe('{')
    expect(await readdir(profile)).not.toContain(migrationMarker)

    await put(migrationMarker, previous)
    await store().load()
    expect(await read(migrationMarker)).toEqual(completed)
    expect(await readFile(former, 'utf8')).toBe('{')

    const downgraded = JSON.stringify(previous, null, 2) + '\r\n'
    await writeFile(former, downgraded)
    await legacyLayoutStore(path(legacy)).save({ ...old, current: defaultWorkspaceLayout(900, 700), saved: [] })
    await rm(path(sqlLayoutName))
    expect(await store().load()).toEqual({ state: empty })
    expect(await read(sqlLayoutName)).toEqual(empty)
    expect(await read(migrationMarker)).toEqual(completed)
    expect(await readFile(former, 'utf8')).toBe(downgraded)
  })

  it.each(['corrupt', 'unreadable', 'later', 'eligible'])('prefers valid v4 with a %s marker, even when legacy cannot be read', async marker => {
    await mkdir(path(legacy))
    await put(sqlLayoutName, { ...current, pending })
    if (marker === 'unreadable') await mkdir(path(migrationMarker))
    else await put(migrationMarker, marker === 'corrupt' ? '{' : marker === 'later' ? later : previous)
    const write = vi.fn(writeJsonAtomic)
    expect(await store({ write }).load()).toMatchObject({ state: current, pending })
    expect(write).not.toHaveBeenCalled()
    if (marker === 'later') expect(await read(migrationMarker)).toEqual(later)
    if (marker === 'eligible') expect(await read(migrationMarker)).toEqual(completed)
    if (marker === 'corrupt') expect(await backups(migrationMarker)).toEqual(['{'])
  })

  it.each(['unsupported', 'oversized', 'malformed'])('preserves %s legacy bytes and persists the reset report', async kind => {
    const bytes = kind === 'unsupported' ? JSON.stringify({ ...old, version: 5 }) :
      kind === 'oversized' ? JSON.stringify(old).padEnd(maxLayoutStateBytes + 1) : '{'
    await put(legacy, bytes)
    const loaded = await store().load()
    expect(loaded.state).toEqual(empty)
    expect(loaded.pending?.report).toEqual({ reset: 'all', dropped: [], outputMoved: false })
    expect((await store().load()).pending).toEqual(loaded.pending)
    expect(await text(legacy)).toBe(bytes)
  })

  it('leaves an oversized future marker intact and blocks migration while v4 is missing', async () => {
    const bytes = JSON.stringify({ ...later, version: 2, data: 'x'.repeat(256 * 1024) })
    await put(migrationMarker, bytes)
    await put(legacy, old)
    const sql = store({}, migrate())
    await expect(sql.load()).rejects.toThrow(/restart/i)
    await blocked(sql)
    expect(await text(migrationMarker)).toBe(bytes)
    expect(await readdir(directory)).not.toContain(sqlLayoutName)
    await put(sqlLayoutName, { ...current, pending })
    expect(await store().load()).toMatchObject({ state: current, pending })
    expect(await text(migrationMarker)).toBe(bytes)
  })

  it('blocks autosaves after failed quarantine, retrying without importing legacy', async () => {
    await put(sqlLayoutName, '{')
    await put(legacy, old)
    await put(migrationMarker, previous)
    vi.spyOn(jsonFile, 'quarantine').mockImplementationOnce(interrupted)
    const sql = store()
    await expect(sql.load()).rejects.toThrow(/restart/i)
    await blocked(sql)
    expect(await text(sqlLayoutName)).toBe('{')
    expect(await read(migrationMarker)).toEqual(previous)
    expect(await store().load()).toMatchObject({ state: empty, warning: expect.stringMatching(/preserved/i) })
    expect(await backups(sqlLayoutName)).toEqual(['{'])
    expect(await read(sqlLayoutName)).toEqual(empty)
    expect(await read(migrationMarker)).toEqual(completed)
  })

  it('does not restore legacy after quarantine, even with a failed write and an unreadable marker on restart', async () => {
    await put(legacy, old)
    await put(sqlLayoutName, { ...current, version: 3, pending })
    const original = await text(sqlLayoutName)
    const sql = store({ write: interrupted })
    expect(await sql.load()).toMatchObject({ state: empty, readOnly: true, warning: expect.stringMatching(/preserved/i) })
    await blocked(sql)
    expect(await backups(sqlLayoutName)).toEqual([original])
    expect(await readdir(directory)).not.toContain(sqlLayoutName)
    await mkdir(path(migrationMarker))
    const retry = await store().load()
    expect(retry).toMatchObject({ state: empty, warning: expect.stringMatching(/preserved/i) })
    expect(retry.pending).toBeUndefined()
    expect(await read(sqlLayoutName)).toEqual(empty)
  })

  it('checks recorded completion before quarantine evidence and only trusts real quarantine names', async () => {
    await put(legacy, old)
    await put(sqlLayoutName + '.invalid-not-a-uuid.json', '{}')
    expect((await store().load()).state).toEqual(state(1200))
    await rm(path(sqlLayoutName))
    await put(migrationMarker, completed)
    await put(sqlLayoutName + '.invalid-' + randomUUID() + '.json', '{}')
    const loaded = await store().load()
    expect(loaded.warning).toBeUndefined()
    expect(loaded.state).toEqual(empty)
    expect(await read(sqlLayoutName)).toEqual(empty)
  })

  it('leaves a later marker alone, warns, and still allows a manual import', async () => {
    await put(legacy, old)
    await put(migrationMarker, later)
    const sql = store()
    expect(await sql.load()).toMatchObject({ state: empty, warning: expect.stringMatching(/import/i) })
    expect(await read(migrationMarker)).toEqual(later)
    await put(exported, sqlLayoutFile(current.current))
    expect(await sql.import(path(exported))).toEqual(current.current)
    expect(await read(sqlLayoutName)).toEqual(empty)
  })
})

describe('SQL layout write ordering and interruptions', () => {
  it('refuses disk access before touching migration, layouts, imports or exports', async () => {
    await put(sqlLayoutName, '{')
    await put(exported, sqlLayoutFile(current.current))
    const never = new Promise<void>(() => {})
    const sql = store({ pathsRefused: true }, never)
    expect(await sql.load()).toEqual({ state: empty, readOnly: true })
    await blocked(sql)
    await expect(sql.import(path(exported))).rejects.toThrow()
    await expect(sql.export(path(legacy), current.current)).rejects.toThrow()
    expect(await text(sqlLayoutName)).toBe('{')
    expect((await readdir(directory)).sort()).toEqual([basename(profile), exported, sqlLayoutName].sort())
    expect(await readdir(profile)).toEqual([])
  })

  it.each([legacy, sqlLayoutName, migrationMarker])('rejects mutations before, during and after a failed read of %s', async name => {
    let resume!: () => void
    const sql = store({}, new Promise<void>(resolve => { resume = resolve }))
    await blocked(sql)
    const load = sql.load()
    const during = blocked(sql)
    if (name !== legacy) await put(legacy, old)
    if (name !== migrationMarker) await put(migrationMarker, previous)
    await mkdir(path(name))
    resume()
    await expect(load).rejects.toThrow(/restart/i)
    await during
    await blocked(sql)
    expect(await readdir(path(name))).toEqual([])
    if (name !== migrationMarker) expect(await read(migrationMarker)).toEqual(previous)
    if (name !== sqlLayoutName) expect(await readdir(directory)).not.toContain(sqlLayoutName)
    await rmdir(path(name))
    await expect(sql.load()).rejects.toThrow(/restart/i)
    expect((await store().load()).state).toEqual(name === legacy ? empty : state(1200))
  })

  it('applies the migrated workspace once, refusing a queued autosave and ack while the first write is pending', async () => {
    await put(legacy, old)
    let resume!: () => void, started!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    const writing = new Promise<void>(resolve => { started = resolve })
    const write = vi.fn<typeof writeJsonAtomic>(async (...args) => { started(); await gate; await writeJsonAtomic(...args) })
    const sql = store({ write })
    const first = sql.load(), second = sql.load()
    await writing
    const refused = blocked(sql)
    resume()
    await refused
    const loaded = await first
    expect(await second).toEqual(loaded)
    expect(loaded.state).toEqual(state(1200))
    expect(write).toHaveBeenCalledOnce()
    expect(await read(sqlLayoutName)).toEqual({ ...loaded.state, pending: loaded.pending })
  })

  it('keeps converted state read-only after the initial write fails, then retries without losing the notice', async () => {
    await put(legacy, old)
    await put(migrationMarker, previous)
    const sql = store({ write: interrupted })
    const [first] = await Promise.all([sql.load(), blocked(sql)])
    expect(first).toMatchObject({ state: state(1200), warning: expect.stringMatching(/restart/i), readOnly: true })
    expect(first.pending).toBeUndefined()
    await blocked(sql)
    expect(await read(migrationMarker)).toEqual(previous)
    expect(await readdir(directory)).not.toContain(sqlLayoutName)
    expect(await store().load()).toMatchObject({ state: state(1200), pending: { seed: 0.34, report } })
    expect(await read(migrationMarker)).toEqual(completed)
  })

  it('keeps v4 authoritative if only completion failed and appends once on restart', async () => {
    await put(legacy, old)
    await put(migrationMarker, previous)
    const sql = store({ record: interrupted })
    const loaded = await sql.load()
    expect(loaded.warning).toMatch(/restart/i)
    expect(await read(migrationMarker)).toEqual(previous)
    await sql.save(current)
    await put(legacy, '{')
    expect(await store().load()).toMatchObject({ state: current, pending: loaded.pending })
    expect(await read(migrationMarker)).toEqual(completed)
    expect(await text(legacy)).toBe('{')
  })

  it.each(['layout', 'backup', 'repair', 'append'])('never replays an old session or layout after interrupted corrupt-marker %s', async stop => {
    const sessionName = join(profileFiles.session.legacy, 'session.json')
    const session = { version: 1, savedAt: '2026-04-01T00:00:00.000Z', activeIndex: 0,
      documents: [{ name: 'Old.sql', kind: 'sql', dirty: true, eol: 'lf', text: 'select 1' }] }
    await mkdir(path(profileFiles.session.legacy))
    await put(sessionName, session)
    await put(migrationMarker, '{')
    await put(legacy, old)
    const stages = ['layout', 'backup', 'repair', 'append']
    const seen: string[] = []
    const step = (name: string) => { seen.push(name); if (name === stop) throw new Error('Interrupted ' + name) }
    const sql = store({
      write: async (...args) => { step('layout'); await writeJsonAtomic(...args) },
      record: (file, marker) => recordEditorOutput(file, marker,
        async (...args) => { step(seen.includes('repair') ? 'append' : 'repair'); await writeBytesAtomic(...args) },
        async file => { step('backup'); await copyForQuarantine(file) })
    }, migrate())
    if (stop === 'backup') {
      await expect(sql.load()).rejects.toThrow(/restart/i)
      await blocked(sql)
    } else expect(await sql.load()).toMatchObject({ state: empty, warning: expect.stringMatching(/restart/i) })
    expect(seen).toEqual(stages.slice(0, stages.indexOf(stop) + 1))
    if (stop === 'append') expect(await read(migrationMarker)).toEqual({ version: 1, done: migrationSteps })
    else expect(await text(migrationMarker)).toBe('{')
    if (stop !== 'layout') expect(await read(sqlLayoutName)).toEqual(empty)
    expect(await backups(migrationMarker)).toEqual(stop === 'repair' || stop === 'append' ? ['{'] : [])
    expect((await store({}, migrate()).load()).state).toEqual(empty)
    expect(await read(migrationMarker)).toEqual({ version: 1, done: [...migrationSteps, 'editorOutput'] })
    expect(await backups(migrationMarker)).toContain('{')
    expect(await readdir(profile)).not.toContain(profileFiles.session.current)
    expect(await read(sessionName)).toEqual(session)
    expect(await read(legacy)).toEqual(old)
  })
})

describe('Main-owned SQL upgrade metadata', () => {
  it('preserves a seed and all 20 long names in the pending report until acknowledged', async () => {
    const dropped = Array.from({ length: 20 }, (_, i) => i.toString().padStart(2, '0') + '界'.repeat(62))
    await put(legacy, { ...old, saved: dropped.map(name => ({ id: randomUUID(), name, layout: null })) })
    const sql = store()
    const loaded = await sql.load()
    expect(loaded.pending).toMatchObject({ seed: pending.seed, report: { ...report, dropped } })
    await sql.save(current)
    expect((await store().load()).pending).toEqual(loaded.pending)
  })

  it.each(['bad seed', 'empty', 'unknown key', 'too many names', 'oversized name', 'deep nesting'])('backs up a %s before repairing only metadata', async mistake => {
    const invalid = {
      'bad seed': { ...pending, seed: 1 }, empty: { id: pending.id }, 'unknown key': { ...pending, value: 1 },
      'too many names': { ...pending, report: { ...report, dropped: Array(100_000).fill(0) } },
      'oversized name': { ...pending, report: { ...report, dropped: [' '.repeat(12_000) + 'Broken'] } },
      'deep nesting': null
    }[mistake]
    const raw = JSON.stringify({ ...current, pending: invalid }).replace('"pending":null', '"pending":' + '['.repeat(12_000) + ']'.repeat(12_000))
    await put(sqlLayoutName, raw)
    await put(legacy, old)
    const loaded = await store().load()
    expect(loaded.state).toEqual(current)
    expect(loaded.warning).toMatch(/backed up/i)
    expect(loaded.pending).toBeUndefined()
    expect(await backups(sqlLayoutName)).toEqual([raw])
    expect(await read(sqlLayoutName)).toEqual(current)
    expect((await store().load()).warning).toBeUndefined()
  })

  it.each(['backup', 'write'])('keeps the original file after a failed metadata %s and retries on restart', async part => {
    const original = JSON.stringify({ ...current, pending: { ...pending, id: 'bad' } })
    await put(sqlLayoutName, original)
    await put(migrationMarker, previous)
    const sql = store(part === 'backup' ? { preserve: interrupted } : { write: interrupted })
    if (part === 'backup') await expect(sql.load()).rejects.toThrow(/restart/i)
    else expect(await sql.load()).toMatchObject({ state: current, readOnly: true })
    await blocked(sql)
    expect(await text(sqlLayoutName)).toBe(original)
    expect(await read(migrationMarker)).toEqual(previous)
    expect((await store().load()).state).toEqual(current)
    expect(await read(sqlLayoutName)).toEqual(current)
    expect(await read(migrationMarker)).toEqual(completed)
  })

  it('rejects injected metadata, stale and invalid acknowledgements, and mutations of the loaded snapshot', async () => {
    await put(sqlLayoutName, { ...current, pending })
    const write = vi.fn(writeJsonAtomic)
    const sql = store({ write })
    const snapshot = await sql.load()
    snapshot.state.current = null
    snapshot.pending!.report!.dropped.length = 0
    await expect(sql.save({ ...empty, pending })).rejects.toThrow()
    await expect(sql.save({ ...old, saved: [] })).rejects.toThrow()
    for (const invalid of [{ id: 'no', part: 'seed' }, { id: pending.id, part: 'both' }, { id: pending.id, part: 'seed', report }]) {
      await expect(sql.acknowledge(invalid)).rejects.toThrow()
    }
    await sql.acknowledge({ id: randomUUID(), part: 'report' })
    expect(await sql.load()).toMatchObject({ state: current, pending })
    expect(write).not.toHaveBeenCalled()
  })

  it.each(['seed', 'report'])('serializes concurrent load, save and %s acknowledgement across restarts', async part => {
    await put(sqlLayoutName, { ...current, pending })
    const sql = store()
    await sql.load()
    const first = { id: pending.id, part }
    const last = { ...first, part: part === 'seed' ? 'report' : 'seed' }
    const remaining = part === 'seed' ? { id: pending.id, report } : { id: pending.id, seed: pending.seed }
    const [, , snapshot] = await Promise.all([sql.save(state(900)), sql.acknowledge(first), sql.load(), sql.acknowledge(first), sql.save(state(800))])
    expect(snapshot).toMatchObject({ state: state(900), pending: remaining })
    expect(await read(sqlLayoutName)).toEqual({ ...state(800), pending: remaining })
    const restart = store()
    expect((await restart.load()).pending).toEqual(remaining)
    await Promise.all([restart.acknowledge(last), restart.save(current), restart.acknowledge(last)])
    expect(await read(sqlLayoutName)).toEqual(current)
    expect((await store().load()).pending).toBeUndefined()
  })

  it('does not commit failed saves or acknowledgements to memory and recovers the queue', async () => {
    await put(sqlLayoutName, { ...current, pending })
    const write = vi.fn(writeJsonAtomic).mockImplementationOnce(interrupted).mockImplementationOnce(interrupted)
    const sql = store({ write })
    await sql.load()
    const ack = { id: pending.id, part: 'report' }
    await expect(sql.save(empty)).rejects.toThrow('Interrupted')
    await expect(sql.acknowledge(ack)).rejects.toThrow('Interrupted')
    expect(await sql.load()).toMatchObject({ state: current, pending })
    expect(await store().load()).toMatchObject({ state: current, pending })
    await sql.save(state(1000))
    expect(await read(sqlLayoutName)).toEqual({ ...state(1000), pending })
    await sql.acknowledge(ack)
    expect(await read(sqlLayoutName)).toEqual({ ...state(1000), pending: { id: pending.id, seed: pending.seed } })
  })

  it('imports v1–4, exports v4 alone and keeps pending data out of both formats', async () => {
    await put(sqlLayoutName, { ...current, pending })
    const sql = store()
    await sql.load()
    const file = sqlLayoutFile(current.current)
    for (const version of [1, 2, 3, 4]) {
      await put(exported, { ...file, version, layout: version === 2 || version === 3 ? old.current : current.current })
      expect(await sql.import(path(exported))).toEqual(version === 2 || version === 3 ? state(1200).current : current.current)
    }
    for (const invalid of [{ ...file, pending }, { ...file, version: 5 }, { ...current, pending }]) {
      await put(exported, invalid)
      await expect(sql.import(path(exported))).rejects.toThrow()
    }
    await sql.export(path(exported), current.current)
    await expect(sql.export(path(exported), old.current as typeof current.current)).rejects.toThrow()
    expect(await read(exported)).toEqual(file)
    expect(await read(sqlLayoutName)).toEqual({ ...current, pending })
  })
})
