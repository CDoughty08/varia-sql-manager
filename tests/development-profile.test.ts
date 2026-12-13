import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isFileServingAllowed, normalizePath, resolveConfig } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rendererDevServer } from '../electron.vite.config'
import { configureDevelopmentProfile } from '../src/main/development-profile'

const cleanup = new Set<string>()
afterEach(() => {
  for (const directory of cleanup) rmSync(directory, { recursive: true, force: true })
  cleanup.clear()
})

function fixture() {
  mkdirSync('artifacts', { recursive: true })
  const directory = mkdtempSync(resolve('artifacts', 'dev-profile-'))
  cleanup.add(directory)
  const root = realpathSync.native(directory)
  const worktree = join(root, 'checkout')
  const installed = join(root, 'installed')
  mkdirSync(worktree)
  mkdirSync(installed)
  const paths = { appData: root, userData: installed, sessionData: installed }
  const app = {
    getAppPath: () => worktree,
    getName: () => 'installed',
    getPath: (name: keyof typeof paths) => paths[name],
    setPath: vi.fn((name: 'userData' | 'sessionData', value: string) => { paths[name] = value })
  }
  return { app, installed, paths, worktree, profile: join(worktree, '.varia-dev') }
}

describe('development profile', () => {
  it('sets and verifies both Electron paths in a private worktree directory, reusable across launches', () => {
    const { app, profile, installed, paths } = fixture()
    const original = join(installed, 'workspace-layouts.json')
    writeFileSync(original, 'untouched')
    configureDevelopmentProfile(app)
    expect(paths.userData).toBe(profile)
    expect(paths.sessionData).toBe(profile)
    if (process.platform !== 'win32') expect(statSync(profile).mode & 0o777).toBe(0o700)
    const marker = join(profile, 'settings.json')
    writeFileSync(marker, 'development')
    configureDevelopmentProfile(app)
    expect(readFileSync(marker, 'utf8')).toBe('development')
    expect(readFileSync(original, 'utf8')).toBe('untouched')
  })

  it('refuses a redirected directory before changing either path', () => {
    const { app, profile, installed } = fixture()
    symlinkSync(installed, profile, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => configureDevelopmentProfile(app)).toThrow(/isolate/)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it('refuses overlaps with the installed profile even when the directory does not exist yet', () => {
    const { app, installed } = fixture()
    app.getAppPath = () => installed
    expect(() => configureDevelopmentProfile(app)).toThrow(/isolate/)
    expect(app.setPath).not.toHaveBeenCalled()
  })

  it.each(['userData', 'sessionData'] as const)('stops startup if Electron leaves %s on the installed path', ignored => {
    const { app, paths } = fixture()
    app.setPath.mockImplementation((key, path) => { if (key !== ignored) paths[key] = path })
    expect(() => configureDevelopmentProfile(app)).toThrow(/did not select/)
  })

  it('keeps scratch data out of the renderer server, both file watchers and the app package', async () => {
    const config = await resolveConfig({ configFile: false, envDir: false, server: rendererDevServer }, 'serve')
    const allowed = (path: string) => isFileServingAllowed(config, '/@fs/' + normalizePath(resolve(path)))
    for (const path of ['src/renderer/index.html', 'src/shared/layouts.ts', 'node_modules/react/index.js']) expect(allowed(path)).toBe(true)
    for (const path of ['.varia-dev/settings.json', '.varia-dev/WorkbenchProfile-v2/WorkbenchAutoRecover/query.sql', 'src/.env', 'src/test.key']) {
      expect(allowed(path)).toBe(false)
    }
    expect(config.server.watch?.ignored).toBe('**/.varia-dev/**')
    expect(config.server.watch?.exclude).toContain('**/.varia-dev/**')
    expect(readFileSync('electron-builder.yml', 'utf8')).toMatch(/^files:\r?\n  - out\/\*\*\/\*\r?\nextraResources:/m)
  })

  it('applies only to the unpackaged development renderer before stores or the instance lock', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    const dev = main.indexOf('if (developmentUrl && !testSeams) configureDevelopmentProfile(app)')
    expect(dev).toBeGreaterThan(0)
    expect(main.slice(0, dev)).toContain('const developmentUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined')
    expect(main.slice(0, dev)).toContain("const testSeams = process.env.VARIA_SMOKE_TEST === '1' && !app.isPackaged")
    expect(dev).toBeLessThan(main.indexOf('new SqlFileStore('))
    expect(dev).toBeLessThan(main.indexOf("app.getPath('userData')"))
    expect(dev).toBeLessThan(main.indexOf('app.requestSingleInstanceLock('))
    expect(main).toContain("if (testSeams && process.env.VARIA_TEST_USER_DATA) app.setPath('userData', process.env.VARIA_TEST_USER_DATA)")
    expect(readFileSync('.gitignore', 'utf8').split('\n')).toContain('/.varia-dev/')
  })
})
