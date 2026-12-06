import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rm: vi.fn(actual.rm) }
})

import { fileFingerprint, replaceFile, sameFingerprint, writeJsonAtomic } from '../src/main/json-file'
import { SqlFileStore } from '../src/main/sql-files'

const failure = (code: string) => Object.assign(new Error(code), { code })
let directory = ''
afterEach(async () => {
  vi.useRealTimers()
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rm).mockImplementation(actual.rm)
  vi.mocked(rm).mockClear()
  if (directory) await actual.rm(directory, { recursive: true, force: true })
  directory = ''
})

describe('atomic file replacement', () => {
  it('retries while Windows briefly holds the destination open', async () => {
    vi.useFakeTimers()
    const move = vi.fn().mockRejectedValueOnce(failure('EPERM')).mockRejectedValueOnce(failure('EBUSY')).mockRejectedValueOnce(failure('EACCES')).mockResolvedValue(undefined)
    const done = replaceFile('from', 'to', 'win32', move)
    await vi.runAllTimersAsync()
    await expect(done).resolves.toBeUndefined()
    expect(move).toHaveBeenCalledTimes(4)
  })

  it('gives up after about two seconds with the last error', async () => {
    vi.useFakeTimers()
    const move = vi.fn().mockRejectedValue(failure('EPERM'))
    const done = replaceFile('from', 'to', 'win32', move)
    const settled = expect(done).rejects.toMatchObject({ code: 'EPERM' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(move).toHaveBeenCalledTimes(7)
    await vi.runAllTimersAsync()
    await settled
    expect(move).toHaveBeenCalledTimes(8)
  })

  it('fails at once for other errors and on other platforms', async () => {
    const missing = vi.fn().mockRejectedValue(failure('ENOENT'))
    await expect(replaceFile('from', 'to', 'win32', missing)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(missing).toHaveBeenCalledTimes(1)
    const locked = vi.fn().mockRejectedValue(failure('EPERM'))
    await expect(replaceFile('from', 'to', 'linux', locked)).rejects.toMatchObject({ code: 'EPERM' })
    expect(locked).toHaveBeenCalledTimes(1)
  })

  it('skips redundant temp-file rm on successful atomic writes and still cleans up on failed replace', async () => {
    await mkdir('artifacts', { recursive: true })
    directory = await mkdtemp(join(resolve('artifacts'), 'varia-json-file-'))
    const rmSpy = vi.mocked(rm)
    const jsonPath = join(directory, 'state.json')

    rmSpy.mockClear()
    await writeJsonAtomic(jsonPath, { ok: 1 }, 65536, 'too large')
    await writeJsonAtomic(jsonPath, { ok: 2 }, 65536, 'too large')
    expect(rmSpy).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(jsonPath, 'utf8'))).toEqual({ ok: 2 })

    // Replacing a directory fails; the temp file must still be cleaned up.
    const dirTarget = join(directory, 'is-a-folder')
    await mkdir(dirTarget)
    rmSpy.mockClear()
    await expect(writeJsonAtomic(dirTarget, { ok: 3 }, 65536, 'too large')).rejects.toBeTruthy()
    expect(rmSpy).toHaveBeenCalledTimes(1)
    expect((await readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([])

    // SqlFileStore.save also skips rm when atomic replace succeeds and cleans up when replace fails.
    const sqlPath = join(directory, 'query.sql')
    await writeFile(sqlPath, 'SELECT 1')
    const store = new SqlFileStore()
    const opened = await store.read(sqlPath)
    rmSpy.mockClear()
    await store.save('SELECT 2', opened.id)
    expect(rmSpy).not.toHaveBeenCalled()
    expect(await readFile(sqlPath, 'utf8')).toBe('SELECT 2')

    const failingStore = new SqlFileStore({ replace: () => Promise.reject(failure('ENOENT')) })
    const opened2 = await failingStore.read(sqlPath)
    rmSpy.mockClear()
    await expect(failingStore.save('SELECT 3', opened2.id)).rejects.toBeTruthy()
    expect(rmSpy).toHaveBeenCalledTimes(1)
    expect((await readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('computes file fingerprints that distinguish missing, replaced, edited, and non-regular paths', async () => {
    await mkdir('artifacts', { recursive: true })
    directory = await mkdtemp(join(resolve('artifacts'), 'varia-fingerprint-'))
    const target = join(directory, 'item.json')

    const missing = await fileFingerprint(target)
    expect(missing).toEqual({ missing: true })
    expect(sameFingerprint(missing!, { missing: true })).toBe(true)

    await writeJsonAtomic(target, { a: 1 }, 65536, 'too large')
    const first = await fileFingerprint(target)
    expect(first?.missing).toBe(false)
    expect(sameFingerprint(missing!, first!)).toBe(false)
    expect(sameFingerprint(first!, (await fileFingerprint(target))!)).toBe(true)

    await writeJsonAtomic(target, { a: 100 }, 65536, 'too large')
    const replaced = await fileFingerprint(target)
    expect(sameFingerprint(first!, replaced!)).toBe(false)

    // Non-regular path (directory) returns undefined so caches never serve stale content for it.
    expect(await fileFingerprint(directory)).toBeUndefined()
  })
})
