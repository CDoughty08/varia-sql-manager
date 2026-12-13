import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { isFileServingAllowed, normalizePath, resolveConfig } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rendererDevServer } from '../electron.vite.config'
import { indexStoreFolder } from '../src/main/backend/index-store'
import { configureDevelopmentProfile, developmentCheckout, developmentDataRoot } from '../src/main/development-profile'

const cleanup = new Set<string>()
afterEach(() => {
  for (const directory of cleanup) rmSync(directory, { recursive: true, force: true })
  cleanup.clear()
})

function origin(directory: string) {
  const { host, port } = developmentCheckout(realpathSync.native(directory))
  return 'http://' + host + ':' + port
}

function fixture() {
  mkdirSync('artifacts', { recursive: true })
  const directory = mkdtempSync(resolve('artifacts', 'dev-profile-'))
  cleanup.add(directory)
  const root = realpathSync.native(directory)
  const worktree = join(root, 'checkout')
  const installed = join(root, 'installed')
  const home = join(root, 'home')
  for (const path of [worktree, installed, home]) mkdirSync(path)
  const env = { LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_DATA_HOME: join(home, 'data') }
  const data = developmentDataRoot(process.platform, env, home)!
  const profile = join(data, 'Varia-dev', developmentCheckout(worktree).key)
  const paths = { home, appData: root, userData: installed, sessionData: installed }
  const app = {
    getAppPath: () => worktree,
    getName: () => 'installed',
    getPath: (name: keyof typeof paths) => paths[name],
    setPath: vi.fn((name: 'userData' | 'sessionData', value: string) => { paths[name] = value })
  }
  const start = (url = origin(app.getAppPath())) => configureDevelopmentProfile(app, url, env)
  return { app, start, installed, paths, worktree, profile, env, data }
}

const link = (directory: string, target: string) => symlinkSync(target, directory, process.platform === 'win32' ? 'junction' : 'dir')

describe('development profile', () => {
  it('keeps both Electron paths and SearchIndex outside the checkout and leaves other profiles alone', () => {
    const { app, profile, installed, paths, worktree, env, start } = fixture()
    const old = join(worktree, '.varia-dev')
    mkdirSync(old)
    for (const path of [installed, old]) writeFileSync(join(path, 'workspace-layouts.json'), 'untouched')
    start()
    expect(paths.userData).toBe(profile)
    expect(paths.sessionData).toBe(profile)
    const index = indexStoreFolder(paths.userData, { defaultUserData: installed, platform: process.platform, env, homeDir: paths.home })
    expect(index).toBe(join(profile, 'SearchIndex'))
    mkdirSync(index)
    for (const path of [profile, index]) expect(realpathSync.native(path).startsWith(app.getAppPath() + sep)).toBe(false)
    if (process.platform !== 'win32') expect(statSync(profile).mode & 0o777).toBe(0o700)
    const marker = join(profile, 'settings.json')
    writeFileSync(marker, 'development')
    start()
    expect(readFileSync(marker, 'utf8')).toBe('development')
    for (const path of [installed, old]) expect(readFileSync(join(path, 'workspace-layouts.json'), 'utf8')).toBe('untouched')
    expect(existsSync(join(profile, 'workspace-layouts.json'))).toBe(false)
  })

  it('chooses local application data with absolute fallbacks', () => {
    expect(developmentDataRoot('win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\User')).toBe('D:\\Local')
    expect(developmentDataRoot('win32', { LOCALAPPDATA: '\\\\server\\share' }, 'C:\\User')).toBe('C:\\User\\AppData\\Local')
    expect(developmentDataRoot('win32', {}, 'relative')).toBeUndefined()
    expect(developmentDataRoot('darwin', {}, '/home')).toBe('/home/Library/Application Support')
    expect(developmentDataRoot('linux', { XDG_DATA_HOME: '/data' }, '/home')).toBe('/data')
    expect(developmentDataRoot('linux', { XDG_DATA_HOME: 'relative' }, '/home')).toBe('/home/.local/share')
    expect(developmentDataRoot('linux', {}, 'relative')).toBeUndefined()
  })

  it('uses the same profile and origin through aliases and a distinct key for another checkout', () => {
    const { app, start, paths, worktree, profile } = fixture()
    const alias = join(dirname(worktree), 'alias')
    link(alias, worktree)
    app.getAppPath = () => alias
    start(origin(worktree))
    expect(paths.userData).toBe(profile)
    const sibling = join(dirname(worktree), 'other')
    mkdirSync(sibling)
    app.getAppPath = () => sibling
    start()
    expect(paths.userData).not.toBe(profile)
    expect(dirname(paths.userData)).toBe(dirname(profile))
    // realpathSync.native can return a UNC name for a mapped drive. Only its hash enters the local path.
    expect(developmentCheckout('\\\\server\\share\\repo').key).toMatch(/^[a-f0-9]{24}$/)
  })

  it('rejects an unexpected origin before touching a profile', () => {
    const { app, profile, start } = fixture()
    for (const url of ['http://127.0.0.1:5173/', 'https://example.org', 'broken']) expect(() => start(url)).toThrow()
    expect(existsSync(profile)).toBe(false)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('tightens a pre-existing POSIX directory to owner-only access', () => {
    const { profile, start } = fixture()
    mkdirSync(profile, { recursive: true })
    chmodSync(profile, 0o755)
    start()
    expect(statSync(profile).mode & 0o777).toBe(0o700)
  })

  it.each(['parent', 'profile', 'index'])('refuses a redirected %s before changing either path', name => {
    const { app, profile, installed, start } = fixture()
    const directory = name === 'parent' ? dirname(profile) : name === 'index' ? join(profile, 'SearchIndex') : profile
    mkdirSync(dirname(directory), { recursive: true })
    link(directory, installed)
    expect(() => start()).toThrow(/isolate/)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it('refuses overlaps with the installed profile even when the directory does not exist yet', () => {
    const { app, paths, data, start } = fixture()
    paths.appData = data
    app.getName = () => 'Varia-dev'
    expect(() => start()).toThrow(/isolate/)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it('refuses local application data within the checkout', () => {
    const { app, paths, data, start } = fixture()
    app.getAppPath = () => paths.home
    expect(() => start()).toThrow(/isolate/)
    expect(existsSync(data)).toBe(false)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it.each(['userData', 'sessionData'] as const)('stops startup if Electron leaves %s on the installed path', ignored => {
    const { app, paths, start } = fixture()
    app.setPath.mockImplementation((key, path) => { if (key !== ignored) paths[key] = path })
    expect(() => start()).toThrow(/did not select/)
  })

  it('pins the checkout origin and keeps scratch data out of the renderer, watchers and package', async () => {
    const config = await resolveConfig({ configFile: false, envDir: false, server: rendererDevServer }, 'serve')
    const { host, port } = developmentCheckout(realpathSync.native(process.cwd()))
    expect(config.server).toMatchObject({ host, port, strictPort: true })
    const allowed = (path: string) => isFileServingAllowed(config, '/@fs/' + normalizePath(resolve(path)))
    for (const path of ['src/renderer/index.html', 'src/shared/layouts.ts', 'node_modules/react/index.js']) expect(allowed(path)).toBe(true)
    for (const path of ['.varia-dev/settings.json', '.varia-dev/WorkbenchProfile-v2/WorkbenchAutoRecover/query.sql', 'src/.env', 'src/test.key']) {
      expect(allowed(path)).toBe(false)
    }
    expect(config.server.watch?.ignored).toBe('**/.varia-dev/**')
    expect(config.server.watch?.exclude).toContain('**/.varia-dev/**')
    expect(readFileSync('electron-builder.yml', 'utf8')).toMatch(/^files:\r?\n  - out\/\*\*\/\*\r?\nextraResources:/m)
  })

  it('reports isolation failure and exits before stores or the instance lock, only on unpackaged development runs', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    const dev = main.indexOf('if (developmentUrl && !testSeams) {')
    expect(dev).toBeGreaterThan(0)
    expect(main.slice(0, dev)).toContain('const developmentUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined')
    expect(main.slice(0, dev)).toContain("const testSeams = process.env.VARIA_SMOKE_TEST === '1' && !app.isPackaged")
    const beforeStores = main.slice(dev, Math.min(main.indexOf('new SqlFileStore('), main.indexOf("app.getPath('userData')"), main.indexOf('app.requestSingleInstanceLock(')))
    expect(beforeStores).toMatch(/try \{ configureDevelopmentProfile\(app, developmentUrl\) \}\s+catch \{[\s\S]*?console\.error\('Varia cannot start\.[^\n]+\s+process\.exit\(1\)/)
    expect(main).toContain("if (testSeams && process.env.VARIA_TEST_USER_DATA) app.setPath('userData', process.env.VARIA_TEST_USER_DATA)")
    expect(readFileSync('.gitignore', 'utf8').split('\n')).toContain('/.varia-dev/')
  })
})
