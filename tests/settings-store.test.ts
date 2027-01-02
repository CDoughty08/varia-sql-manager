import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { salvageWarning, SettingsStore, unreadableSettings } from '../src/main/settings-store'
import type { VariaApi } from '../src/shared/contracts'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { scriptLimits } from '../src/shared/scripting/catalog'
import { defaultScriptingOptions } from '../src/shared/scripting/options'
import { defaultSettings, settingsLimits, type SettingsValues } from '../src/shared/settings/catalog'
import { SettingsConflictError, type SettingsState } from '../src/shared/settings/schema'

// Writes fail while `failWrites` is set, as they do when the user-data folder cannot be written.
let failWrites: boolean | string = false
vi.mock('../src/main/json-file', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/json-file')>()
  return { ...actual, writeJsonAtomic: (...args: Parameters<typeof actual.writeJsonAtomic>) => failWrites
    ? Promise.reject(Object.assign(new Error('rename private.tmp -> private/settings.json'), { code: failWrites === true ? 'EACCES' : failWrites }))
    : actual.writeJsonAtomic(...args) }
})

let directory: string
const scratch = resolve('artifacts', 'tmp')
beforeEach(async () => {
  await mkdir(scratch, { recursive: true })
  directory = await mkdtemp(join(scratch, 'settings-test-'))
})
afterEach(async () => {
  failWrites = false
  expect(directory.startsWith(scratch + sep)).toBe(true)
  await rm(directory, { recursive: true, force: true })
})

const path = () => join(directory, 'settings.json')
const legacyPath = () => join(directory, 'scripting-options.json')
const store = () => new SettingsStore(path(), legacyPath())
const file = (values: Record<string, unknown>) => JSON.stringify({ version: 1, values })
const onDisk = async () => JSON.parse(await readFile(path(), 'utf8')) as { version: number; values: Record<string, unknown> }
const values = (overrides: Partial<Record<keyof SettingsValues, unknown>>) => ({ ...defaultSettings, ...overrides })
const quarantined = async (name: string) => (await readdir(directory)).filter(entry => entry.startsWith(name + '.invalid-'))

describe('settings file', () => {
  it('uses the defaults for a missing file without writing one', async () => {
    expect(await store().load()).toEqual({ revision: 1, values: defaultSettings })
    expect(await readdir(directory)).toEqual([])
  })
  it.each(['1.5', '2', '2.5', '3', '3.5', '4'])('keeps a saved %s px tab indicator through an unrelated save and restart', async thickness => {
    const key = 'textEditor.editorTab.indicatorThicknessPx'
    await writeFile(path(), file({ [key]: thickness }))
    const settings = store()
    expect((await settings.load()).values[key]).toBe(thickness)
    await settings.update({ 'queryExecution.executionTimeout': 7 })
    expect((await onDisk()).values[key]).toBe(thickness)
    expect((await store().load()).values[key]).toBe(thickness)
  })
  it('uses the 2 px default when unset or reset without writing an override', async () => {
    const key = 'textEditor.editorTab.indicatorThicknessPx'
    const settings = store()
    expect((await settings.load()).values[key]).toBe('2')
    await settings.update({ [key]: '2.5' })
    expect((await onDisk()).values[key]).toBe('2.5')
    await settings.update({ [key]: null })
    expect((await onDisk()).values).not.toHaveProperty([key])
    expect((await store().load()).values[key]).toBe('2')
  })
  it('reads overrides and keeps a newer version\'s keys through an update', async () => {
    await writeFile(path(), file({ 'textEditor.sql.tabSize': 2, 'future.flag': true }))
    const settings = store()
    expect((await settings.load()).values).toEqual(values({ 'textEditor.sql.tabSize': 2 }))
    await settings.update({ 'queryExecution.executionTimeout': 7 })
    expect(await onDisk()).toEqual({ version: 1, values: { 'future.flag': true, 'queryExecution.executionTimeout': 7, 'textEditor.sql.tabSize': 2 } })
  })
  it('quarantines invalid files, keeps their bytes, and warns only the readers that show it, once', async () => {
    const cases: [string | Buffer, string][] = [
      ['{"version":1,', 'not valid JSON'], [Buffer.from([0xff, 0xfe, 0x7b]), 'not UTF-8'], [' '.repeat(settingsLimits.fileBytes + 1), 'larger than 128 KiB'],
      [JSON.stringify({ version: 2, values: {} }), 'unsupported values'], [JSON.stringify({ version: 1, values: null }), 'unsupported values'], ['[]', 'unsupported values']
    ]
    for (const [content, reason] of cases) {
      await rm(directory, { recursive: true, force: true }); await mkdir(directory)
      await writeFile(path(), content)
      const settings = store()
      // Main's own read at startup does not use the warning up.
      expect(await settings.load()).toEqual({ revision: 1, values: defaultSettings })
      expect(await settings.load({ showsWarning: true })).toEqual({ revision: 1, values: defaultSettings, warning: `Settings were invalid (${reason}) and were reset; the original file was kept.` })
      const [kept, ...rest] = await quarantined('settings.json')
      expect(rest).toEqual([])
      expect(kept).toMatch(/^settings\.json\.invalid-[0-9a-f-]{36}\.json$/)
      expect(await readFile(join(directory, kept))).toEqual(Buffer.from(content))
      // An empty file replaces it at once, so an earlier version's scripting options are never imported after this.
      expect(await onDisk()).toEqual({ version: 1, values: {} })
      // A reloaded window asks again: nothing is read again, and the warning is not repeated.
      expect(await settings.load({ showsWarning: true })).toEqual({ revision: 1, values: defaultSettings })
      expect((await readdir(directory)).sort()).toEqual([kept, 'settings.json'].sort())
    }
  })
  it('salvages a file with unsupported values: the original is kept, the rest written back', async () => {
    const content = file({ 'textEditor.sql.tabSize': 0, 'queryExecution.executionTimeout': 30, 'textEditor.sql.tabs': 'both', 'future.flag': 'kept' })
    await writeFile(path(), content)
    const loaded = await store().load({ showsWarning: true })
    expect(loaded.values).toEqual(values({ 'queryExecution.executionTimeout': 30 }))
    expect(loaded.warning).toBe('Some settings had values this version does not support (Tab Size, Tab Characters) and were reset to their defaults; the original file was kept.')
    const [kept] = await quarantined('settings.json')
    expect(await readFile(join(directory, kept), 'utf8')).toBe(content)
    expect(await onDisk()).toEqual({ version: 1, values: { 'future.flag': 'kept', 'queryExecution.executionTimeout': 30 } })
    expect(salvageWarning(['textEditor.sql.tabSize', 'textEditor.sql.indentSize', 'textEditor.sql.tabs', 'queryExecution.executionTimeout', 'textEditor.sql.wordWrap']))
      .toBe('Some settings had values this version does not support (Tab Size, Indent Size, Tab Characters and 2 more) and were reset to their defaults; the original file was kept.')
  })
  it.each([
    'QA=allWrites; Production=destructiveDdl,typo; Staging=ProductionLike; Prod=off',
    'QA=allWrites; Production=destructiveDdl; Staging=ProductionLike; Prod=off; production=off'
  ])('rejects invalid custom rules on save and repairs older files without dropping other tags (%s)', async old => {
    const key = 'queryExecution.safety.customEnvironmentRules'
    const settings = store()
    await writeFile(path(), file({ [key]: old }))
    const loaded = await settings.load({ showsWarning: true })
    expect(loaded.warning).toContain('invalid environment rules')
    expect(loaded.values[key]).toBe('QA=allWrites;Staging=ProductionLike')
    expect((await onDisk()).values[key]).toBe(loaded.values[key])
    const [kept] = await quarantined('settings.json')
    expect(await readFile(join(directory, kept), 'utf8')).toBe(file({ [key]: old }))
    expect(() => settings.update({ [key]: old })).toThrow()
    expect(() => settings.update({ patch: { [key]: 'Production=off,typo' }, expected: { [key]: loaded.values[key] } })).toThrow()
    const valid = 'Production=destructiveDDL,DMLunscoped; Staging=destructiveOnly'
    await settings.update({ [key]: valid })
    expect((await store().load()).values[key]).toBe(valid)
  })

  it('gives callers that ask at the same time one read and one quarantine', async () => {
    await writeFile(path(), '{')
    const settings = store()
    const [first, second] = await Promise.all([settings.load({ showsWarning: true }), settings.load({ showsWarning: true })])
    expect([first.warning, second.warning].filter(Boolean)).toHaveLength(2)
    expect(await quarantined('settings.json')).toHaveLength(1)
  })
  it('tells its load listeners after every read that succeeds, a retry after a failure too, and its change listeners never', async () => {
    await mkdir(path())
    const settings = store()
    const loads: unknown[] = [], changes: unknown[] = []
    settings.onDidLoad(state => loads.push(state.values['textEditor.sql.wordWrap']))
    settings.onDidChange(state => changes.push(state.values['textEditor.sql.wordWrap']))
    await expect(settings.load()).rejects.toThrow('Expected a regular file')
    expect(loads).toEqual([])
    await rm(path(), { recursive: true })
    await writeFile(path(), file({ 'textEditor.sql.wordWrap': true }))
    await settings.load()
    await settings.load()
    expect(loads).toEqual([true])
    expect(changes).toEqual([])
  })
  it('does not cache a read that failed, and the next load reads again', async () => {
    for (const blocked of [path, legacyPath]) {
      await rm(directory, { recursive: true, force: true }); await mkdir(directory)
      await mkdir(blocked())
      const settings = store()
      await expect(settings.load()).rejects.toThrow('Expected a regular file')
      await rm(blocked(), { recursive: true })
      await writeFile(path(), file({ 'textEditor.sql.wordWrap': true }))
      expect((await settings.load()).values['textEditor.sql.wordWrap']).toBe(true)
    }
  })
})

describe('migration from scripting-options.json', () => {
  const legacy = JSON.stringify({ version: 1, options: { ...defaultScriptingOptions, scriptUseDatabase: false, targetServerVersion: '130' } })
  it('writes only the options that differ, and leaves the legacy file byte for byte', async () => {
    await writeFile(legacyPath(), legacy)
    const loaded = await store().load()
    expect(loaded.values).toEqual(values({ 'objectExplorer.scripting.scriptUseDatabase': false, 'objectExplorer.scripting.targetServerVersion': '130' }))
    expect(await onDisk()).toEqual({ version: 1, values: { 'objectExplorer.scripting.scriptUseDatabase': false, 'objectExplorer.scripting.targetServerVersion': '130' } })
    expect(await readFile(legacyPath(), 'utf8')).toBe(legacy)
  })
  it('does not run once settings.json exists', async () => {
    await writeFile(legacyPath(), legacy)
    await writeFile(path(), file({ 'textEditor.sql.wordWrap': true }))
    expect((await store().load()).values).toEqual(values({ 'textEditor.sql.wordWrap': true }))
    expect(await onDisk()).toEqual({ version: 1, values: { 'textEditor.sql.wordWrap': true } })
  })
  it('quarantines an invalid legacy file with the scripting options warning, and writes nothing', async () => {
    await writeFile(legacyPath(), '{"version":1,')
    expect(await store().load({ showsWarning: true })).toEqual({ revision: 1, values: defaultSettings, warning: 'Scripting options were invalid (not valid JSON) and were reset; the original file was kept.' })
    expect(await quarantined('scripting-options.json')).toHaveLength(1)
    expect((await readdir(directory)).length).toBe(1)
    await rm(directory, { recursive: true, force: true }); await mkdir(directory)
    await writeFile(legacyPath(), ' '.repeat(scriptLimits.prefsBytes + 1))
    expect((await store().load({ showsWarning: true })).warning).toBe('Scripting options were invalid (larger than 16 KiB) and were reset; the original file was kept.')
  })
  it('never imports it after settings.json was reset, in this session or the next', async () => {
    const scriptUseDatabase = 'objectExplorer.scripting.scriptUseDatabase'
    // A newer version's file, which this one cannot read.
    for (const invalid of [JSON.stringify({ version: 2, values: {} }), '{']) {
      await rm(directory, { recursive: true, force: true }); await mkdir(directory)
      await writeFile(legacyPath(), legacy)
      await writeFile(path(), invalid)
      const settings = store()
      expect((await settings.load()).values[scriptUseDatabase]).toBe(true)
      expect((await settings.update({ 'textEditor.sql.tabSize': 2 })).values[scriptUseDatabase]).toBe(true)
      expect(await onDisk()).toEqual({ version: 1, values: { 'textEditor.sql.tabSize': 2 } })
      expect((await store().load()).values[scriptUseDatabase]).toBe(true)
    }
    // Restarted straight after the reset.
    await rm(path())
    await writeFile(path(), '{')
    await store().load()
    expect((await store().load()).values[scriptUseDatabase]).toBe(true)
    expect(await readFile(legacyPath(), 'utf8')).toBe(legacy)
  })
  it('writes the values it holds, not the legacy file\'s, when replacing a quarantined file failed', async () => {
    await writeFile(legacyPath(), legacy)
    await writeFile(path(), file({ 'textEditor.sql.tabSize': 0, 'queryExecution.executionTimeout': 30 }))
    const settings = store()
    failWrites = true
    expect((await settings.load()).values).toEqual(values({ 'queryExecution.executionTimeout': 30 }))
    expect(await quarantined('settings.json')).toHaveLength(1)
    failWrites = false
    // A patch that changes nothing still writes the salvaged values back.
    await settings.update({ 'queryExecution.executionTimeout': 30 })
    expect(await onDisk()).toEqual({ version: 1, values: { 'queryExecution.executionTimeout': 30 } })
    await rm(directory, { recursive: true, force: true }); await mkdir(directory)
    await writeFile(legacyPath(), legacy)
    await writeFile(path(), '{')
    const reset = store()
    failWrites = true
    await reset.load()
    failWrites = false
    expect((await reset.update({ 'textEditor.sql.wordWrap': true })).values['objectExplorer.scripting.scriptUseDatabase']).toBe(true)
    expect(await onDisk()).toEqual({ version: 1, values: { 'textEditor.sql.wordWrap': true } })
  })
  it('keeps the imported values when settings.json cannot be written, and imports again on the next start', async () => {
    await writeFile(legacyPath(), legacy)
    failWrites = true
    const imported = values({ 'objectExplorer.scripting.scriptUseDatabase': false, 'objectExplorer.scripting.targetServerVersion': '130' })
    expect(await store().load({ showsWarning: true })).toEqual({ revision: 1, values: imported })
    expect(await readdir(directory)).toEqual(['scripting-options.json'])
    expect(await readFile(legacyPath(), 'utf8')).toBe(legacy)
    failWrites = false
    expect((await store().load()).values).toEqual(imported)
    expect(Object.keys((await onDisk()).values)).toEqual(['objectExplorer.scripting.scriptUseDatabase', 'objectExplorer.scripting.targetServerVersion'])
  })
  it('imports the legacy file into an update made while settings.json is missing', async () => {
    const settings = store()
    await settings.load()
    await writeFile(legacyPath(), legacy)
    await settings.update({ 'textEditor.sql.wordWrap': true })
    expect(Object.keys((await onDisk()).values)).toEqual(['objectExplorer.scripting.scriptUseDatabase', 'objectExplorer.scripting.targetServerVersion', 'textEditor.sql.wordWrap'])
  })
})

describe('guarded settings updates', () => {
  const size = 'textEditor.sql.tabSize', wrap = 'textEditor.sql.wordWrap', timeout = 'queryExecution.executionTimeout'
  it('saves over a broken hand edit using the last good content and warns the running workbench once', async () => {
    const settings = store()
    const loaded = { [size]: 8, 'environment.autoRecover.intervalMinutes': 2, 'future.flag': true }
    await writeFile(path(), file(loaded))
    const service = await SettingsService.create({
      getSettings: async () => ({ ok: true, value: await settings.load() }),
      onSettingsChanged: listener => settings.onDidChange(listener),
      updateSettings: async (patch, expected) => ({ ok: true, value: await settings.update(expected ? { patch, expected } : patch) })
    })
    const report = vi.fn()
    service.setReporter(report)
    try {
      await service.update({ [timeout]: 30 })
      const broken = '{"version":1,"values":{},}'
      await writeFile(path(), broken)
      await expect(settings.update({ patch: { [timeout]: 10 }, expected: { [timeout]: 0 } })).rejects.toBeInstanceOf(SettingsConflictError)
      expect(await readFile(path(), 'utf8')).toBe(broken)
      await service.update({ [wrap]: true }, { [wrap]: false })
      expect((await onDisk()).values).toEqual({ ...loaded, [wrap]: true, [timeout]: 30 })
      expect(settings.wasReset(size)).toBe(false)
      expect(service.get(size)).toBe(8)
      expect(service.get(wrap)).toBe(true)
      const [kept] = await quarantined('settings.json')
      expect(await readFile(join(directory, kept), 'utf8')).toBe(broken)
      expect(report).toHaveBeenCalledWith(expect.stringContaining('last known settings'), 'warning')
      await service.update({ [timeout]: 60 })
      expect(report).toHaveBeenCalledTimes(1)
    } finally { service.dispose() }
  })
  it('can retry a failed replacement without losing the good base or silently applying the failed patch', async () => {
    const settings = store(), changes: SettingsState[] = []
    await writeFile(path(), file({ [size]: 8, 'future.flag': true }))
    await settings.load()
    settings.onDidChange(value => changes.push(value))
    await writeFile(path(), '{')
    failWrites = true
    await expect(settings.update({ [timeout]: 30 })).rejects.toThrow('could not save settings.json')
    expect(changes).toEqual([])
    failWrites = false
    await settings.update({ patch: { [size]: 8 }, expected: { [size]: 8 } })
    expect((await onDisk()).values).toEqual({ [size]: 8, 'future.flag': true })
    expect(changes.map(c => c.warning)).toEqual([expect.stringContaining('last known settings')])
  })
  it.each(['EPERM', 'EACCES', 'EBUSY', 'EROFS', 'ENOSPC'])('explains %s when saving without exposing a temporary path, then permits retry', async code => {
    const settings = store()
    await settings.update({ [size]: 8 })
    const before = await readFile(path(), 'utf8')
    failWrites = code
    const patch = { [wrap]: true }
    await expect(settings.update(patch)).rejects.toThrow(code === 'ENOSPC'
      ? 'Varia could not save settings.json. Free up disk space and try again.'
      : 'Varia could not save settings.json. Check that you can write to the file and that it is not open in another program.')
    expect(settings.current()[wrap]).toBe(false)
    expect(await readFile(path(), 'utf8')).toBe(before)
    failWrites = false
    await settings.update(patch)
    expect((await onDisk()).values).toEqual({ [size]: 8, [wrap]: true })
  })
  it('rejects an oversized merge without truncating future settings or publishing an unsaved draft', async () => {
    const settings = store(), seen: SettingsState[] = []
    // Use two-byte characters so each value is legal while the pretty-printed file has just seven bytes free.
    const future = Object.fromEntries(Array.from({ length: settingsLimits.unknownKeys }, (_, i) =>
      ['future.label' + i, 'é'.repeat(i < 97 ? 499 : 498)]))
    const original = JSON.stringify({ version: 1, values: future }, null, 2) + '\n'
    expect(Buffer.byteLength(original)).toBeLessThanOrEqual(settingsLimits.fileBytes)
    expect(Buffer.byteLength(original)).toBeGreaterThan(settingsLimits.fileBytes - 16)
    await writeFile(path(), original)
    const before = await settings.load()
    settings.onDidChange(state => seen.push(state))
    const patch = { [size]: 2, [timeout]: 30 }
    const expected = { [size]: before.values[size], [timeout]: before.values[timeout] }
    await expect(settings.update({ patch, expected })).rejects.toThrow('Settings exceed their size limit.')
    expect(await readFile(path(), 'utf8')).toBe(original)
    expect(await quarantined('settings.json')).toEqual([])
    expect(await settings.load()).toEqual(before)
    expect(seen).toEqual([])
  })

  it('keeps the flat preload call and refuses a second window’s stale draft after its last reconciliation', async () => {
    const settings = store()
    const invoke = vi.fn(async (channel: string, value: unknown) => {
      expect(channel).toBe('varia:settings-update')
      try { return { ok: true, value: await settings.update(value) } }
      catch (error) { if (error instanceof SettingsConflictError) return error.response; throw error }
    })
    let api!: VariaApi
    vi.doMock('electron', () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: VariaApi) => { api = value } },
      ipcRenderer: { invoke, on: vi.fn() }
    }))
    vi.stubGlobal('window', { addEventListener: vi.fn() })
    try {
      await import('../src/preload/index')
      const create = () => SettingsService.create({
        getSettings: async () => ({ ok: true, value: await settings.load() }),
        onSettingsChanged: listener => settings.onDidChange(listener),
        updateSettings: api.updateSettings
      })
      const [first, second] = await Promise.all([create(), create()])
      try {
        const patch = { [size]: null }
        const expected = { [size]: second.getStoredSnapshot()[size] }
        const saved = first.update({ [size]: 2 })
        const stale = second.update(patch, expected)
        await expect(stale).rejects.toMatchObject({ keys: [size] })
        await saved
        expect(invoke.mock.calls.map(call => call[1])).toEqual([{ [size]: 2 }, { patch, expected }])
        expect(second.getStoredSnapshot()[size]).toBe(2)
        await second.update(patch, { [size]: 2 })
        expect(first.getStoredSnapshot()[size]).toBe(defaultSettings[size])
      } finally { first.dispose(); second.dispose() }
    } finally { vi.unstubAllGlobals(); vi.doUnmock('electron') }
  })
  it('checks each queued patch against the previous save and applies independent keys together', async () => {
    const settings = store(), seen: SettingsState[] = []
    const { values: base } = await settings.load()
    settings.onDidChange(state => seen.push(state))
    const first = settings.update({ patch: { [size]: 2, [timeout]: 30 }, expected: { [size]: base[size], [timeout]: base[timeout] } })
    const second = settings.update({
      patch: { [size]: 3, [timeout]: null, [wrap]: true },
      expected: { [size]: base[size], [timeout]: base[timeout], [wrap]: base[wrap] }
    })
    const separate = settings.update({ patch: { [wrap]: true }, expected: { [wrap]: base[wrap] } })
    await expect(second).rejects.toMatchObject({ keys: [size, timeout] })
    expect((await first).values).toEqual(values({ [size]: 2, [timeout]: 30 }))
    expect((await separate).values).toEqual(values({ [size]: 2, [timeout]: 30, [wrap]: true }))
    expect(seen.map(state => state.revision)).toEqual([2, 3])
    expect((await onDisk()).values).toEqual({ [size]: 2, [timeout]: 30, [wrap]: true })
  })
  it('rechecks hand edits at save time, publishes the new base and preserves unrelated keys on retry', async () => {
    const settings = store(), seen: SettingsState[] = []
    await settings.update({ [size]: 2 })
    settings.onDidChange(state => seen.push(state))
    const edited = file({ [size]: 3, [timeout]: 30, 'future.flag': true })
    await writeFile(path(), edited)
    const patch = { [size]: null, [wrap]: true }
    await expect(settings.update({ patch, expected: { [size]: 2, [wrap]: false } })).rejects.toBeInstanceOf(SettingsConflictError)
    expect(await readFile(path(), 'utf8')).toBe(edited)
    expect(seen.map(state => state.values)).toEqual([values({ [size]: 3, [timeout]: 30 })])
    expect((await settings.load()).values).toEqual(seen[0].values)
    await settings.update({ patch, expected: { [size]: 3, [wrap]: false } })
    expect((await onDisk()).values).toEqual({ [wrap]: true, [timeout]: 30, 'future.flag': true })
    await expect(settings.update({ patch: { [size]: 2 }, expected: { [size]: 3 } })).rejects.toMatchObject({ keys: [size] })
    expect(seen).toHaveLength(2)
  })
  it('refreshes valid concurrent changes even when an unrelated value is damaged', async () => {
    const settings = store()
    await settings.update({ [size]: 2, [timeout]: 30 })
    const edited = file({ [size]: 3, [timeout]: -1 })
    await writeFile(path(), edited)
    const patch = { [size]: 8 }
    await expect(settings.update({ patch, expected: { [size]: 2 } })).rejects.toMatchObject({ keys: [size] })
    expect((await settings.load()).values).toEqual(values({ [size]: 3, [timeout]: 30 }))
    expect(await readFile(path(), 'utf8')).toBe(edited)
    expect(await quarantined('settings.json')).toEqual([])
    await settings.update({ patch, expected: { [size]: 3 } })
    expect((await onDisk()).values).toEqual({ [size]: 8 })
    expect(settings.wasReset(timeout)).toBe(true)
  })
  it('refuses incomplete guards and damaged bases before moving a file, even when the expected value is the default', async () => {
    const settings = store(), patch = { [size]: 2 }
    await settings.load()
    for (const edited of ['{', file({ [size]: 0, [timeout]: 30 })]) {
      await writeFile(path(), edited)
      for (const invalid of [{ patch }, { patch, expected: {} }, { patch, expected: { [size]: null } },
        { patch, expected: { [size]: 4 }, extra: true }]) expect(() => settings.update(invalid)).toThrow()
      await expect(settings.update({ patch, expected: { [size]: defaultSettings[size] } })).rejects.toMatchObject({ keys: [size] })
      expect(await readFile(path(), 'utf8')).toBe(edited)
      expect(await quarantined('settings.json')).toEqual([])
    }
    // No damaged key is touched. Preserve the original before saving the other values.
    await settings.update({ patch: { [wrap]: true }, expected: { [wrap]: false } })
    expect(await quarantined('settings.json')).toHaveLength(1)
    expect((await onDisk()).values).toEqual({ [wrap]: true, [timeout]: 30 })
    expect(settings.wasReset(size)).toBe(true)
  })
  it('keeps unsaved salvaged content across a conflict and clears reset markers only after a successful update', async () => {
    const settings = store()
    await writeFile(path(), file({ [size]: 0, [timeout]: 30, 'future.flag': true }))
    failWrites = true
    await settings.load()
    failWrites = false
    const patch = { [timeout]: null, [size]: null }
    await expect(settings.update({ patch, expected: { [timeout]: 0, [size]: 4 } })).rejects.toMatchObject({ keys: [timeout] })
    expect(settings.wasReset(size)).toBe(true)
    await expect(readFile(path())).rejects.toMatchObject({ code: 'ENOENT' })
    await settings.update({ patch, expected: { [timeout]: 30, [size]: 4 } })
    expect(settings.wasReset(size)).toBe(false)
    expect((await onDisk()).values).toEqual({ 'future.flag': true })
  })
})

describe('settings updates', () => {
  it('merges into what the file holds now, resets with null, and writes sorted overrides only', async () => {
    const settings = store()
    await settings.load()
    await settings.update({ 'textEditor.sql.wordWrap': true, 'queryExecution.executionTimeout': 7 })
    // Changed by hand after main read it.
    await writeFile(path(), file({ 'textEditor.sql.wordWrap': true, 'queryExecution.executionTimeout': 7, 'textEditor.sql.tabSize': 2 }))
    const state = await settings.update({ 'queryExecution.executionTimeout': null, 'environment.fonts.editorFontSize': 16, 'textEditor.sql.lineNumbers': true })
    expect(state.values).toEqual(values({ 'textEditor.sql.wordWrap': true, 'textEditor.sql.tabSize': 2, 'environment.fonts.editorFontSize': 16 }))
    const text = await readFile(path(), 'utf8')
    expect(JSON.parse(text)).toEqual({ version: 1, values: { 'environment.fonts.editorFontSize': 16, 'textEditor.sql.tabSize': 2, 'textEditor.sql.wordWrap': true } })
    expect(Object.keys(JSON.parse(text).values)).toEqual(['environment.fonts.editorFontSize', 'textEditor.sql.tabSize', 'textEditor.sql.wordWrap'])
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(settingsLimits.fileBytes)
    expect(await readdir(directory)).toEqual(['settings.json'])
  })
  it('rejects unknown keys, wrong types and empty patches before touching anything', async () => {
    const settings = store()
    for (const invalid of [{}, { 'textEditor.unknown': true }, { 'textEditor.sql.tabSize': 0 }, { 'textEditor.sql.wordWrap': 'yes' }, null, []]) expect(() => settings.update(invalid)).toThrow()
    expect(await readdir(directory)).toEqual([])
  })
  it('writes nothing for an update that changes nothing, and notifies once per change with increasing revisions', async () => {
    const settings = store(), seen: SettingsState[] = []
    settings.onDidChange(state => seen.push(state))
    const first = await settings.load()
    expect(await settings.update({ 'textEditor.sql.wordWrap': false })).toEqual(first)
    expect(await readdir(directory)).toEqual([])
    const results = await Promise.all([2, 3, 5].map(tabSize => settings.update({ 'textEditor.sql.tabSize': tabSize })))
    expect(results.map(state => [state.revision, state.values['textEditor.sql.tabSize']])).toEqual([[2, 2], [3, 3], [4, 5]])
    expect(seen.map(state => state.revision)).toEqual([2, 3, 4])
    expect(settings.current()['textEditor.sql.tabSize']).toBe(5)
    expect((await onDisk()).values).toEqual({ 'textEditor.sql.tabSize': 5 })
    expect((await new SettingsStore(path(), legacyPath()).load()).values['textEditor.sql.tabSize']).toBe(5)
  })
  it('quarantines content a load would reject before an update replaces it', async () => {
    const settings = store()
    await settings.load()
    await writeFile(path(), '{"version":1,')
    await settings.update({ 'textEditor.sql.wordWrap': true })
    const [kept, ...rest] = await quarantined('settings.json')
    expect(rest).toEqual([])
    expect(await readFile(join(directory, kept), 'utf8')).toBe('{"version":1,')
    expect(await onDisk()).toEqual({ version: 1, values: { 'textEditor.sql.wordWrap': true } })
  })
  it('writes a file it quarantined back even when the patch changes nothing in it', async () => {
    const settings = store()
    await settings.update({ 'queryExecution.executionTimeout': 30 })
    // Edited by hand while the app runs: one value this version does not support.
    await writeFile(path(), file({ 'textEditor.sql.tabSize': 0, 'textEditor.sql.wordWrap': true, 'queryExecution.executionTimeout': 30 }))
    await settings.update({ 'textEditor.sql.wordWrap': true })
    expect(await onDisk()).toEqual({ version: 1, values: { 'queryExecution.executionTimeout': 30, 'textEditor.sql.wordWrap': true } })
    expect(await quarantined('settings.json')).toHaveLength(1)
    // When the write after that quarantine fails, the next update still has what the file held, without the failed patch.
    await writeFile(path(), file({ 'textEditor.sql.tabSize': 0, 'queryExecution.executionTimeout': 30 }))
    failWrites = true
    await expect(settings.update({ 'textEditor.sql.wordWrap': true })).rejects.toThrow('could not save settings.json')
    failWrites = false
    await settings.update({ 'textEditor.sql.lineNumbers': false })
    expect(await onDisk()).toEqual({ version: 1, values: { 'queryExecution.executionTimeout': 30, 'textEditor.sql.lineNumbers': false } })
  })
  it('keeps the values it last stored when a later write fails', async () => {
    const settings = store()
    await settings.update({ 'textEditor.sql.wordWrap': true })
    await rm(path()); await mkdir(path()); await writeFile(join(path(), 'keep'), '')
    await expect(settings.update({ 'textEditor.sql.wordWrap': false })).rejects.toThrow(unreadableSettings)
    expect((await settings.load()).values['textEditor.sql.wordWrap']).toBe(true)
    expect(settings.current()['textEditor.sql.wordWrap']).toBe(true)
  })
  it('never replaces a file it cannot read, even after a failed load', async () => {
    // Every read of a link to a folder fails, as it does for a file without read permission; a rename would replace the link.
    await mkdir(join(directory, 'elsewhere'))
    await symlink(join(directory, 'elsewhere'), path(), 'junction')
    const settings = store()
    await expect(settings.load()).rejects.toThrow()
    await expect(settings.update({ 'textEditor.sql.wordWrap': true })).rejects.toThrow(unreadableSettings)
    expect((await lstat(path())).isSymbolicLink()).toBe(true)
    expect((await readdir(directory)).sort()).toEqual(['elsewhere', 'settings.json'])
    expect(await readdir(join(directory, 'elsewhere'))).toEqual([])
  })
})

describe('main', () => {
  // Main's consumers (Save Results As headers, and later AutoRecover and file encodings) await `settings.load()`.
  it('holds one module-level store named settings, created before anything uses it', async () => {
    const source = await readFile('src/main/index.ts', 'utf8')
    expect(source.match(/new SettingsStore\(/g)).toHaveLength(1)
    expect(source).toMatch(/^const settings = new SettingsStore\(/m)
  })
})
