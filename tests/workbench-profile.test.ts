import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as jsonFile from '../src/main/json-file'
import { prepareWorkbenchProfile, workbenchProfile } from '../src/main/workbench-profile'

let userData: string, profile: string
beforeEach(async () => {
  await mkdir('artifacts', { recursive: true })
  userData = await mkdtemp(join(resolve('artifacts'), 'profile-'))
  profile = workbenchProfile(userData)
})
afterEach(async () => {
  vi.restoreAllMocks()
  expect(dirname(userData)).toBe(resolve('artifacts'))
  await rm(userData, { recursive: true, force: true })
})

async function put(root: string, name: string, bytes: string | Buffer) {
  const path = join(root, name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
}

describe('versioned workbench profile', () => {
  it('seeds only active files, preserving opaque bytes, migration progress and recovery timestamps', async () => {
    expect(profile).toBe(join(userData, 'WorkbenchProfile-v2'))
    const recovery = randomUUID() + '.json'
    const active: Record<string, string | Buffer> = {
      'mssql-connections.json': '{ "version": 1, "profiles": [] }\r\n',
      'bigquery-connections.json': '{"version":99,"future":"preserve"}',
      'mssql-saved-passwords.json': '{"entries":[{"cipher":"AQIDBA=="}]}',
      'settings.json': Buffer.alloc(2 * 1024 * 1024 + 1, 0xff),
      'scripting-options.json': 'unreadable JSON',
      'profile-migration.json': '{ "version": 1, "done": ["connections"], "copied": ["Session/previous.json"] }\n',
      'WorkbenchSession/session.json': 'current',
      'WorkbenchSession/previous.json': 'previous',
      'WorkbenchSession/jobs.json': 'jobs',
      ['WorkbenchAutoRecover/' + recovery]: 'unsaved'
    }
    for (const [name, bytes] of Object.entries(active)) await put(userData, name, bytes)
    const excluded = [
      'workspace-layouts.json', 'connections.json', 'settings.json.tmp', 'unrelated.json',
      'mssql-connections.json.invalid-' + randomUUID() + '.json',
      'WorkbenchSession/session.json.tmp', 'WorkbenchSession/previous.json.invalid-' + randomUUID() + '.json',
      'WorkbenchSession/other.json', 'WorkbenchAutoRecover/' + recovery + '.tmp',
      'WorkbenchAutoRecover/' + recovery + '.invalid-' + randomUUID() + '.json',
      'WorkbenchAutoRecover/other.json', 'WorkbenchAutoRecover/nested/' + randomUUID() + '.json'
    ]
    for (const name of excluded) await put(userData, name, 'unrelated')
    const recovered = join('WorkbenchAutoRecover', recovery)
    const saved = new Date('2023-06-08T12:00:00Z')
    await utimes(join(userData, recovered), saved, saved)

    await prepareWorkbenchProfile(userData)

    for (const root of [userData, profile]) {
      for (const [name, bytes] of Object.entries(active)) {
        expect((await readFile(join(root, name))).equals(typeof bytes === 'string' ? Buffer.from(bytes) : bytes), name).toBe(true)
      }
      expect((await stat(join(root, recovered))).mtimeMs).toBe(saved.getTime())
    }
    for (const name of excluded) {
      expect(await readFile(join(userData, name), 'utf8')).toBe('unrelated')
      await expect(stat(join(profile, name))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('finds restored session files using the same case rules as the volume', async () => {
    await put(userData, 'WorkbenchSession/Session.JSON', 'restored')
    const name = 'WorkbenchSession/session.json'
    const original = await readFile(join(userData, name), 'utf8').catch(() => undefined)
    await prepareWorkbenchProfile(userData)
    if (original) expect(await readFile(join(profile, name), 'utf8')).toBe(original)
    else await expect(readFile(join(profile, name))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps Read-Only edits and deletions independent through downgrade, upgrade and restart', async () => {
    const library = 'mssql-connections.json', passwords = 'mssql-saved-passwords.json'
    const recovery = 'WorkbenchAutoRecover/' + randomUUID() + '.json'
    const original = '{"profiles":[{"options":{"server":"original"}}]}'
    const upgraded = '{"profiles":[{"options":{"server":"original","readOnly":true}}]}'
    await put(userData, library, original)
    await put(userData, passwords, 'old encrypted data')
    await put(userData, recovery, 'old unsaved query')
    await prepareWorkbenchProfile(userData)

    await put(profile, library, upgraded)
    await rm(join(profile, passwords))
    await rm(join(profile, recovery))
    expect(await readFile(join(userData, library), 'utf8')).toBe(original)
    expect(await readFile(join(userData, passwords), 'utf8')).toBe('old encrypted data')
    expect(await readFile(join(userData, recovery), 'utf8')).toBe('old unsaved query')

    await put(userData, library, 'changed by the older release')
    await put(userData, 'WorkbenchSession/jobs.json', 'older job')
    await prepareWorkbenchProfile(userData)
    await prepareWorkbenchProfile(userData)
    expect(await readFile(join(profile, library), 'utf8')).toBe(upgraded)
    expect(await readFile(join(userData, library), 'utf8')).toBe('changed by the older release')
    for (const name of [passwords, recovery, 'WorkbenchSession/jobs.json']) {
      await expect(stat(join(profile, name))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('treats an empty first start as complete even if an older release later creates data', async () => {
    const fresh = join(userData, 'first-launch')
    await prepareWorkbenchProfile(fresh)
    expect((await stat(workbenchProfile(fresh))).isDirectory()).toBe(true)
    await put(fresh, 'settings.json', 'late settings')
    await prepareWorkbenchProfile(fresh)
    await expect(stat(join(workbenchProfile(fresh), 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never publishes a partial copy and retries from current originals after a failed read', async () => {
    const jobs = 'WorkbenchSession/jobs.json'
    await put(userData, 'settings.json', 'original')
    // A directory in place of a file fails reliably even under an elevated account.
    await mkdir(join(userData, jobs), { recursive: true })
    await expect(prepareWorkbenchProfile(userData)).rejects.toThrow()
    await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(userData, 'settings.json'), 'utf8')).toBe('original')
    expect((await readdir(userData)).sort()).toEqual(['WorkbenchSession', 'settings.json'])

    await rm(join(userData, jobs), { recursive: true })
    await put(userData, jobs, 'repaired')
    await put(userData, 'settings.json', 'current')
    await prepareWorkbenchProfile(userData)
    expect(await readFile(join(profile, jobs), 'utf8')).toBe('repaired')
    expect(await readFile(join(profile, 'settings.json'), 'utf8')).toBe('current')
  })

  it('discards interrupted staging, preserves unrelated folders and carries over an empty session folder', async () => {
    const interrupted = profile + '.migrating-' + randomUUID()
    const unrelated = profile + '.migrating-backup'
    await put(interrupted, 'mssql-saved-passwords.json', 'obsolete')
    await put(unrelated, 'settings.json', 'unrelated')
    await put(userData, 'settings.json', 'current')
    await mkdir(join(userData, 'WorkbenchSession'))

    await prepareWorkbenchProfile(userData)

    await expect(stat(interrupted)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(unrelated, 'settings.json'), 'utf8')).toBe('unrelated')
    expect(await readFile(join(profile, 'settings.json'), 'utf8')).toBe('current')
    await expect(stat(join(profile, 'mssql-saved-passwords.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(join(profile, 'WorkbenchSession'))).toEqual([])
  })

  it('publishes only by final rename and retries if it fails', async () => {
    await put(userData, 'settings.json', 'original')
    await put(userData, 'WorkbenchSession/session.json', 'current')
    const move = vi.spyOn(jsonFile, 'replaceFile').mockImplementationOnce(async (stage, destination) => {
      expect(destination).toBe(profile)
      await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(stage, 'settings.json'), 'utf8')).toBe('original')
      expect(await readFile(join(stage, 'WorkbenchSession/session.json'), 'utf8')).toBe('current')
      throw new Error('Simulated rename failure')
    })
    await expect(prepareWorkbenchProfile(userData)).rejects.toThrow('Simulated rename failure')
    expect(move).toHaveBeenCalledOnce()
    expect((await readdir(userData)).sort()).toEqual(['WorkbenchSession', 'settings.json'])
    expect(await readFile(join(userData, 'settings.json'), 'utf8')).toBe('original')

    await prepareWorkbenchProfile(userData)
    expect(await readFile(join(profile, 'WorkbenchSession/session.json'), 'utf8')).toBe('current')
  })

  it('rejects a recovery record linked to an unrelated file', async ({ skip }) => {
    const other = join(userData, 'other.json')
    await writeFile(other, 'outside')
    await mkdir(join(userData, 'WorkbenchAutoRecover'))
    try { await symlink(other, join(userData, 'WorkbenchAutoRecover', randomUUID() + '.json'), 'file') } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('This Windows account cannot create symbolic links.')
      throw error
    }
    await expect(prepareWorkbenchProfile(userData)).rejects.toThrow()
    await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(other, 'utf8')).toBe('outside')
  })

  it('rejects a linked session folder without following or modifying it', async () => {
    const other = join(userData, 'other')
    await put(other, 'session.json', 'outside')
    await symlink(other, join(userData, 'WorkbenchSession'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareWorkbenchProfile(userData)).rejects.toThrow()
    await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(other, 'session.json'), 'utf8')).toBe('outside')
  })
})
