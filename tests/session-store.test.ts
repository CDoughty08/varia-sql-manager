import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { encodeReloadSession, legacyBigQueryExtraProjects, restoreSessionDocuments, SessionStore, sessionCapMessage, sessionWriteSchema, storedSessionSchema, type SessionInput, type SessionRecordDocument } from '../src/main/session-store'
import { ConnectionWorkspaceSealer } from '../src/main/connection-workspace-seal'
import { testCipher } from '../src/main/secret-cipher'
import * as jsonFile from '../src/main/json-file'
import { maxSqlFileBytes, SqlFileStore } from '../src/main/sql-files'
import { saveDefaultPath } from '../src/main/file-names'
import { cleanTabName, documentMaxChars, sessionLimits, tabNameChars } from '../src/shared/files/session'
import { connectionDefaults } from '../src/shared/connections'
import { connectionWorkspaceSchema } from '../src/shared/connection-targets'

let directory: string, folder: string
beforeEach(async () => {
  await mkdir('artifacts', { recursive: true })
  directory = await mkdtemp(join(resolve('artifacts'), 'session-test-'))
  folder = join(directory, 'Session')
})
afterEach(async () => {
  vi.restoreAllMocks()
  expect(directory.startsWith(resolve('artifacts') + sep)).toBe(true)
  await rm(directory, { recursive: true, force: true })
})
const posix = process.platform !== 'win32'
const files = async () => (await readdir(folder).catch(() => [] as string[])).sort()
const tabs: SessionInput = {
  activeIndex: 1,
  documents: [
    { name: 'SQLQuery2.sql', kind: 'sql', eol: 'crlf', dirty: true, pinned: true, text: 'SELECT 2', server: 'sql01', database: 'Sales' },
    { name: 'Month end', baseName: 'SQLQuery3.sql', kind: 'sql', eol: 'lf', dirty: false, text: 'SELECT 3' },
    { name: 'orders.sql', kind: 'sql', eol: 'crlf', dirty: false, path: 'C:\\Queries\\orders.sql' },
    { name: 'value.xml', kind: 'xml', eol: 'lf', dirty: false, text: '<a/>' }
  ]
}

describe('the hot exit session store', () => {
  it('a save supersedes kept text and closing another restored tab retires just its slot after a crash', async () => {
    const session = new SessionStore(folder), saved = randomUUID(), closed = randomUUID()
    const path = join(directory, 'changed.sql')
    const groups = { root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0, 1, 2], active: 1 }] },
      orientation: 'HORIZONTAL' as const, width: 800, height: 600, activeGroup: 0 }
    const documents = [
      { ...tabs.documents[1], recoveryId: closed, dirty: true },
      { ...tabs.documents[0], recoveryId: saved, path, fileSha256: 'a'.repeat(64) },
      tabs.documents[3]
    ]
    await session.write({ documents, activeIndex: 1, groups }, 1)
    await session.take(true)
    session.restored()
    await writeFile(path, 'SELECT 42')
    await session.settleDocument(saved, { path, name: 'changed.sql' })
    await session.settleDocument(closed)
    const restarted = (await new SessionStore(folder).take(true))!
    expect(restarted.documents).toHaveLength(2)
    expect(restarted.documents[0]).toMatchObject({ name: 'changed.sql', path, recoveryId: saved, dirty: false, pinned: true })
    expect(restarted.documents[0].text).toBeUndefined()
    expect(restarted.documents[0].fileSha256).toBeUndefined()
    expect((await new SqlFileStore().read(restarted.documents[0].path!)).content).toBe('SELECT 42')
    expect(restarted.documents[1]).toEqual(tabs.documents[3])
    expect(restarted).toMatchObject({ activeIndex: 0, groups: { root: { children: [{ views: [0, 1], active: 0 }] } } })
  })

  it('warns about a changed file while retaining unsaved text and the original overwrite check', async () => {
    const path = join(directory, 'changed.sql'), files = new SqlFileStore()
    await writeFile(path, 'SELECT 1')
    const first = new SqlFileStore()
    const baseline = first.sessionFile((await first.read(path)).id)!
    await writeFile(path, 'SELECT 3')
    const file = (await files.register(path, 'sql', { baseSha256: baseline.fileSha256 }))!
    const document: SessionRecordDocument = { kind: 'sql', eol: 'lf', dirty: true, name: file.name, text: 'SELECT 2', ...baseline }
    const restored = await restoreSessionDocuments({
      activeIndex: 0, documents: [document],
      reopen: async () => ({ ...document, text: 'SELECT 2', file }),
      changedOnDisk: fileId => files.changedAtRestore(fileId)
    })
    expect(restored.problems[0]).toContain('changed.sql has changed on disk')
    expect(restored.documents[0].text).toBe('SELECT 2')
    expect(await files.changedOnDisk(file.id)).toBe(true)
  })

  it('keeps each text tab’s own AutoRecover id through a normal start and a crash restart', async () => {
    const ids = [randomUUID(), randomUUID()]
    const documents = ids.map(recoveryId => ({ ...tabs.documents[0], recoveryId }))
    const request = sessionWriteSchema.parse({ documents, activeIndex: 1 })
    await new SessionStore(folder).write({ documents: request.documents, activeIndex: request.activeIndex }, 1)
    for (let start = 0; start < 2; start++) {
      expect((await new SessionStore(folder).take(true))?.documents).toEqual(documents)
    }
    for (const id of ['../outside', ids[0], 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA']) {
      expect(sessionWriteSchema.safeParse({ ...request, documents: [documents[0], { ...documents[1], recoveryId: id }] }).success).toBe(false)
    }
  })

  it('round-trips optional bounded query positions, rejecting non-query and private editor state at both boundaries', async () => {
    const position = { line: 2, column: 4, firstLine: 1 }
    const query = { ...tabs.documents[1], position }
    const split = { ...query, multiMode: 'cross' as const, crossView: 'split' as const, multiTargets: [], secondaryPosition: { line: 3, column: 1, firstLine: 2 } }
    const request = { activeIndex: 0, documents: [query, split] }
    const store = new SessionStore(folder)
    const { activeIndex, documents } = sessionWriteSchema.parse(request)
    await store.write({ activeIndex, documents }, 1)
    const restored = await new SessionStore(folder).take(true)
    expect(restored?.documents).toEqual(request.documents)
    for (const invalid of [
      { ...query, position: { ...position, line: 0 } },
      { ...query, position: { ...position, firstLine: 1.5 } },
      { ...query, position: { ...position, column: documentMaxChars.sql + 2 } },
      { ...query, position: { ...position, selection: 'private' } },
      { ...query, kind: 'xml' }, { ...split, crossView: 'file' }, { ...query, secondaryPosition: position }
    ]) {
      expect(sessionWriteSchema.safeParse({ ...request, documents: [invalid] }).success).toBe(false)
      expect(storedSessionSchema.safeParse({ ...restored, documents: [invalid] }).success).toBe(false)
    }
  })

  it('carries a known reservation through Reload Window before the first AutoRecover timer', () => {
    const id = crypto.randomUUID(), other = crypto.randomUUID()
    const session = { activeIndex: 0, documents: [
      { recoveryId: other, name: 'kept.sql', kind: 'sql' as const, eol: 'lf' as const, dirty: false, text: 'SELECT 1' }
    ] }
    expect(encodeReloadSession(session, [id], value => value === id).record.documents[0].recoveryId).toBe(id)
    expect(encodeReloadSession(session, [other], value => value === id).record.documents[0].recoveryId).toBeUndefined()
  })

  it('remaps reload recovery copies when main cannot reopen a preceding unpinned file', () => {
    const checkpoint = encodeReloadSession({ activeIndex: 1, documents: [
      { name: 'gone.sql', kind: 'sql', eol: 'lf', dirty: false },
      { name: 'kept.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT fresh' }
    ] }, ['gone-copy', 'kept-copy'])
    expect(checkpoint.record.documents.map(document => document.name)).toEqual(['kept.sql'])
    expect(checkpoint.record.activeIndex).toBe(0)
    expect(checkpoint.recoveryIds).toEqual(['kept-copy'])
  })

  it.each(['session.json', 'previous.json'])('preserves %s after a temporary read failure instead of replacing or clearing it', async file => {
    const store = new SessionStore(folder)
    await store.write(tabs, 1)
    if (file === 'previous.json') await store.take(true)
    const path = join(folder, file), before = await readFile(path, 'utf8'), originalRead = jsonFile.readJsonFile
    const read = vi.spyOn(jsonFile, 'readJsonFile').mockImplementation((requested, limit) => requested === path
      ? Promise.reject(new Error('Temporary access failure.')) : originalRead(requested, limit))
    await expect(store.take(true)).rejects.toThrow('Temporary access failure.')
    await expect(store.write({ activeIndex: 0, documents: [tabs.documents[1]] }, 2)).rejects.toThrow('Temporary access failure.')
    await expect(store.clear()).rejects.toThrow('Temporary access failure.')
    expect(await readFile(path, 'utf8')).toBe(before)
    read.mockRestore()
    expect((await store.take(true))?.documents).toEqual(tabs.documents)
  })

  it('preserves invalid bytes when quarantine is temporarily unavailable and retries safely', async () => {
    await mkdir(folder, { recursive: true })
    const path = join(folder, 'session.json'), before = '{ invalid but unrecovered'
    await writeFile(path, before)
    const store = new SessionStore(folder), quarantine = vi.spyOn(jsonFile, 'quarantine').mockRejectedValue(new Error('Temporary rename failure.'))
    await expect(store.take(true)).rejects.toThrow('Temporary rename failure.')
    await expect(store.write(tabs, 1)).rejects.toThrow('Temporary rename failure.')
    await expect(store.clear()).rejects.toThrow('Temporary rename failure.')
    expect(await readFile(path, 'utf8')).toBe(before)
    quarantine.mockRestore()
    await store.write(tabs, 2)
    const preserved = (await files()).find(name => name.startsWith('session.json.invalid-'))!
    expect(await readFile(join(folder, preserved), 'utf8')).toBe(before)
    expect((await store.take(true))?.documents).toEqual(tabs.documents)
  })

  it('does not replace an unrecovered previous checkpoint while taking a newer valid session', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 1)
    const current = await readFile(join(folder, 'session.json'), 'utf8')
    const previous = '{ unrecovered previous checkpoint'
    await writeFile(join(folder, 'previous.json'), previous)
    const quarantine = vi.spyOn(jsonFile, 'quarantine').mockRejectedValue(new Error('Temporary rename failure.'))
    await expect(store.take(true)).rejects.toThrow('Temporary rename failure.')
    expect(await readFile(join(folder, 'session.json'), 'utf8')).toBe(current)
    expect(await readFile(join(folder, 'previous.json'), 'utf8')).toBe(previous)
    quarantine.mockRestore()
    expect((await store.take(true))?.documents).toEqual(tabs.documents)
  })

  it('sets an unrestored session aside once, dated now, on the next close that writes or clears', async () => {
    let now = new Date('2026-01-01T00:00:00Z')
    const store = new SessionStore(folder, { now: () => now })
    await store.write(tabs, 1)
    const unrestored = await readFile(join(folder, 'session.json'), 'utf8')
    await utimes(join(folder, 'session.json'), new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'))
    const read = vi.spyOn(jsonFile, 'readJsonFile').mockRejectedValueOnce(new Error('Antivirus held the file.'))
    await expect(store.take(true)).rejects.toThrow('Antivirus held the file.')
    read.mockRestore()
    const later: SessionInput = { activeIndex: 0, documents: [{ name: 'Later.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 9' }] }
    await store.write(later, 2)
    const aside = async () => (await files()).filter(name => /^session\.json\.invalid-/.test(name))
    expect(await aside()).toHaveLength(1)
    expect(await readFile(join(folder, (await aside())[0]), 'utf8')).toBe(unrestored)
    // Dated when it was set aside, so a purge a day later (with a week's retention) keeps it.
    now = new Date('2026-01-02T00:00:00Z')
    await store.purge(Promise.resolve(7))
    expect(await aside()).toHaveLength(1)
    // A retried close replaces its own file as usual instead of setting it aside again.
    await store.write(tabs, 2)
    expect(await aside()).toHaveLength(1)
  })

  it('sets an unrestored session aside when the close keeps nothing, and leaves an acknowledged one to the usual rules', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 1)
    vi.spyOn(jsonFile, 'readJsonFile').mockRejectedValueOnce(new Error('Antivirus held the file.'))
    await expect(store.take(true)).rejects.toThrow('Antivirus held the file.')
    vi.mocked(jsonFile.readJsonFile).mockRestore()
    await store.clear()
    expect((await files()).filter(name => /^session\.json\.invalid-/.test(name))).toHaveLength(1)
    await store.write(tabs, 1)
    expect((await store.take(true))?.documents).toEqual(tabs.documents)
    store.restored()
    await store.clear()
    expect((await files()).filter(name => /\.invalid-/.test(name))).toHaveLength(1)
    expect(await files()).not.toContain('previous.json')
  })

  it('skips reading session.json and previous.json in write() and clear() when unrestored is false', async () => {
    const store = new SessionStore(folder)
    const read = vi.spyOn(jsonFile, 'readJsonFile')
    // Initial write on a fresh store (unrestored === false) reads nothing.
    await store.write(tabs, 1)
    expect(read).not.toHaveBeenCalled()
    // After take() + restored(), previous.json sits on disk, yet write() and clear() must not read or parse it.
    expect((await store.take(true))?.documents).toEqual(tabs.documents)
    store.restored()
    read.mockClear()
    await store.write({ activeIndex: 0, documents: [tabs.documents[0]] }, 2)
    expect(read).not.toHaveBeenCalled()
    await store.clear()
    expect(read).not.toHaveBeenCalled()
    expect(await files()).toEqual([])
  })

  it('keeps a cancelled close out of a reload, but for the next start', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 4)
    await store.release(3)
    expect(store.keptBy(4)).toBe(true)
    // The page stays open and its user closes these tabs: a reload of this process must not bring them back.
    await store.release(4)
    expect(store.keptBy(4)).toBe(false)
    expect(await store.take(false)).toBeUndefined()
    // A process that dies before another close still reopens them next start.
    expect((await new SessionStore(folder).take(true))?.documents).toEqual(tabs.documents)
  })

  it('removes the file of a cancelled close when it cannot move it, so a reload still does not reopen it', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 4)
    vi.spyOn(jsonFile, 'replaceFile').mockRejectedValueOnce(new Error('Sharing violation.'))
    await store.release(4)
    expect(store.keptBy(4)).toBe(false)
    expect(jsonFile.replaceFile).toHaveBeenCalled()
    expect(await files()).not.toContain('session.json')
    expect(await files()).not.toContain('previous.json')
  })

  const workspace = () => connectionWorkspaceSchema.parse({ version: 1, targets: [
    { id: randomUUID(), options: { ...connectionDefaults('win32'), server: 'sql01' }, details: { displayName: 'Production', environment: 'Production', autoReconnect: 'off' }, inExplorer: true, resumeWanted: false },
    { id: randomUUID(), options: { ...connectionDefaults('win32'), server: 'sql01' }, details: {}, inExplorer: false, resumeWanted: true }
  ] })

  it('never reopens a file saved for another target on its previous connection after a crash', async () => {
    const targets = workspace(), [first, second] = targets.targets
    const store = new SessionStore(folder)
    const original = { targetId: first.id, attachWanted: true, database: 'Sales' }
    const multi = { provider: 'sqlserver' as const, ...original, enabled: true }
    const same = randomUUID(), changed = randomUUID(), group = randomUUID(), switched = randomUUID()
    const path = join(directory, 'saved.sql')
    await store.write({ activeIndex: 0, workspace: targets, documents: [
      { ...tabs.documents[0], ...original, recoveryId: same },
      { ...tabs.documents[2], ...original, path, recoveryId: changed },
      { ...tabs.documents[1], multiMode: 'same', multiTargets: [multi], recoveryId: group },
      { ...tabs.documents[0], ...original, recoveryId: switched }
    ] }, 1)
    await store.take(true)
    store.restored()
    await store.settleDocument(same, { path: join(directory, 'same.sql'), name: 'same.sql' }, original)
    await store.settleDocument(changed, { path, name: 'saved.sql' }, { ...original, targetId: second.id })
    await store.settleDocument(group, { path: join(directory, 'multi.sql'), name: 'multi.sql' },
      { multiMode: 'same', multiTargets: [{ ...multi, database: 'Reports' }] })
    await store.settleDocument(switched, { path: join(directory, 'bq.sql'), name: 'bq.sql' }, { provider: 'bigquery' })
    const restarted = (await new SessionStore(folder).take(true))!
    expect(restarted.documents[0]).toMatchObject(original)
    expect(restarted.documents[1].targetId).toBeUndefined()
    expect(restarted.documents[1].attachWanted).toBeUndefined()
    expect(restarted.documents[2]).toMatchObject({ multiMode: 'same', multiTargets: [] })
    expect(restarted.documents[3].targetId).toBeUndefined()
    expect(restarted.documents[3].provider).toBe('bigquery')
  })

  it('round-trips distinct unresolved targets, per-query databases and deliberate query disconnects across repeated starts', async () => {
    const targets = workspace(), [first, second] = targets.targets
    const session: SessionInput = { activeIndex: 0, workspace: targets, documents: [
      { ...tabs.documents[0], targetId: first.id, database: 'Sales', attachWanted: true },
      { ...tabs.documents[1], targetId: first.id, database: 'Reports', attachWanted: false },
      { ...tabs.documents[0], targetId: second.id, database: '', attachWanted: true }
    ] }
    await new SessionStore(folder).write(session, 1)
    for (let start = 0; start < 3; start++) {
      const store = new SessionStore(folder), restored = await store.take(true)
      expect(restored).toMatchObject({ version: 5, ...session })
      expect(restored?.workspace?.targets.map(target => target.id)).toEqual([first.id, second.id])
      expect(JSON.stringify(restored)).not.toMatch(/connectionId|sessionId|lifecycle|password|accessToken/)
      await store.write(restored!, start + 2)
    }
  })

  it('keeps a target workspace when no query tabs are open', async () => {
    const targets = workspace()
    await new SessionStore(folder).write({ activeIndex: -1, documents: [], workspace: targets }, 1)
    expect(await new SessionStore(folder).take(true)).toMatchObject({ documents: [], workspace: targets })
  })

  it('migrates version 1 as display hints without guessing a target or attachment intent', async () => {
    await mkdir(folder, { recursive: true })
    const legacy = { version: 1, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 0, documents: [tabs.documents[0]] }
    await writeFile(join(folder, 'session.json'), JSON.stringify(legacy))
    const restored = await new SessionStore(folder).take(true)
    expect(restored).toEqual({ ...legacy, version: 5 })
    expect(restored?.documents[0]).not.toHaveProperty('targetId')
    expect(restored?.documents[0]).not.toHaveProperty('attachWanted')
    expect(restored).not.toHaveProperty('workspace')
  })

  it('rejects dangling associations, partial attachment fields, value-document targets and secret workspace fields', async () => {
    const targets = workspace(), document = { ...tabs.documents[0], targetId: targets.targets[0].id, attachWanted: true }
    const session = { activeIndex: 0, workspace: targets, documents: [document] }
    expect(sessionWriteSchema.safeParse(session).success).toBe(true)
    for (const invalid of [
      { ...session, workspace: undefined },
      { ...session, documents: [{ ...document, targetId: randomUUID() }] },
      { ...session, documents: [{ ...document, attachWanted: undefined }] },
      { ...session, documents: [{ ...document, targetId: undefined }] },
      { ...session, documents: [{ ...document, database: undefined }] },
      { ...session, documents: [{ ...document, kind: 'xml' }] },
      { ...session, workspace: { ...targets, targets: [{ ...targets.targets[0], options: { ...targets.targets[0].options, password: 'secret' } }] } },
      { ...session, workspace: { ...targets, targets: [{ ...targets.targets[0], lifecycle: { state: 'connected', handle: { id: randomUUID(), generation: 1 } } }] } }
    ]) expect(sessionWriteSchema.safeParse(invalid).success).toBe(false)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'session.json'), JSON.stringify({ ...session, version: 2, savedAt: '2026-11-04T09:00:00.000Z', documents: [{ ...document, targetId: randomUUID() }] }))
    expect(await new SessionStore(folder).take(true)).toBeUndefined()
    expect((await files()).some(name => name.startsWith('session.json.invalid-'))).toBe(true)
  })

  it('keeps a single group’s requested shelf heights through the disk session checkpoint', async () => {
    const groups = {
      root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0, tabRows: { pinned: 3, unpinned: 80 } }] },
      orientation: 'HORIZONTAL' as const, width: 800, height: 600, activeGroup: 0
    }
    const store = new SessionStore(folder)
    const parsedGroups = sessionWriteSchema.parse({ activeIndex: 0, documents: [tabs.documents[0]], groups })
    await store.write({ documents: parsedGroups.documents, activeIndex: parsedGroups.activeIndex, groups: parsedGroups.groups }, 1)
    const stored = JSON.parse(await readFile(join(folder, 'session.json'), 'utf8'))
    expect(stored.groups.root.children[0].tabRows).toEqual({ pinned: 3, unpinned: 80 })
    expect((await new SessionStore(folder).take(true))?.groups).toEqual(groups)
  })

  it('round-trips a plan larger than the SQL file limit without widening the limit for queries', async () => {
    const plan = { name: 'big.sqlplan', kind: 'sqlplan', eol: 'lf', dirty: true, pinned: true, text: 'x'.repeat(maxSqlFileBytes + 1) } as const
    const session = { activeIndex: 0, documents: [plan] }
    expect(sessionWriteSchema.safeParse({ ...session, documents: [{ ...plan, kind: 'sql' }] }).success).toBe(false)
    const store = new SessionStore(folder)
    const parsedPlan = sessionWriteSchema.parse(session)
    await store.write({ documents: parsedPlan.documents, activeIndex: parsedPlan.activeIndex }, 1)
    expect((await new SessionStore(folder).take(true))?.documents[0]).toEqual(plan)
  })

  it('keeps the tabs in order for the next start, which takes them once and keeps a copy until its own close', async () => {
    const store = new SessionStore(folder, { now: () => new Date('2026-11-04T09:00:00Z') })
    await store.write(tabs, 3)
    expect(store.keptBy(3)).toBe(true)
    expect(store.keptBy(4)).toBe(false)
    expect(await files()).toEqual(['session.json'])
    const stored = JSON.parse(await readFile(join(folder, 'session.json'), 'utf8'))
    expect(stored).toEqual({ version: 5, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 1, documents: tabs.documents })
    if (posix) {
      expect((await stat(folder)).mode & 0o777).toBe(0o700)
      expect((await stat(join(folder, 'session.json'))).mode & 0o777).toBe(0o600)
    }
    // The next run's first page takes it; it stays on disk as previous.json until that run closes.
    const next = new SessionStore(folder)
    expect(await next.take(true)).toMatchObject({ activeIndex: 1, documents: tabs.documents })
    expect(await files()).toEqual(['previous.json'])
    // A reload of that run's page does not reopen it again.
    expect(await next.take(false)).toBeUndefined()
    // A run that crashed after restoring it: the next process's first page reopens it again, and text is never lost.
    const afterCrash = new SessionStore(folder)
    expect((await afterCrash.take(true))?.documents.map(document => document.name)).toEqual(['SQLQuery2.sql', 'Month end', 'orders.sql', 'value.xml'])
    afterCrash.restored()
    // Its close keeps a new session in place of both.
    await afterCrash.write({ activeIndex: 0, documents: [tabs.documents[0]] }, 1)
    expect(await files()).toEqual(['session.json'])
    // A close with hot exit off clears everything.
    await afterCrash.clear()
    expect(await files()).toEqual([])
    expect(afterCrash.keptBy(1)).toBe(false)
    expect(await new SessionStore(folder).take(true)).toBeUndefined()
  })

  // sandbox-guard.ts's profilePathsRefused: a packaged smoke run's profile belongs to whoever started it.
  it('hands out no file path or baseline while paths are refused, from session.json or previous.json', async () => {
    const baseline = 'a'.repeat(64)
    const kept = { ...tabs, documents: [...tabs.documents, { name: 'edited.sql', kind: 'sql', eol: 'lf', dirty: true, path: 'C:\\Queries\\edited.sql', fileSha256: baseline, text: 'SELECT 5' } as const] }
    await new SessionStore(folder).write(kept, 1)
    const refusing = new SessionStore(folder, { pathsRefused: true })
    const taken = await refusing.take(true)
    // Every tab is still there, in order, with the text it kept: only the files are gone.
    expect(taken).toMatchObject({ activeIndex: 1, documents: kept.documents.map(({ name }) => ({ name })) })
    expect(taken?.documents.map(document => [document.path, document.fileSha256, document.text])).toEqual([[undefined, undefined, 'SELECT 2'], [undefined, undefined, 'SELECT 3'], [undefined, undefined, undefined], [undefined, undefined, '<a/>'], [undefined, undefined, 'SELECT 5']])
    expect(JSON.stringify(taken)).not.toContain('Queries')
    // The copy a crashed run leaves is the same file under another name.
    expect(JSON.stringify(await new SessionStore(folder, { pathsRefused: true }).take(true))).not.toContain('Queries')
    // The file itself is as it was written: a normal run still reopens the files.
    expect((await new SessionStore(folder).take(true))?.documents.map(document => document.path)).toEqual([undefined, undefined, 'C:\\Queries\\orders.sql', undefined, 'C:\\Queries\\edited.sql'])
  })

  it('drops a clean tab whose file main no longer knows, and moves the active index with the tabs that stay', async () => {
    const store = new SessionStore(folder)
    await store.write({ activeIndex: 2, documents: [{ name: 'gone.sql', kind: 'sql', eol: 'lf', dirty: false }, tabs.documents[0], tabs.documents[1]] }, 1)
    expect(await store.take(true)).toMatchObject({ activeIndex: 1, documents: [{ name: 'SQLQuery2.sql' }, { name: 'Month end' }] })
    await store.write({ activeIndex: 0, documents: [{ name: 'gone.sql', kind: 'sql', eol: 'lf', dirty: false }, tabs.documents[0]] }, 1)
    expect((await store.take(true))?.activeIndex).toBe(-1)
  })
  it('refuses to replace the session if a clean pin cannot reopen from its file', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 1)
    const before = await readFile(join(folder, 'session.json'), 'utf8')
    const pinnedFile = { name: 'gone.sql', kind: 'sql', eol: 'lf', dirty: false, pinned: true } as const
    await expect(store.write({ activeIndex: 0, documents: [pinnedFile] }, 2)).rejects.toThrow('Pinned tab “gone.sql”')
    await expect(store.write({ activeIndex: 0, documents: [{ ...pinnedFile, path: 'x'.repeat(sessionLimits.pathChars + 1) }] }, 2)).rejects.toThrow('Pinned tab “gone.sql”')
    expect(await readFile(join(folder, 'session.json'), 'utf8')).toBe(before)
  })

  it('keeps the editor groups with their documents, following them to their places and dropping a group left empty', async () => {
    const store = new SessionStore(folder)
    const gone = { name: 'gone.sql', kind: 'sql' as const, eol: 'lf' as const, dirty: false }
    const groups = { root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0] }, { type: 'leaf' as const, views: [2, 1], active: 1 }, { type: 'leaf' as const, views: [3] }] }, orientation: 'HORIZONTAL' as const, width: 800, height: 600, activeGroup: 1 }
    await store.write({ activeIndex: 1, documents: [gone, tabs.documents[0], tabs.documents[1], tabs.documents[3]], groups }, 1)
    expect(await store.take(true)).toMatchObject({ activeIndex: 0, groups: { root: { type: 'branch', children: [{ type: 'leaf', views: [1, 0], active: 0 }, { type: 'leaf', views: [2] }] }, activeGroup: 0 } })
    // Groups that name a tab the session does not hold are refused.
    expect(sessionWriteSchema.safeParse({ activeIndex: 0, documents: [tabs.documents[0]], groups: { ...groups, root: { type: 'branch', children: [{ type: 'leaf', views: [0] }, { type: 'leaf', views: [1] }] } } }).success).toBe(false)
  })

  it('refuses a session past its byte cap, writing nothing', async () => {
    const store = new SessionStore(folder, { totalBytes: 1024 })
    await expect(store.write({ activeIndex: 0, documents: [{ name: 'big.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'x'.repeat(2048) }] }, 1)).rejects.toThrow(sessionCapMessage)
    expect(await files()).toEqual([])
    expect(store.keptBy(1)).toBe(false)
  })

  it('keeps a file baseline only with a path and buffered text', async () => {
    const store = new SessionStore(folder), fileSha256 = '0'.repeat(64)
    const dirty = { ...tabs.documents[0], path: tabs.documents[2].path, fileSha256 }
    const clean = { ...tabs.documents[2], fileSha256 }
    await store.write({ activeIndex: 0, documents: [dirty, clean, tabs.documents[0]] }, 1)
    expect((await store.take(true))?.documents).toEqual([dirty, tabs.documents[2], tabs.documents[0]])
  })

  it('quarantines an unreadable or invalid session rather than reopen it', async () => {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'session.json'), '{ not json')
    expect(await new SessionStore(folder).take(true)).toBeUndefined()
    expect((await files()).every(name => /^session\.json\.invalid-[0-9a-f-]{36}\.json$/.test(name))).toBe(true)
    // A tab without text must have a clean file to reopen from.
    await writeFile(join(folder, 'session.json'), JSON.stringify({ version: 1, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 0, documents: [{ name: 'a.sql', kind: 'sql', eol: 'lf', dirty: true }] }))
    expect(await new SessionStore(folder).take(true)).toBeUndefined()
    expect((await files()).filter(name => name === 'session.json')).toEqual([])
  })

  it('purges quarantined sessions by Keep AutoRecover information for and interrupted writes always, keeping both sessions', async () => {
    const day = 86_400_000, now = Date.now()
    await mkdir(folder, { recursive: true })
    const old = `session.json.invalid-${randomUUID()}.json`, oldPrevious = `previous.json.invalid-${randomUUID()}.json`, recent = `session.json.invalid-${randomUUID()}.json`
    const interrupted = `.varia-${randomUUID()}.tmp`, oldJobs = `jobs.json.invalid-${randomUUID()}.json`
    for (const name of [old, oldPrevious, oldJobs, recent, interrupted, 'session.json', 'previous.json', 'notes.txt']) await writeFile(join(folder, name), 'SELECT 1')
    for (const name of [old, oldPrevious, oldJobs, 'session.json', 'previous.json', 'notes.txt']) await utimes(join(folder, name), new Date(now - 30 * day), new Date(now - 30 * day))
    await utimes(join(folder, recent), new Date(now - 3 * day), new Date(now - 3 * day))
    const store = new SessionStore(folder, { now: () => new Date(now) })
    await store.purge(Promise.reject(new Error('settings.json could not be read')))
    expect(await files()).toHaveLength(8)
    await store.purge(Promise.resolve(7))
    expect(await files()).toEqual(['notes.txt', 'previous.json', recent, 'session.json'].sort())
    await store.purge(Promise.resolve(2))
    expect(await files()).toEqual(['notes.txt', 'previous.json', 'session.json'])
    // A missing folder is nothing to purge.
    await rm(folder, { recursive: true })
    await store.purge(Promise.resolve(1))
  })

  it('purges the folder at startup after resolving retention outside the serial lock and deferring past session-take', async () => {
    const main = await readFile('src/main/index.ts', 'utf8')
    expect(main).toContain('const startupRetention = retentionDays(settings).catch(() => undefined)')
    expect(main).toContain('openSession.purge(Promise.resolve(days), { tempBeforeMs: startupTime })')
    expect(main).toContain('releaseSessionPurge?.()')
  })

  it('resolves keepDays before entering SessionStore serial lock and preserves temp files newer than tempBeforeMs', async () => {
    const store = new SessionStore(folder)
    await store.write(tabs, 1)
    const oldTmp = `.varia-${randomUUID()}.tmp`, liveTmp = `.varia-${randomUUID()}.tmp`
    await writeFile(join(folder, oldTmp), 'old-leftover')
    await writeFile(join(folder, liveTmp), 'live-write')
    const boundary = Date.now()
    await utimes(join(folder, oldTmp), new Date(boundary - 10_000), new Date(boundary - 10_000))
    await utimes(join(folder, liveTmp), new Date(boundary + 10_000), new Date(boundary + 10_000))
    let resolveDays!: (days: number) => void
    const purgeDone = store.purge(new Promise<number>(resolve => { resolveDays = resolve }), { tempBeforeMs: boundary })
    // take() completes immediately without waiting for slow keepDays to resolve.
    const taken = await store.take(true)
    expect(taken?.documents).toEqual(tabs.documents)
    resolveDays(7)
    await purgeDone
    expect(await files()).not.toContain(oldTmp)
    expect(await files()).toContain(liveTmp)
  })

  it('validates what the page sends: bounded names, kinds, ids and counts, and text unless a clean file reopens it', () => {
    const fileId = randomUUID(), valid = { activeIndex: 0, documents: [{ name: 'a.sql', kind: 'sql', eol: 'lf', dirty: false, fileId }] }
    expect(sessionWriteSchema.parse(valid)).toEqual(valid)
    const refused = (patch: object, document: object = {}) => sessionWriteSchema.safeParse({ ...valid, ...patch, documents: [{ ...valid.documents[0], ...document }] }).success
    expect(refused({}, { dirty: true })).toBe(false)
    expect(refused({}, { pinned: 'true' })).toBe(false)
    expect(refused({}, { fileId: undefined })).toBe(false)
    expect(refused({}, { name: '' })).toBe(false)
    expect(refused({}, { name: 'x'.repeat(sessionLimits.nameChars + 1) })).toBe(false)
    expect(refused({}, { baseName: 'x'.repeat(sessionLimits.nameChars + 1) })).toBe(false)
    expect(refused({}, { kind: 'tableDesigner' })).toBe(false)
    expect(refused({}, { fileId: 'C:/a.sql' })).toBe(false)
    expect(refused({}, { path: 'C:/a.sql' })).toBe(false)
    expect(refused({}, { fileSha256: '0'.repeat(64) })).toBe(false)
    expect(refused({}, { password: 'x' })).toBe(false)
    expect(refused({}, { server: 'x'.repeat(sessionLimits.serverChars + 1) })).toBe(false)
    expect(refused({}, { text: 'x'.repeat(4_194_305), kind: 'xml' })).toBe(false)
    expect(refused({ activeIndex: sessionLimits.documents })).toBe(false)
    expect(sessionWriteSchema.safeParse({ activeIndex: 0, documents: Array.from({ length: sessionLimits.documents + 1 }, () => valid.documents[0]) }).success).toBe(false)
    expect(sessionWriteSchema.safeParse({ ...valid, extra: true }).success).toBe(false)
    // Renderer session writes strictly reject legacy extraProjects on BigQuery workspace targets.
    expect(sessionWriteSchema.safeParse({
      activeIndex: -1, documents: [],
      workspace: {
        version: 1,
        targets: [{
          id: randomUUID(),
          options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', extraProjects: ['varia-beta'] },
          details: { autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true
        }]
      }
    }).success).toBe(false)
  })

  it('tolerates and extracts legacy BigQuery extraProjects in pre-upgrade session.json while preserving HMAC seal verification', async () => {
    await mkdir(folder, { recursive: true })
    const pinnedId = randomUUID(), unpinnedId = randomUUID(), ada = 'bigquery:user:ada@example.com'
    const cipher = {
      state: async () => ({ available: true, backend: 'dpapi' as const }),
      encrypt: async (text: string) => Buffer.from(text, 'utf8'),
      decrypt: async (data: Buffer) => ({ text: data.toString('utf8'), reEncrypt: false })
    }
    const sealer = new ConnectionWorkspaceSealer(cipher)
    // Pre-upgrade workspace payload with legacy extraProjects in original schema field order (after dataset, before authentication).
    const preUpgradeWorkspace = {
      version: 1 as const,
      targets: [
        {
          id: pinnedId,
          options: { provider: 'bigquery' as const, project: 'varia-alpha', dataset: 'sales', extraProjects: ['varia-beta', 'bigquery-public-data', 'varia-alpha'], authentication: 'gcloud' as const },
          details: { autoReconnect: 'inherit' as const }, inExplorer: true, resumeWanted: true,
          expectedPrincipal: { provider: 'bigquery' as const, project: 'varia-alpha', principal: ada }
        },
        {
          id: unpinnedId,
          options: { provider: 'bigquery' as const, project: 'varia-gamma', extraProjects: ['varia-delta'], authentication: 'gcloud' as const },
          details: { autoReconnect: 'inherit' as const }, inExplorer: true, resumeWanted: false
        }
      ]
    }
    const preUpgradeSeal = await sealer.seal(preUpgradeWorkspace as never)
    expect(preUpgradeSeal).toBeDefined()
    await writeFile(join(folder, 'session.json'), JSON.stringify({
      version: 3, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 0,
      documents: [{ name: 'q.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', targetId: pinnedId, provider: 'bigquery', database: 'sales', attachWanted: true }],
      workspace: preUpgradeWorkspace,
      seal: preUpgradeSeal
    }))
    const store = new SessionStore(folder)
    const taken = await store.take(true)
    expect(taken?.documents).toHaveLength(1)
    expect(taken?.workspace?.targets).toHaveLength(2)
    expect(taken?.workspace?.targets[0]?.options).toEqual({ provider: 'bigquery', project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' })
    expect(taken?.workspace?.targets[1]?.options).toEqual({ provider: 'bigquery', project: 'varia-gamma', authentication: 'gcloud' })
    // File was NOT quarantined (moved to previous.json as normal).
    expect(await files()).toEqual(['previous.json'])
    const legacyExtra = legacyBigQueryExtraProjects(taken)
    expect(legacyExtra?.get(pinnedId)).toEqual(['varia-beta', 'bigquery-public-data', 'varia-alpha'])
    expect(legacyExtra?.get(unpinnedId)).toEqual(['varia-delta'])
    // Passing legacyExtra lets ConnectionWorkspaceSealer verify the pre-upgrade HMAC seal and keep expectedPrincipal intact!
    const trusted = await sealer.trusted(taken!.workspace!, taken!.seal, legacyExtra)
    expect(trusted.targets[0]?.expectedPrincipal).toEqual({ provider: 'bigquery', project: 'varia-alpha', principal: ada })
    // A tampered seal still fails closed and strips expectedPrincipal!
    const tampered = await sealer.trusted(taken!.workspace!, { ...taken!.seal!, mac: '0'.repeat(64) }, legacyExtra)
    expect(tampered.targets[0]?.expectedPrincipal).toBeUndefined()
    // A post-upgrade sealed target with attacker-injected extraProjects MUST NOT verify against the post-upgrade MAC.
    const postUpgradeWorkspace = {
      version: 1 as const,
      targets: [
        {
          id: pinnedId,
          options: { provider: 'bigquery' as const, project: 'varia-alpha', dataset: 'sales', authentication: 'gcloud' as const },
          inExplorer: true, resumeWanted: true, details: { autoReconnect: 'inherit' as const },
          expectedPrincipal: { provider: 'bigquery' as const, project: 'varia-alpha', principal: ada }
        }
      ]
    }
    const postUpgradeSeal = await sealer.seal(postUpgradeWorkspace)
    expect(postUpgradeSeal).toBeDefined()
    const injectedExtra = new Map<string, readonly string[]>([[pinnedId, ['attacker-proj']]])
    const rejectedInjection = await sealer.trusted(postUpgradeWorkspace, postUpgradeSeal, injectedExtra)
    expect(rejectedInjection.targets[0]?.expectedPrincipal).toBeUndefined()
    // Oversized legacy extraProjects (> 16) quarantines instead of bypassing the pre-upgrade cap.
    const freshFolder = join(directory, 'SessionOversized')
    await mkdir(freshFolder, { recursive: true })
    await writeFile(join(freshFolder, 'session.json'), JSON.stringify({
      version: 3, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: -1, documents: [],
      workspace: {
        targets: [{
          id: unpinnedId,
          options: { provider: 'bigquery', project: 'varia-alpha', authentication: 'gcloud', extraProjects: Array.from({ length: 17 }, (_, i) => `varia-extra-${String(i).padStart(2, '0')}`) },
          inExplorer: true, resumeOnStartup: true
        }]
      }
    }))
    expect(await new SessionStore(freshFolder).take(true)).toBeUndefined()
    expect((await readdir(freshFolder)).some(name => name.startsWith('session.json.invalid-'))).toBe(true)
  })

  it('round-trips version 4 multiTargets (up to 32, paired or hint-only) and rejects invalid multi-server shapes', async () => {
    const targets = workspace(), [first] = targets.targets
    const multiDoc = {
      ...tabs.documents[0],
      multiMode: 'cross' as const,
      crossView: 'split' as const,
      multiTargets: [
        { targetId: first.id, attachWanted: true, provider: 'sqlserver' as const, database: 'Sales', enabled: true, lastServer: 'sql01' },
        { provider: 'bigquery' as const, database: 'd'.repeat(1024), enabled: false }
      ]
    }
    const maxTargets = Array.from({ length: 32 }, (_, i) => ({ provider: 'sqlserver' as const, database: `db${i}`, enabled: true }))
    const session: SessionInput = {
      activeIndex: 0,
      workspace: targets,
      documents: [multiDoc, { ...tabs.documents[0], multiMode: 'same', multiTargets: maxTargets }]
    }
    const store = new SessionStore(folder)
    await store.write(session, 1)
    const restored = await store.take(true)
    expect(restored).toMatchObject({ version: 5, ...session })
    expect(sessionWriteSchema.safeParse(session).success).toBe(true)
    for (const invalid of [
      { ...session, documents: [{ ...multiDoc, multiTargets: [...maxTargets, { provider: 'sqlserver', database: 'db32', enabled: true }] }] },
      { ...session, documents: [{ ...multiDoc, targetId: first.id, attachWanted: true }] },
      { ...session, documents: [{ ...multiDoc, jobKey: randomUUID() }] },
      { ...session, documents: [{ ...multiDoc, multiMode: 'same' as const, crossView: 'split' as const }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [{ ...multiDoc.multiTargets[0], connectionId: randomUUID() }] }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [{ ...multiDoc.multiTargets[0], jobKey: randomUUID() }] }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [multiDoc.multiTargets[0], { ...multiDoc.multiTargets[0], database: 'Other' }] }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [{ targetId: first.id, provider: 'sqlserver', database: 'Sales', enabled: true }] }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [{ targetId: randomUUID(), attachWanted: true, provider: 'sqlserver', database: 'Sales', enabled: true }] }] },
      { ...session, documents: [{ ...multiDoc, multiTargets: [{ provider: 'sqlserver', database: 'd'.repeat(129), enabled: true }] }] },
      { ...session, documents: [{ name: 'Agent', kind: 'agentJob', eol: 'lf', dirty: true, text: '{}', multiMode: 'same', multiTargets: [multiDoc.multiTargets[1]] }] }
    ]) expect(sessionWriteSchema.safeParse(invalid).success).toBe(false)
    // Version 3 files cannot carry multiTargets.
    const v3Folder = join(directory, 'SessionV3Multi')
    await mkdir(v3Folder, { recursive: true })
    await writeFile(join(v3Folder, 'session.json'), JSON.stringify({
      version: 3, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 0, documents: [multiDoc], workspace: targets
    }))
    expect(await new SessionStore(v3Folder).take(true)).toBeUndefined()
  })

  it('round-trips multi-window OS query popout split trees, all-popped-out layouts, and prunes emptied popout windows on dropped files', async () => {
    const winA = randomUUID(), winB = randomUUID()
    const crossDoc = {
      ...tabs.documents[0],
      multiMode: 'cross' as const,
      crossView: 'split' as const,
      multiTargets: [{ provider: 'sqlserver' as const, database: 'Sales', enabled: true }]
    }
    const groups = {
      root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0 }] },
      orientation: 'HORIZONTAL' as const,
      width: 800,
      height: 600,
      windows: [
        {
          id: winA,
          root: {
            type: 'branch' as const,
            children: [
              { type: 'leaf' as const, views: [1], active: 1, tabRows: { pinned: 2, unpinned: 3 } },
              { type: 'leaf' as const, views: [2], active: 2 }
            ]
          },
          orientation: 'HORIZONTAL' as const,
          width: 780,
          height: 540,
          activeGroup: 1,
          bounds: { x: 140, y: 90, width: 780, height: 540 }
        },
        {
          id: winB,
          root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [3], active: 3 }] },
          orientation: 'HORIZONTAL' as const,
          width: 640,
          height: 480,
          activeGroup: 0,
          bounds: { x: 960, y: 120, width: 640, height: 480 }
        }
      ],
      activeGroup: 2
    }
    const session: SessionInput = {
      activeIndex: 2,
      documents: [tabs.documents[0], tabs.documents[1], crossDoc, tabs.documents[3]],
      groups
    }
    const store = new SessionStore(folder)
    await store.write(session, 1)
    const restored = await store.take(true)
    expect(restored?.version).toBe(5)
    expect(restored?.groups).toEqual(groups)

    // All-popped-out layout (Main root has 0 groups, all tabs in OS query window) round-trips cleanly.
    const allPoppedGroups = {
      root: { type: 'branch' as const, children: [] },
      orientation: 'HORIZONTAL' as const,
      width: 800,
      height: 600,
      windows: [{
        id: winA,
        root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0 }] },
        orientation: 'HORIZONTAL' as const,
        width: 760,
        height: 560,
        activeGroup: 0,
        bounds: { x: 120, y: 80, width: 760, height: 560 }
      }],
      activeGroup: 0
    }
    await store.write({ activeIndex: 0, documents: [tabs.documents[0]], groups: allPoppedGroups }, 2)
    expect((await new SessionStore(folder).take(true))?.groups).toEqual(allPoppedGroups)

    // Dropping an unpinned file whose path is gone removes its emptied popout window and remaps surviving windows cleanly.
    const withGoneFile: SessionInput = {
      activeIndex: 2,
      documents: [
        tabs.documents[0],
        { name: 'gone.sql', kind: 'sql', eol: 'lf', dirty: false },
        tabs.documents[1]
      ],
      groups: {
        root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0 }] },
        orientation: 'HORIZONTAL' as const,
        width: 800,
        height: 600,
        windows: [
          {
            id: winA,
            root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [1], active: 1 }] },
            orientation: 'HORIZONTAL' as const,
            width: 760,
            height: 560,
            activeGroup: 0,
            bounds: { x: 100, y: 80, width: 760, height: 560 }
          },
          {
            id: winB,
            root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [2], active: 2 }] },
            orientation: 'HORIZONTAL' as const,
            width: 640,
            height: 480,
            activeGroup: 0,
            bounds: { x: 200, y: 100, width: 640, height: 480 }
          }
        ],
        activeGroup: 2
      }
    }
    await store.write(withGoneFile, 3)
    const pruned = await new SessionStore(folder).take(true)
    expect(pruned?.documents.map(doc => doc.name)).toEqual(['SQLQuery2.sql', 'Month end'])
    expect(pruned?.groups?.windows).toHaveLength(1)
    expect(pruned?.groups?.windows?.[0].id).toBe(winB)
    expect(pruned?.groups?.windows?.[0].root).toEqual({ type: 'branch', children: [{ type: 'leaf', views: [1], active: 1 }] })
    expect(pruned?.groups?.activeGroup).toBe(1)

    // encodeReloadSession keeps recoveryIds and groups.windows aligned when a preceding unpinned file is dropped.
    const reload = encodeReloadSession(withGoneFile, ['rec-0', 'rec-1', 'rec-2'])
    expect(reload.record.documents.map(doc => doc.name)).toEqual(['SQLQuery2.sql', 'Month end'])
    expect(reload.recoveryIds).toEqual(['rec-0', 'rec-2'])
    expect(reload.record.groups?.windows).toHaveLength(1)
    expect(reload.record.groups?.windows?.[0].id).toBe(winB)

    // sessionWriteSchema rejects a groups.windows leaf naming an out-of-range document index, and corrupt session.json quarantines.
    expect(sessionWriteSchema.safeParse({
      activeIndex: 0,
      documents: [tabs.documents[0]],
      groups: {
        ...allPoppedGroups,
        windows: [{ ...allPoppedGroups.windows[0], root: { type: 'branch', children: [{ type: 'leaf', views: [1] }] } }]
      }
    }).success).toBe(false)
    const corruptFolder = join(directory, 'SessionCorruptWin')
    await mkdir(corruptFolder, { recursive: true })
    await writeFile(join(corruptFolder, 'session.json'), JSON.stringify({
      version: 4, savedAt: '2026-11-04T09:00:00.000Z', activeIndex: 0, documents: [tabs.documents[0]],
      groups: { ...allPoppedGroups, windows: [{ ...allPoppedGroups.windows[0], bounds: { x: 100.5, y: 80, width: 760, height: 560 } }] }
    }))
    expect(await new SessionStore(corruptFolder).take(true)).toBeUndefined()
    expect((await readdir(corruptFolder)).some(name => name.startsWith('session.json.invalid-'))).toBe(true)
  })

  it('migrates v1–v4 golden fixtures cleanly to v5 with zero quarantine, preserving HMAC seals and sibling jobs.json', async () => {
    const targetId = randomUUID()
    const targets = connectionWorkspaceSchema.parse({
      version: 1,
      targets: [{
        id: targetId,
        options: { ...connectionDefaults('win32'), server: 'sql01', database: 'Sales', authentication: 'windows' },
        expectedPrincipal: { provider: 'sqlserver', authentication: 'windows', id: 'sid:9001' },
        details: { autoReconnect: 'on' },
        inExplorer: true,
        resumeWanted: true
      }]
    })
    const sealer = new ConnectionWorkspaceSealer(testCipher())
    const seal = await sealer.seal(targets)
    const goldens = [
      { version: 1, savedAt: '2026-09-01T00:00:00.000Z', activeIndex: 0, documents: [tabs.documents[0]] },
      { version: 2, savedAt: '2026-10-01T00:00:00.000Z', activeIndex: 0, documents: [{ ...tabs.documents[0], targetId, database: 'Sales', attachWanted: true }], workspace: targets, seal },
      { version: 3, savedAt: '2026-11-01T00:00:00.000Z', activeIndex: 0, documents: [{ name: 'BQ.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', provider: 'bigquery', jobKey: randomUUID() }], workspace: targets, seal },
      { version: 4, savedAt: '2026-12-01T00:00:00.000Z', activeIndex: 0, documents: [{ ...tabs.documents[0], targetId, database: 'Sales', attachWanted: true }], workspace: targets, seal, activeWorkspace: 'ssis', ssisWorkspace: { kind: 'solution', path: '/work/Legacy/Legacy.sln' } }
    ]
    for (const golden of goldens) {
      const dir = join(directory, `GoldenV${golden.version}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.json'), JSON.stringify(golden))
      await writeFile(join(dir, 'jobs.json'), '{"version":1,"jobs":[]}')
      const restored = await new SessionStore(dir).take(true)
      expect(restored?.version, `v${golden.version}`).toBe(5)
      expect((await readdir(dir)).some(name => name.includes('.invalid-')), `v${golden.version} zero quarantine`).toBe(false)
      expect(await readFile(join(dir, 'jobs.json'), 'utf8')).toBe('{"version":1,"jobs":[]}')
      if (golden.version >= 2) {
        const verified = await sealer.trusted(restored!.workspace!, restored!.seal)
        expect(verified.targets[0]?.expectedPrincipal).toEqual(targets.targets[0].expectedPrincipal)
      }
      if (golden.version === 4) {
        expect(restored?.ssisWorkspaces).toEqual([{ kind: 'solution', path: '/work/Legacy/Legacy.sln' }])
        expect(restored?.ssisActiveWorkspaceIndex).toBe(0)
      }
    }
  })
})

describe('tab names', () => {
  it('trims a rename, drops control characters and keeps at most 128 characters', () => {
    expect(cleanTabName('  Month end\r\n')).toBe('Month end')
    expect(cleanTabName('a\tb\u0000c')).toBe('a b c')
    expect(cleanTabName('x'.repeat(200))).toHaveLength(tabNameChars)
    expect(cleanTabName(' \n ')).toBe('')
  })
  it('suggests a renamed tab\'s name in Save As, beside its file, with the kind\'s extension', () => {
    const documents = join('home', 'Documents'), folder = join('q')
    expect(saveDefaultPath(undefined, 'SQLQuery2.sql', documents, 'sql')).toBe(join(documents, 'SQLQuery2.sql'))
    expect(saveDefaultPath(undefined, 'Month end', documents, 'sql')).toBe(join(documents, 'Month end.sql'))
    expect(saveDefaultPath(undefined, 'a/b: c', documents, 'sql')).toBe(join(documents, 'a_b_ c.sql'))
    expect(saveDefaultPath(join(folder, 'orders.sql'), 'orders.sql', documents, 'sql')).toBe(join(folder, 'orders.sql'))
    expect(saveDefaultPath(join(folder, 'orders.sql'), 'Orders by month', documents, 'sql')).toBe(join(folder, 'Orders by month.sql'))
    expect(saveDefaultPath(undefined, 'plan', documents, 'sqlplan')).toBe(join(documents, 'plan.sqlplan'))
  })
})

describe('restoreSessionDocuments (M37 bounded concurrency)', () => {
  const doc = (index: number, patch: Partial<SessionRecordDocument> = {}): SessionRecordDocument => ({
    name: `Query${index}.sql`, kind: 'sql', eol: 'lf', dirty: false, path: `/sql/q${index}.sql`, ...patch
  })

  it('reopens tabs with bounded concurrency while preserving exact tab order, activeIndex, places, problems cap, and single hoisted job load', async () => {
    const inputs = Array.from({ length: 40 }, (_, index) => doc(index, {
      dirty: index === 5,
      ...(index === 5 ? { text: 'SELECT 5' } : {}),
      ...(index % 7 === 0 ? { jobKey: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` } : {})
    }))
    let active = 0, peak = 0
    const pending: Array<() => void> = []
    const loadJobs = vi.fn(async () => true)
    const resultPromise = restoreSessionDocuments({
      documents: inputs,
      activeIndex: 5,
      concurrency: 4,
      loadJobs,
      jobsForKey: jobKey => [{ jobId: `job-${jobKey}`, project: 'proj-a', location: 'US', state: 'running', transaction: 'none', createdAt: 1 }],
      resumeReloaded: async (index, restored) => (index === 5 && restored.dirty ? 'rec-5' : undefined),
      reopen: async item => {
        active++
        peak = Math.max(peak, active)
        await new Promise<void>(resolve => { pending.push(resolve) })
        active--
        const index = Number(item.name.slice(5, -4))
        // Fail 35 tabs (> 32 cap) except 5, 14, 21, 28, 35 so we test both out-of-order completion and the 32-problem cap.
        if (![0, 5, 14, 21, 28].includes(index)) throw new Error(`missing-${index}`)
        return { name: item.name, kind: 'sql', eol: item.eol, text: `SELECT ${index}`, dirty: item.dirty, ...(item.jobKey ? { jobKey: item.jobKey } : {}) }
      }
    })
    // Release queued reopens in LIFO order to prove output order does not depend on completion order.
    while (pending.length || active > 0) {
      await Promise.resolve()
      const next = pending.pop()
      if (next) next()
      else await new Promise<void>(resolve => setImmediate(resolve))
    }
    const result = await resultPromise
    expect(peak).toBe(4)
    expect(loadJobs).toHaveBeenCalledTimes(1)
    expect(result.documents.map(d => d.name)).toEqual(['Query0.sql', 'Query5.sql', 'Query14.sql', 'Query21.sql', 'Query28.sql'])
    expect(result.activeIndex).toBe(1)
    expect(result.documents[1]?.recoveryId).toBe('rec-5')
    expect(result.documents[0]?.jobs?.[0]?.jobId).toBe('job-00000000-0000-4000-8000-000000000000')
    expect(result.documents[1]?.jobs).toBeUndefined()
    expect(Object.fromEntries(result.places)).toEqual({ 0: 0, 5: 1, 14: 2, 21: 3, 28: 4 })
    expect(result.problems).toHaveLength(32)
    expect(result.problems[0]).toBe('missing-1')
    expect(result.problems[31]).toBe('missing-36')
  })

  it('stops starting new reopens and skips resumeReloaded when cancelled mid-restore', async () => {
    const inputs = Array.from({ length: 12 }, (_, index) => doc(index, { dirty: true, text: `SELECT ${index}` }))
    let cancelled = false
    const started: number[] = []
    const resumed: number[] = []
    const result = await restoreSessionDocuments({
      documents: inputs,
      activeIndex: 0,
      concurrency: 2,
      cancelled: () => cancelled,
      resumeReloaded: async index => { resumed.push(index); return `rec-${index}` },
      reopen: async item => {
        const index = Number(item.name.slice(5, -4))
        started.push(index)
        if (index === 1) cancelled = true
        return { name: item.name, kind: 'sql', eol: 'lf', text: item.text!, dirty: true }
      }
    })
    expect(started.length).toBeLessThan(inputs.length)
    expect(resumed).toEqual([])
    expect(result.documents).toEqual([])
    expect(result.activeIndex).toBe(-1)
  })

  it('never leaves activeIndex out of bounds when cancelled during resumeReloaded on the active tab', async () => {
    const inputs = [doc(0, { dirty: true, text: 'SELECT 0' }), doc(1, { dirty: true, text: 'SELECT 1' })]
    let cancelled = false
    const result = await restoreSessionDocuments({
      documents: inputs,
      activeIndex: 0,
      cancelled: () => cancelled,
      reopen: async item => ({ name: item.name, kind: 'sql', eol: 'lf', text: item.text!, dirty: true }),
      resumeReloaded: async index => {
        if (index === 0) cancelled = true
        return `rec-${index}`
      }
    })
    expect(result.documents).toEqual([])
    expect(result.activeIndex).toBe(-1)

    // When cancelled during a later tab's resumeReloaded, activeIndex stays in bounds for the already-pushed active tab.
    cancelled = false
    const partial = await restoreSessionDocuments({
      documents: inputs,
      activeIndex: 0,
      cancelled: () => cancelled,
      reopen: async item => ({ name: item.name, kind: 'sql', eol: 'lf', text: item.text!, dirty: true }),
      resumeReloaded: async index => {
        if (index === 1) cancelled = true
        return `rec-${index}`
      }
    })
    expect(partial.documents).toHaveLength(1)
    expect(partial.activeIndex).toBe(0)
  })
})
