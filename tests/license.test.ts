import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { productCopyright, productLicense } from '../src/shared/product'
// @ts-expect-error The script is plain JavaScript without declarations.
import { runtimePacks, stageProductLicenses, stageRuntimeNotices } from '../scripts/license-files.mjs'
// @ts-expect-error The script is plain JavaScript without declarations.
import { bundledPackages, importedPackages, inputs, installerLicense, installerLicensePath, listed, notices, noticesPath, nugetCacheComplete } from '../scripts/third-party-notices.mjs'

const read = (path: string) => readFileSync(path, 'utf8')
const { lock, inventory, nugetCache } = inputs() as { lock: { packages: Record<string, { license?: string }> }; inventory: { id: string; version: string }[]; nugetCache: string }
const text = read(noticesPath)

let directory: string | undefined
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); directory = undefined })

describe('MIT license', () => {
  it('has the MIT text in LICENSE, and every place that names the license agrees', () => {
    const license = read('LICENSE')
    expect(license).toMatch(/^MIT License\n\nCopyright \(c\) \d{4} \S.*\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n/)
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND')
    expect(JSON.parse(read('package.json')).license).toBe('MIT')
    // About shows the same license and holder (docs/about.md).
    expect(license.split('\n').slice(0, 3)).toEqual([productLicense, '', `Copyright (c) ${productCopyright.replace('© ', '')}`])
    expect(lock.packages[''].license).toBe('MIT')
    expect(read('backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj')).toContain('<PackageLicenseExpression>MIT</PackageLicenseExpression>')
    expect(read('README.md')).toMatch(/\[MIT License\]\(LICENSE\)/)
    expect(read('CLAUDE.md')).toMatch(/MIT \(`LICENSE`\)/)
    for (const file of ['README.md', 'CLAUDE.md']) expect(read(file), file).not.toMatch(/No license has been chosen/i)
  })

  it('ships LICENSE and THIRD-PARTY-NOTICES.txt in every package and the .NET runtime notices beside the backend', () => {
    const builder = read('electron-builder.yml')
    const shared = builder.slice(builder.indexOf('\nextraResources:\n'), builder.indexOf('\nartifactName:'))
    expect(shared).toContain('\n  - from: LICENSE\n    to: LICENSE.txt\n')
    expect(shared).toContain('\n  - from: THIRD-PARTY-NOTICES.txt\n    to: THIRD-PARTY-NOTICES.txt')
    expect(read('scripts/package-prepare.mjs')).toContain("stageRuntimeNotices({ depsPath: join(stagingBackendDir, 'Varia.Backend.deps.json'), outputDir: releaseBackendDir })")
    const remote = read('scripts/build-ssis-remote-host.mjs')
    expect(remote).toContain('stageProductLicenses(values.output)')
    expect(remote).toContain("stageRuntimeNotices({ depsPath: join(values.output, 'Varia.SsisRemoteHost.deps.json'), outputDir: values.output })")
  })

  it('shows LICENSE and the SqlClient SNI terms on the Windows installer license page, before anything is installed', () => {
    expect(read('electron-builder.yml')).toMatch(/^nsis:\n(?: {2}.*\n)*? {2}license: build\/installer-license\.txt$/m)
    const page = read(installerLicensePath)
    expect(page).toBe(installerLicense())
    expect(page.startsWith(read('LICENSE').trimEnd())).toBe(true)
    expect(page).toContain('Microsoft.Data.SqlClient.SNI.dll is licensed under the Microsoft Software License Terms')
    expect(page).toContain('By installing Varia SQL Manager you agree')
    const smoke = read('scripts/windows-installer-smoke.ps1'), agree = smoke.indexOf("Find-Button $process '^I Agree$'")
    expect(agree).toBeGreaterThan(smoke.indexOf("Find-Button $process '^Next'"))
    expect(agree).toBeLessThan(smoke.indexOf("Find-Button $process '^Install$'"))
  })

  it('stages each runtime pack\'s license files from the NuGet cache, and refuses a publish without them', () => {
    directory = mkdtempSync(join(tmpdir(), 'varia-license-'))
    const cache = join(directory, 'cache'), output = join(directory, 'out'), depsPath = join(directory, 'app.deps.json')
    const deps = { libraries: { 'Some.Package/1.0.0': { type: 'package' }, 'runtimepack.Microsoft.NETCore.App.Runtime.win-x64/11.0.0': { type: 'runtimepack' }, 'runtimepack.Microsoft.AspNetCore.App.Runtime.win-x64/11.0.0': { type: 'runtimepack' } } }
    expect(runtimePacks(deps)).toEqual([{ id: 'Microsoft.AspNetCore.App.Runtime.win-x64', version: '11.0.0' }, { id: 'Microsoft.NETCore.App.Runtime.win-x64', version: '11.0.0' }])
    writeFileSync(depsPath, JSON.stringify(deps))
    for (const id of ['microsoft.netcore.app.runtime.win-x64', 'microsoft.aspnetcore.app.runtime.win-x64']) {
      mkdirSync(join(cache, id, '11.0.0'), { recursive: true })
      writeFileSync(join(cache, id, '11.0.0', 'LICENSE.TXT'), `${id} license`)
      if (!id.includes('aspnetcore')) writeFileSync(join(cache, id, '11.0.0', 'THIRD-PARTY-NOTICES.TXT'), 'notices')
    }
    expect(() => stageRuntimeNotices({ depsPath, outputDir: output, cache })).toThrow(/Microsoft\.AspNetCore\.App\.Runtime\.win-x64 11\.0\.0 runtime pack must supply THIRD-PARTY-NOTICES\.TXT/)
    writeFileSync(join(cache, 'microsoft.aspnetcore.app.runtime.win-x64', '11.0.0', 'THIRD-PARTY-NOTICES.TXT'), 'notices')
    expect(stageRuntimeNotices({ depsPath, outputDir: output, cache })).toEqual([
      'Microsoft.AspNetCore.App.Runtime.win-x64-LICENSE.txt', 'Microsoft.AspNetCore.App.Runtime.win-x64-THIRD-PARTY-NOTICES.txt',
      'Microsoft.NETCore.App.Runtime.win-x64-LICENSE.txt', 'Microsoft.NETCore.App.Runtime.win-x64-THIRD-PARTY-NOTICES.txt'
    ])
    expect(read(join(output, 'licenses', 'Microsoft.NETCore.App.Runtime.win-x64-LICENSE.txt'))).toBe('microsoft.netcore.app.runtime.win-x64 license')
    writeFileSync(depsPath, JSON.stringify({ libraries: { 'Some.Package/1.0.0': { type: 'package' } } }))
    expect(() => stageRuntimeNotices({ depsPath, outputDir: output, cache })).toThrow(/names no runtime pack/)
    stageProductLicenses(output)
    expect(read(join(output, 'LICENSE.txt'))).toBe(read('LICENSE'))
    expect(read(join(output, 'THIRD-PARTY-NOTICES.txt'))).toBe(text)
  })
})

describe('third-party notices (node scripts/third-party-notices.mjs regenerates them)', () => {
  const bundled = bundledPackages(lock) as { name: string; version: string; path: string }[]

  it('finds the packages the application bundles from the imports under src/', () => {
    const roots = importedPackages(lock) as string[]
    for (const name of ['react', 'react-dom', 'zod', 'monaco-editor', 'dockview-react', 'pixi.js']) expect(roots, name).toContain(name)
    expect(roots).not.toContain('electron')
    // Reached only through another package: Monaco's sanitizer and markdown, React's scheduler.
    for (const name of ['dompurify', 'marked', 'scheduler']) expect(bundled.map(item => item.name), name).toContain(name)
    expect(bundled.some(item => item.name.startsWith('@types/'))).toBe(false)
  })

  it('lists every bundled npm package and every backend NuGet package at its locked version, and nothing stale', () => {
    expect(listed(text, '4. JAVASCRIPT PACKAGES')).toEqual(bundled.map(item => `${item.name} ${item.version}`))
    expect(listed(text, '5. .NET PACKAGES')).toEqual(inventory.map(item => `${item.id} ${item.version}`))
  })

  it('bundles only permissive npm licenses, taking DOMPurify under Apache-2.0', () => {
    const allowed = new Set(['MIT', 'ISC', 'BSD-3-Clause', 'Apache-2.0', '0BSD'])
    const licenses = bundled.map(item => [item.name, lock.packages[item.path].license ?? JSON.parse(read(join(item.path, 'package.json'))).license])
    expect(licenses.filter(([name, license]) => !allowed.has(license) && name !== 'dompurify')).toEqual([])
    expect(Object.fromEntries(licenses).dompurify).toBe('(MPL-2.0 OR Apache-2.0)')
    expect(text).toContain('dompurify ' + bundled.find(item => item.name === 'dompurify')!.version + '\n  License: Apache-2.0 (offered as (MPL-2.0 OR Apache-2.0))')
  })

  it('states the terms of what is not open source or needs attribution', () => {
    expect(text).toMatch(/Microsoft\.Data\.SqlClient\.SNI \(Windows packages only\)/)
    expect(text).toContain('MICROSOFT SOFTWARE LICENSE TERMS')
    expect(text).toContain('Creative Commons Attribution 4.0 International')
    expect(text).toContain('LICENSES.chromium.html')
    expect(text).toContain('SQLite is Public Domain')
    expect(existsSync('build/licenses/Apache-2.0.txt')).toBe(true)
  })

  // The license texts come from the NuGet cache, which holds every package only after both solutions are restored.
  it.skipIf(!nugetCacheComplete(inventory, nugetCache))('is exactly what the generator writes', () => {
    expect(notices({ lock, inventory, nugetCache })).toBe(text)
  })
})
