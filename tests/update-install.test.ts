import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Real files throughout; `link` can be made to fail, as on a filesystem without hard links.
const fsLink = vi.hoisted(() => ({ fail: undefined as NodeJS.ErrnoException | undefined, linked: [] as string[] }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, link: (from: string, to: string) => fsLink.fail ? Promise.reject(fsLink.fail) : fs.link(from, to).then(() => { fsLink.linked.push(from) }) }
})
import { applyUpdate, installTargetFor, relaunchEnv, removeReplaced, replacedAppImage, testUpdateTarget, type ApplyHost, type LaunchFacts } from '../src/main/update-install'
import { applyStaged, helperStaging, stagingLimits, type StagingPaths } from '../src/main/update-staging'
import { StagingBusy } from '../src/main/updater'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'varia-update-install-')) })
afterEach(async () => { fsLink.fail = undefined; fsLink.linked = []; await rm(dir, { recursive: true, force: true }) })

const facts = (change: Partial<LaunchFacts>): LaunchFacts => ({ packaged: true, platform: 'win32', execPath: join(dir, 'Varia SQL Manager.exe'), env: {}, userData: join(dir, 'profile'), ...change })

/** A spawn that starts (or fails to) on the next tick, as Node's does. */
function fakeSpawn(fail?: Error, exitCode?: number | null) {
  const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined; detached: boolean | undefined; cwd?: string }[] = []
  const spawned: { signal?: AbortSignal; timeout?: number; windowsHide?: boolean; stdio?: unknown }[] = []
  const spawn = vi.fn((command: string, args: readonly string[], given: { env?: NodeJS.ProcessEnv; detached?: boolean; cwd?: string; signal?: AbortSignal; timeout?: number; windowsHide?: boolean; stdio?: unknown }) => {
    spawned.push({ signal: given.signal, timeout: given.timeout, windowsHide: given.windowsHide, stdio: given.stdio })
    calls.push({ command, args, env: given.env, detached: given.detached, ...(given.cwd ? { cwd: given.cwd } : {}) })
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    setImmediate(() => { if (fail) child.emit('error', fail); else { child.emit('spawn'); if (exitCode !== undefined) child.emit('exit', exitCode) } })
    return child
  })
  return { calls, spawned, spawn: spawn as unknown as NonNullable<ApplyHost['spawn']> }
}

describe('installTargetFor', () => {
  it('tells the installed, portable and AppImage builds apart, and anything else (macOS included) cannot update', async () => {
    expect(installTargetFor(facts({ packaged: false }))).toMatchObject({ kind: 'unsupported' })
    // An unpacked Windows folder has no uninstaller beside it.
    expect(installTargetFor(facts({}))).toMatchObject({ kind: 'unsupported' })
    await writeFile(join(dir, 'Uninstall Varia SQL Manager.exe'), '')
    expect(installTargetFor(facts({}))).toEqual({ kind: 'nsis', downloadDir: join(dir, 'profile', 'updates'), privateDir: true })
    // The uninstaller is matched to the executable's name, not app.getName() (the npm name in a packaged build).
    expect(installTargetFor(facts({ execPath: join(dir, 'varia-sql-manager.exe') }))).toMatchObject({ kind: 'unsupported' })
    const portable = join(dir, 'usb', 'Varia-SQL-Manager-1.0.0-Windows-x64-Portable.exe')
    expect(installTargetFor(facts({ env: { PORTABLE_EXECUTABLE_FILE: portable } }))).toEqual({ kind: 'portable', downloadDir: join(dir, 'usb'), privateDir: false })
    const image = join(dir, 'apps', 'Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage')
    expect(installTargetFor(facts({ platform: 'linux', execPath: '/tmp/.mount_Varia/varia-sql-manager', env: { APPIMAGE: image } }))).toEqual({ kind: 'appimage', downloadDir: join(dir, 'apps'), privateDir: false })
    // A Linux .deb install (no APPIMAGE) cannot self-update and points to Open Release Downloads.
    expect(installTargetFor(facts({ platform: 'linux', execPath: '/opt/Varia SQL Manager/varia-sql-manager' }))).toMatchObject({ kind: 'unsupported' })
    expect(installTargetFor(facts({ platform: 'linux', execPath: '/opt/varia/varia-sql-manager' }))).toMatchObject({ kind: 'unsupported' })
    // macOS builds are not code signed: they say a release exists and point to the releases page, nothing more.
    expect(installTargetFor(facts({ platform: 'darwin', execPath: '/Applications/Varia SQL Manager.app/Contents/MacOS/Varia SQL Manager' }))).toMatchObject({ kind: 'unsupported' })
  })
  it('stages beside an installation that carries the update helper, in a folder the installer never takes for the application', async () => {
    const installDir = join(dir, 'Programs', 'Varia SQL Manager')
    await mkdir(join(installDir, 'resources', 'updater'), { recursive: true })
    await writeFile(join(installDir, 'Uninstall Varia SQL Manager.exe'), '')
    const execPath = join(installDir, 'Varia SQL Manager.exe')
    expect(installTargetFor(facts({ execPath })).staging).toBeUndefined()
    await writeFile(join(installDir, 'resources', 'updater', 'Varia.Updater.exe'), '')
    const target = installTargetFor(facts({ execPath }))
    expect(target).toMatchObject({ kind: 'nsis', downloadDir: join(dir, 'profile', 'updates') })
    expect(target.staging).toEqual({ installDir, exe: 'Varia SQL Manager.exe', helper: join(installDir, 'resources', 'updater', 'Varia.Updater.exe'), root: join(dir, 'Programs', '.Varia SQL Manager.update') })
    // The installer ends every process whose path starts with the installation's folder.
    expect(target.staging!.root.startsWith(installDir)).toBe(false)
  })
  it('lets smoke runs choose a kind, always downloading to the profile', () => {
    expect(testUpdateTarget('portable', '/profile')).toEqual({ kind: 'portable', downloadDir: join('/profile', 'updates'), privateDir: true })
    expect(testUpdateTarget('anything', '/profile').kind).toBe('nsis')
  })
})

describe('applyUpdate', () => {
  it('runs the installer silently into the same installation, starting Varia afterwards', async () => {
    const { calls, spawn } = fakeSpawn()
    await applyUpdate('nsis', join(dir, 'Setup.exe'), '1.1.0', { env: { PATH: 'p', ELECTRON_RUN_AS_NODE: '1' }, currentVersion: '1.0.0', spawn })
    expect(calls).toEqual([{ command: join(dir, 'Setup.exe'), args: ['--updated', '/S', '--force-run'], env: { PATH: 'p' }, detached: true }])
  })
  it('rejects when the installer cannot start', async () => {
    const { spawn } = fakeSpawn(new Error('spawn EACCES'))
    await expect(applyUpdate('nsis', join(dir, 'Setup.exe'), '1.1.0', { env: {}, currentVersion: '1.0.0', spawn })).rejects.toThrow('EACCES')
  })
  it('swaps the portable executable in place, keeps the old one until the next start, and starts the new one', async () => {
    const target = join(dir, 'Varia-SQL-Manager-1.0.0-Windows-x64-Portable.exe'), staged = join(dir, '.Varia-SQL-Manager-1.1.0-Windows-x64-Portable.exe.update')
    await writeFile(target, 'old')
    await writeFile(staged, 'new')
    const { calls, spawn } = fakeSpawn()
    const env = { PORTABLE_EXECUTABLE_FILE: target, PORTABLE_EXECUTABLE_DIR: dir, PORTABLE_EXECUTABLE_APP_FILENAME: 'x', KEEP: '1' }
    await applyUpdate('portable', staged, '1.1.0', { env, currentVersion: '1.0.0', spawn })
    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readFile(`${target}.old`, 'utf8')).toBe('old')
    expect(calls).toEqual([{ command: target, args: [], env: { KEEP: '1' }, detached: true }])
    await removeReplaced('portable', env)
    expect((await readdir(dir)).sort()).toEqual(['Varia-SQL-Manager-1.0.0-Windows-x64-Portable.exe'])
  })
  it('puts the portable executable back when the new one cannot take its place', async () => {
    const target = join(dir, 'Varia.exe')
    await writeFile(target, 'old')
    const { calls, spawn } = fakeSpawn()
    await expect(applyUpdate('portable', join(dir, 'missing.update'), '1.1.0', { env: { PORTABLE_EXECUTABLE_FILE: target }, currentVersion: '1.0.0', spawn })).rejects.toThrow()
    expect(await readFile(target, 'utf8')).toBe('old')
    expect(calls).toEqual([])
  })
  /** A started AppImage that confirms as the real one does at its start, by removing the image it replaced; `later` waits a moment first. */
  function confirmingSpawn(later = false, exitCode?: number) {
    const started = fakeSpawn()
    const spawn = ((command: string, args: readonly string[], options: never) => {
      const child = started.spawn(command, args, options)
      child.once('spawn', () => {
        const confirm = () => { rmSync(replacedAppImage(command), { force: true }); if (exitCode !== undefined) child.emit('exit', exitCode) }
        if (later) setTimeout(confirm, 50); else confirm()
      })
      return child
    }) as NonNullable<ApplyHost['spawn']>
    return { calls: started.calls, spawn }
  }
  async function appImage() {
    await mkdir(join(dir, 'a'))
    const current = join(dir, 'a', 'Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'), staged = join(dir, 'a', '.Varia-SQL-Manager-1.1.0-linux-x86_64.AppImage.update')
    await writeFile(current, 'old')
    await writeFile(staged, 'new')
    return { current, staged }
  }
  it('replaces the AppImage in place at $APPIMAGE (matching Windows Portable), even when its name carries the old version', async () => {
    const { current, staged } = await appImage()
    const { calls, spawn } = confirmingSpawn()
    await applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current, APPDIR: '/tmp/.mount', ARGV0: 'x', OWD: dir, HOME: '/home/u' }, currentVersion: '1.0.0', spawn })
    expect(await readdir(join(dir, 'a'))).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
    expect(await readFile(current, 'utf8')).toBe('new')
    expect(calls).toEqual([{ command: current, args: [], env: { HOME: '/home/u' }, detached: true }])
    // A name without the version (the user renamed it) is also replaced in place.
    const plain = join(dir, 'a', 'varia.AppImage')
    await writeFile(plain, 'old')
    await writeFile(staged, 'newer')
    await applyUpdate('appimage', staged, '1.2.0', { env: { APPIMAGE: plain }, currentVersion: '1.1.0', spawn })
    expect(await readFile(plain, 'utf8')).toBe('newer')
    expect((await readdir(join(dir, 'a'))).sort()).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage', 'varia.AppImage'])
  })
  // Confirmation arrives after the wait began, through the folder's watch: a broken watch would wait out the whole window
  // (the default, far past the test's timeout) instead. AppImages run only on Linux, whose watch (inotify) sees every change
  // once watch() returns; macOS's (FSEvents) can miss one made just after it starts, so it is not tested there.
  it.skipIf(process.platform === 'darwin')('notices a confirmation that comes after the new AppImage started, and an exit after it is still a success', async () => {
    const { current, staged } = await appImage()
    await applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn: confirmingSpawn(true).spawn })
    expect(await readdir(join(dir, 'a'))).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
    expect(await readFile(current, 'utf8')).toBe('new')
    await writeFile(join(dir, 'a', 'varia.AppImage'), 'old')
    await writeFile(staged, 'newer')
    await applyUpdate('appimage', staged, '1.2.0', { env: { APPIMAGE: join(dir, 'a', 'varia.AppImage') }, currentVersion: '1.1.0', spawn: confirmingSpawn(false, 0).spawn })
    expect(await readFile(join(dir, 'a', 'varia.AppImage'), 'utf8')).toBe('newer')
    expect(await readFile(current, 'utf8')).toBe('new')
  })
  // Linked, the AppImage is never missing from its place, so a crash mid-swap leaves a working copy under the user's name;
  // `fsLink.linked` tells the two ways apart.
  it('keeps the previous AppImage as a hard link, and moves it aside only where links are not possible', async () => {
    for (const fail of [undefined, Object.assign(new Error('EPERM'), { code: 'EPERM' })]) {
      fsLink.fail = fail
      const { current, staged } = await appImage()
      let during: string[] = []
      const { spawn } = fakeSpawn()
      const watching = ((...args: Parameters<NonNullable<ApplyHost['spawn']>>) => { during = readdirSync(join(dir, 'a')).sort(); return spawn(...args) }) as NonNullable<ApplyHost['spawn']>
      await applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn: watching, confirmMs: 10 })
      expect(during, String(fail)).toEqual(['.Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage.old', 'Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
      expect(await readFile(replacedAppImage(current), 'utf8')).toBe('old')
      // The same name: replaced in one rename, and put back the same way.
      const plain = join(dir, 'a', 'varia.AppImage')
      await writeFile(plain, 'old')
      await writeFile(staged, 'new')
      await expect(applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: plain }, currentVersion: '1.0.0', spawn: fakeSpawn(undefined, 1).spawn }), String(fail)).rejects.toThrow('stopped before it started')
      expect(await readFile(plain, 'utf8')).toBe('old')
      expect(existsSync(replacedAppImage(plain))).toBe(false)
      expect(fsLink.linked, String(fail)).toEqual(fail ? [] : [current, plain])
      fsLink.linked = []
      await rm(join(dir, 'a'), { recursive: true })
    }
  })
  it('installs over an AppImage that was moved or deleted while it ran, as there is nothing to keep', async () => {
    const { current, staged } = await appImage()
    await rm(current)
    const { calls, spawn } = fakeSpawn()
    await applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn })
    expect(await readdir(join(dir, 'a'))).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
    expect(await readFile(current, 'utf8')).toBe('new')
    expect(calls.map(call => call.command)).toEqual([current])
  })
  it('keeps the previous AppImage until a later start removes it when the new one never says it started', async () => {
    const { current, staged } = await appImage()
    await applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn: fakeSpawn().spawn, confirmMs: 10 })
    expect(await readFile(current, 'utf8')).toBe('new')
    expect(await readFile(replacedAppImage(current), 'utf8')).toBe('old')
    await removeReplaced('appimage', { APPIMAGE: current })
    expect(await readdir(join(dir, 'a'))).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
  })
  // A new image that cannot run (a broken download, a library the system lacks such as libfuse) must not leave the user without Varia.
  it('puts the previous AppImage back when the new one cannot start or stops before it has started', async () => {
    const throwing = (() => { throw new Error('spawn EINVAL') }) as unknown as NonNullable<ApplyHost['spawn']>
    const failures: [string, NonNullable<ApplyHost['spawn']>, string][] = [
      ['spawn throws', throwing, 'EINVAL'],
      ['spawn emits an error', fakeSpawn(new Error('spawn EACCES')).spawn, 'EACCES'],
      ['the new copy exits at once', fakeSpawn(undefined, 127).spawn, 'stopped before it started'],
    ]
    for (const [name, spawn, message] of failures) {
      const { current, staged } = await appImage()
      await expect(applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn }), name).rejects.toThrow(message)
      expect(await readdir(join(dir, 'a')), name).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
      expect(await readFile(current, 'utf8'), name).toBe('old')
      // The same name: the new image is replaced by the previous one again.
      const plain = join(dir, 'a', 'varia.AppImage')
      await writeFile(plain, 'old')
      await writeFile(staged, 'new')
      await expect(applyUpdate('appimage', staged, '1.1.0', { env: { APPIMAGE: plain }, currentVersion: '1.0.0', spawn }), name).rejects.toThrow(message)
      expect(await readFile(plain, 'utf8'), name).toBe('old')
      expect((await readdir(join(dir, 'a'))).sort(), name).toEqual(['Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage', 'varia.AppImage'])
      await rm(join(dir, 'a'), { recursive: true })
    }
  })
  // Main's start is the new AppImage's confirmation: without it every update would wait out the whole confirmation window.
  it('removes the copy an update replaced at every start outside smoke runs', () => {
    expect(readFileSync(join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8')).toMatch(/if \(!feed\) void removeReplaced\(target\.kind, process\.env\)/)
  })
  it('keeps the AppImage when the new one cannot take its place, linked or moved aside', async () => {
    for (const fail of [undefined, Object.assign(new Error('EPERM'), { code: 'EPERM' })]) {
      fsLink.fail = fail
      const { current } = await appImage()
      const { calls, spawn } = fakeSpawn()
      await expect(applyUpdate('appimage', join(dir, 'a', 'missing.update'), '1.1.0', { env: { APPIMAGE: current }, currentVersion: '1.0.0', spawn }), String(fail)).rejects.toThrow()
      expect((await readdir(join(dir, 'a'))).sort(), String(fail)).toEqual(['.Varia-SQL-Manager-1.1.0-linux-x86_64.AppImage.update', 'Varia-SQL-Manager-1.0.0-linux-x86_64.AppImage'])
      expect(await readFile(current, 'utf8')).toBe('old')
      expect(calls).toEqual([])
      await rm(join(dir, 'a'), { recursive: true })
    }
  })

  it('installs nothing for a copy that cannot update itself', async () => {
    const { calls, spawn } = fakeSpawn()
    await expect(applyUpdate('unsupported', '/x', '1.1.0', { env: {}, currentVersion: '1.0.0', spawn })).rejects.toThrow()
    expect(calls).toEqual([])
  })
  it('starts the new copy without the old launcher\'s variables, whatever their case', () => {
    expect(relaunchEnv({
      PATH: 'p', APPIMAGE: 'a', appdir: 'b', portable_executable_file: 'c',
      Portable_Executable_Dir: 'd', portable_executable_app_filename: 'e',
      argv0: 'f', owd: 'g', Electron_Run_As_Node: '1'
    })).toEqual({ PATH: 'p' })
  })
  it('uses Windows rename retries for portable swaps and atomic writes for staging failure records', () => {
    const installSource = readFileSync(join(__dirname, '..', 'src', 'main', 'update-install.ts'), 'utf8')
    const stagingSource = readFileSync(join(__dirname, '..', 'src', 'main', 'update-staging.ts'), 'utf8')
    expect(installSource).toContain('await replaceFile(target, old)')
    expect(installSource).toContain('await replaceFile(file, target)')
    expect(stagingSource).toContain('await writeJsonAtomic(host.record,')
  })
})

describe('staging through the update helper', () => {
  const sha = 'a'.repeat(86) + '=='
  async function installation(): Promise<StagingPaths> {
    const installDir = join(dir, 'Varia SQL Manager')
    await mkdir(join(installDir, 'resources', 'updater'), { recursive: true })
    const helper = join(installDir, 'resources', 'updater', 'Varia.Updater.exe')
    await writeFile(helper, 'helper')
    return { installDir, exe: 'Varia SQL Manager.exe', helper, root: join(dir, '.Varia SQL Manager.update') }
  }
  // Main's own record, in the profile.
  const record = () => join(dir, 'profile', 'update-failed.json')
  const host = (spawn?: ApplyHost['spawn']) => ({ env: {}, record: record(), ...(spawn ? { spawn } : {}) })
  const where = (paths: StagingPaths) => ['--root', paths.root, '--install', paths.installDir]

  it('stages only where it can write the installation\'s folder and a folder beside it, leaving no probe behind', async () => {
    const paths = await installation()
    expect(await helperStaging(paths, host()).available()).toBe(true)
    // Neither a probe nor the staging folder: an installation that never updates gets nothing beside it.
    expect(await readdir(paths.installDir)).toEqual(['resources'])
    expect(await readdir(dir)).toEqual(['Varia SQL Manager'])
    expect(await helperStaging({ ...paths, installDir: join(dir, 'missing') }, host()).available()).toBe(false)
    // A file where the staging folder's parent would be: nothing can be made beside the installation.
    await writeFile(join(dir, 'blocked'), '')
    expect(await helperStaging({ ...paths, root: join(dir, 'blocked', 'update') }, host()).available()).toBe(false)
  })
  it('runs the installation\'s helper to check and unpack the archive, and rejects when it fails', async () => {
    const paths = await installation()
    const ok = fakeSpawn(undefined, 0), stop = new AbortController()
    await helperStaging(paths, host(ok.spawn)).stage(join(dir, 'release.zip'), '1.1.0', sha, stop.signal)
    expect(ok.calls).toEqual([{ command: paths.helper, args: ['stage', '--archive', join(dir, 'release.zip'), '--sha512', sha, ...where(paths), '--exe', 'Varia SQL Manager.exe', '--version', '1.1.0'], env: undefined, detached: undefined }])
    // Hidden, stopped when Varia closes, and never left unpacking for ever.
    expect(ok.spawned).toEqual([{ signal: stop.signal, timeout: stagingLimits.stageTimeoutMs, windowsHide: true, stdio: 'ignore' }])
    const stage = (spawn: ApplyHost['spawn']) => helperStaging(paths, host(spawn)).stage(join(dir, 'release.zip'), '1.1.0', sha, stop.signal)
    await expect(stage(fakeSpawn(undefined, 1).spawn)).rejects.toThrow('could not be unpacked')
    // The staging folder is not this user's alone (somebody else made it first).
    await expect(stage(fakeSpawn(undefined, 3).spawn)).rejects.toThrow('could not be unpacked')
    // Ended by a signal (the timeout, or Varia closing): no exit code, and not a success.
    await expect(stage(fakeSpawn(undefined, null).spawn)).rejects.toThrow('could not be unpacked')
    await expect(stage(fakeSpawn(new Error('spawn ENOENT')).spawn)).rejects.toThrow('ENOENT')
    // Another stage is still unpacking there: not this release's failure.
    await expect(stage(fakeSpawn(undefined, 4).spawn)).rejects.toBeInstanceOf(StagingBusy)
  })
  // The folder's name can be guessed, and somebody else may have made it and put a marker there: whether a release is
  // staged is the helper's answer, which looks at whose folder it is. Main reads no marker itself.
  it('asks the helper whether a release is staged, and believes no marker by itself', async () => {
    const paths = await installation()
    await mkdir(join(paths.root, 'app'), { recursive: true })
    await writeFile(join(paths.root, 'staged.json'), JSON.stringify({ version: '1.1.0', sha512: sha }))
    await writeFile(join(paths.root, 'app', 'Varia SQL Manager.exe'), 'planted')
    const yes = fakeSpawn(undefined, 0)
    expect(await helperStaging(paths, host(yes.spawn)).staged('1.1.0', sha)).toBe(true)
    expect(yes.calls).toEqual([{ command: paths.helper, args: ['check', ...where(paths), '--exe', 'Varia SQL Manager.exe', '--version', '1.1.0', '--sha512', sha], env: undefined, detached: undefined }])
    expect(yes.spawned).toEqual([{ signal: undefined, timeout: stagingLimits.askTimeoutMs, windowsHide: true, stdio: 'ignore' }])
    for (const answer of [fakeSpawn(undefined, 3), fakeSpawn(undefined, 1), fakeSpawn(undefined, null), fakeSpawn(new Error('spawn EACCES'))]) expect(await helperStaging(paths, host(answer.spawn)).staged('1.1.0', sha)).toBe(false)
  })
  // The record is what keeps a release on the installer in later runs, and the log says why it failed.
  // Staging cleanup routes exclusively through Varia.Updater.exe so IsOwnRoot/reparse-point checks guard paths.root.
  it('routes clear, markFailed, and remove through IsOwnRoot-guarded helper commands without raw rm on paths.root', async () => {
    const paths = await installation(), helper = fakeSpawn(undefined, 0), staging = helperStaging(paths, host(helper.spawn))
    await mkdir(join(paths.root, 'app', 'resources'), { recursive: true })
    await writeFile(join(paths.root, 'staged.json'), '{}')
    await staging.markFailed('1.1.0', true)
    expect(await readdir(join(dir, 'profile'))).toEqual(['update-failed.json'])
    await staging.clear()
    await staging.remove()
    expect(helper.calls).toEqual([
      { command: paths.helper, args: ['clear-failed', ...where(paths)], env: undefined, detached: undefined },
      { command: paths.helper, args: ['clear', ...where(paths)], env: undefined, detached: undefined },
      { command: paths.helper, args: ['remove', ...where(paths)], env: undefined, detached: undefined }
    ])
    // Node itself must never delete inside paths.root directly; only profile's own update-failed.json is removed by Node.
    expect(await readdir(join(dir, 'profile'))).toEqual([])
    expect(existsSync(join(paths.root, 'staged.json'))).toBe(true)
    // A helper that cannot run does not throw from cleanup or removal.
    await helperStaging(paths, host(fakeSpawn(new Error('spawn ENOENT')).spawn)).clear()
    await helperStaging(paths, host(fakeSpawn(new Error('spawn ENOENT')).spawn)).remove()
  })
  it('keeps a failed release\'s record in the profile, with whether it has been said, and reads only a version from one', async () => {
    const paths = await installation()
    const helper = fakeSpawn(undefined, 0)
    const staging = helperStaging(paths, host(helper.spawn))
    expect(await staging.failure()).toBeUndefined()
    // The helper's own record of a swap it had to undo carries only the version: nobody has been told yet.
    await mkdir(paths.root, { recursive: true })
    await writeFile(join(paths.root, 'failed.json'), JSON.stringify({ version: '1.1.0' }))
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: false })
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: false })
    // Said: main keeps it in the profile, and asks the helper to clear failed.json inside the owned root.
    await staging.markFailed('1.1.0', true)
    expect(helper.calls.at(-1)).toEqual({ command: paths.helper, args: ['clear-failed', ...where(paths)], env: undefined, detached: undefined })
    await rm(join(paths.root, 'failed.json'), { force: true })
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: true })
    expect(JSON.parse(await readFile(record(), 'utf8'))).toEqual({ version: '1.1.0', reported: true })
    // A later swap the helper had to undo, of another release, is news again.
    await writeFile(join(paths.root, 'failed.json'), JSON.stringify({ version: '1.2.0' }))
    expect(await staging.failure()).toEqual({ version: '1.2.0', reported: false })
    // The same release again is not.
    await writeFile(join(paths.root, 'failed.json'), JSON.stringify({ version: '1.1.0' }))
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: true })
    for (const bad of [JSON.stringify({ version: '..\\x' }), JSON.stringify({ version: `1.1.0-${'x'.repeat(70)}` }), '[1]', '{ not json', ' '.repeat(stagingLimits.markerBytes + 1)]) {
      await writeFile(join(paths.root, 'failed.json'), bad)
      await writeFile(record(), bad)
      expect(await staging.failure(), bad.slice(0, 20)).toBeUndefined()
    }
    // Recorded before anything was ever staged (the archive could not be unpacked): nothing is made beside the installation.
    await staging.remove()
    await rm(paths.root, { recursive: true, force: true })
    await staging.markFailed('1.2.0', true)
    expect(await staging.failure()).toEqual({ version: '1.2.0', reported: true })
    expect((await readdir(dir)).sort()).toEqual(['Varia SQL Manager', 'profile'].sort())
  })
  it('swaps through the installation helper apply subcommand without copying or spawning from paths.root in Node', async () => {
    const paths = await installation()
    await mkdir(paths.root, { recursive: true })
    const { calls, spawn } = fakeSpawn(undefined, 0)
    await applyStaged(paths, { version: '1.1.0', currentVersion: '1.0.0', pid: 4242, sha512: sha }, { env: { PATH: 'p' }, record: record(), spawn })
    // Main never copies into paths.root itself: the installation's helper verifies IsOwnRoot + staged.json, copies itself, and launches swap.
    expect(existsSync(join(paths.root, 'Varia.Updater.exe'))).toBe(false)
    expect(calls).toEqual([{ command: paths.helper, args: ['apply', '--pid', '4242', ...where(paths), '--exe', 'Varia SQL Manager.exe', '--version', '1.1.0', '--sha512', sha, '--from', '1.0.0'], env: { PATH: 'p' }, detached: undefined }])
  })
  // The helper may be ended before it can say anything (by security software, or the power), and main has exited by
  // then. Without a record made beforehand the release would stay "ready", and every restart would fail the same way.
  it('records the swap as failed before running apply, and rejects when apply exits non-zero (e.g. foreign root)', async () => {
    const paths = await installation(), staging = helperStaging(paths, host(fakeSpawn(undefined, 0).spawn))
    await mkdir(paths.root, { recursive: true })
    let recorded: unknown
    const { spawn } = fakeSpawn(undefined, 0)
    const watching = ((...args: Parameters<NonNullable<ApplyHost['spawn']>>) => { recorded = JSON.parse(readFileSync(record(), 'utf8')); return spawn(...args) }) as NonNullable<ApplyHost['spawn']>
    await applyStaged(paths, { version: '1.1.0', currentVersion: '1.0.0', pid: 1, sha512: sha }, host(watching))
    expect(recorded).toEqual({ version: '1.1.0', reported: false })
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: false })
    await staging.remove()
    // The helper cannot be started, or refuses a foreign root (exit code 3): the same record, and a rejection.
    await mkdir(paths.root, { recursive: true })
    await expect(applyStaged(paths, { version: '1.1.0', currentVersion: '1.0.0', pid: 1, sha512: sha }, host(fakeSpawn(new Error('spawn EACCES')).spawn))).rejects.toThrow('EACCES')
    expect(await staging.failure()).toEqual({ version: '1.1.0', reported: false })
    await staging.remove()
    await expect(applyStaged(paths, { version: '1.2.0', currentVersion: '1.0.0', pid: 1, sha512: sha }, host(fakeSpawn(undefined, 3).spawn))).rejects.toThrow('could not be applied')
    expect(await staging.failure()).toEqual({ version: '1.2.0', reported: false })
  })
  it('never runs raw Node rm or copyFile on paths.root and binds readMarker via bigint lstat + expect (C1)', () => {
    const stagingSource = readFileSync(join(__dirname, '..', 'src', 'main', 'update-staging.ts'), 'utf8')
    expect(stagingSource).not.toContain('copyFile')
    expect(stagingSource).not.toMatch(/rm\(\s*(?:join\(\s*paths\.root|paths\.root)/)
    expect(stagingSource).toContain('lstat(path, { bigint: true })')
    expect(stagingSource).toContain('expect: link')
  })
})
