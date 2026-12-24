import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { asarProblems, bareImports, builtScripts, isReadyToRun, readAsar, readyToRunAssemblies } from '../scripts/packaged-contents.mjs'
// @ts-expect-error The script is plain JavaScript without declarations.
import { mergeCoLocatedApphosts, mergeDualApphosts } from '../scripts/package-prepare.mjs'

const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs') as {
  parseDirectoryBuildProps: () => { netTfm: string; netVersion: string; netMajor: number; scriptSdkTfm: string }
}
const backendTfms = parseDirectoryBuildProps()

/** An archive as electron-builder writes one: the header's size, the JSON header (both Chromium pickles), then the files. */
function asar(files: Record<string, string>): Buffer {
  const tree: { files: Record<string, unknown> } = { files: {} }
  const bodies: Buffer[] = []
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split('/'), body = Buffer.from(text)
    let node = tree
    for (const part of parts.slice(0, -1)) node = (node.files[part] ??= { files: {} }) as typeof tree
    node.files[parts.at(-1)!] = { size: body.length, offset: String(offset) }
    bodies.push(body)
    offset += body.length
  }
  const json = Buffer.from(JSON.stringify(tree))
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4)
  json.copy(padded)
  const header = Buffer.alloc(8 + padded.length)
  header.writeUInt32LE(4 + padded.length, 0)
  header.writeUInt32LE(json.length, 4)
  padded.copy(header, 8)
  const size = Buffer.alloc(8)
  size.writeUInt32LE(4, 0)
  size.writeUInt32LE(header.length, 4)
  return Buffer.concat([size, header, ...bodies])
}

let directory: string | undefined
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined })

describe('Packaging (issue #163)', () => {
  it('has no runtime dependencies, so electron-vite bundles every package into out/ and electron-builder ships no node_modules', async () => {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'))
    expect(pkg.dependencies ?? {}).toEqual({})
    expect(pkg.optionalDependencies ?? {}).toEqual({})
    for (const name of ['zod', 'react', 'monaco-editor']) expect(pkg.devDependencies[name], name).toBeDefined()
    // electron-vite externalizes `dependencies` for main and preload; nothing may turn that back on or list externals.
    const config = await readFile('electron.vite.config.ts', 'utf8')
    expect(config).not.toMatch(/externalizeDeps|external\s*:/)
  })
  it('finds the modules a bundle loads by bare name', () => {
    const code = 'import { app } from "electron";\nimport { readFile } from "node:fs/promises";\nimport { z } from "zod";\nimport "side-effect";\nexport * from "re-export";\nconst x = require("legacy");\nconst y = await import("lazy");\nimport local from "./chunk.js";\nconst text = "from \\"name\\"";'
    expect(bareImports(code).sort()).toEqual(['electron', 'lazy', 'legacy', 'node:fs/promises', 're-export', 'side-effect', 'zod'])
  })
  it('reads a packaged archive and reports node_modules and unbundled imports in main and preload', async () => {
    await mkdir('artifacts', { recursive: true })
    directory = await mkdtemp(join(resolve('artifacts'), 'asar-test-'))
    const clean = join(directory, 'clean.asar'), shipped = join(directory, 'shipped.asar')
    await writeFile(clean, asar({ 'package.json': '{}', 'out/main/index.js': 'import { app } from "electron";\nimport { join } from "node:path";\n', 'out/preload/index.cjs': 'const e = require("electron");', 'out/renderer/index.html': '<html></html>' }))
    await writeFile(shipped, asar({ 'out/main/index.js': 'import { app } from "electron";\nimport { z } from "zod";\n', 'node_modules/zod/package.json': '{}' }))
    const contents = readAsar(clean)
    expect([...contents.keys()].sort()).toEqual(['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html', 'package.json'])
    expect(contents.get('out/preload/index.cjs')?.toString()).toBe('const e = require("electron");')
    expect(asarProblems(contents)).toEqual([])
    expect(asarProblems(readAsar(shipped))).toEqual(['app.asar holds 1 node_modules files, such as node_modules/zod/package.json', 'out/main/index.js loads zod, which is not bundled'])
  })
  it("accepts Node's own modules with or without the node: prefix", () => {
    const contents = new Map([['out/main/index.js', Buffer.from('import { join } from "path";\nimport fs from "fs";\nimport { app } from "electron";\nconst w = require("worker_threads");\nimport { z } from "zod";\n')]])
    expect(asarProblems(contents)).toEqual(['out/main/index.js loads zod, which is not bundled'])
  })
  it('checks the built main and preload in every npm run check and build:smoke, not only in a release', async () => {
    const { steps, plan } = await import('../scripts/check.mjs')
    expect(steps['electron-vite build']).toBe('npx electron-vite build && node scripts/packaged-contents.mjs')
    expect(JSON.stringify(plan({ cpus: 4, build: true }))).toContain('electron-vite build')
    await mkdir('artifacts', { recursive: true })
    directory = await mkdtemp(join(resolve('artifacts'), 'out-test-'))
    await mkdir(join(directory, 'out', 'main', 'chunks'), { recursive: true })
    await mkdir(join(directory, 'out', 'preload'), { recursive: true })
    await mkdir(join(directory, 'out', 'renderer'), { recursive: true })
    await writeFile(join(directory, 'out', 'main', 'index.js'), 'import { app } from "electron";\nimport "./chunks/a.js";\n')
    await writeFile(join(directory, 'out', 'main', 'chunks', 'a.js'), 'import { z } from "zod";\n')
    await writeFile(join(directory, 'out', 'preload', 'index.cjs'), 'const e = require("electron");')
    await writeFile(join(directory, 'out', 'renderer', 'index.js'), 'import "react";')
    const built = builtScripts(directory)
    expect([...built.keys()].sort()).toEqual(['out/main/chunks/a.js', 'out/main/index.js', 'out/preload/index.cjs'])
    expect(asarProblems(built)).toEqual(['out/main/chunks/a.js loads zod, which is not bundled'])
    const run = (cwd: string) => spawnSync(process.execPath, [resolve('scripts/packaged-contents.mjs')], { cwd, encoding: 'utf8' })
    const failed = run(directory)
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('out/main/chunks/a.js loads zod')
    await writeFile(join(directory, 'out', 'main', 'chunks', 'a.js'), 'import { join } from "node:path";\n')
    expect(run(directory).status).toBe(0)
  })
  // The packages main and the page run (zod, React, Monaco, DOMPurify through Monaco) are devDependencies only because
  // electron-vite bundles them; `npm audit --omit=dev` and other production-only gates would pass over them.
  it('audits every package, since the bundled ones are devDependencies', async () => {
    const workflows = await Promise.all(readdirSync('.github/workflows').map(name => readFile(join('.github/workflows', name), 'utf8')))
    for (const text of [...workflows, await readFile('package.json', 'utf8')]) expect(text).not.toMatch(/npm audit[^\n]*(--omit[= ]dev|--production|--only[= ]prod)/)
    const readme = await readFile('README.md', 'utf8')
    expect(readme).toMatch(/devDependencies[^\n]*ship/)
  })
  it('publishes the release backend ReadyToRun, restored locked from packages.lock.json for every release RID', async () => {
    const project = await readFile('backend/Varia.Backend/Varia.Backend.csproj', 'utf8')
    const release = await readFile('.github/workflows/release.yml', 'utf8'), pack = await readFile('.github/workflows/package.yml', 'utf8')
    // Only a RID-specific publish: Debug and Release builds, the checks and the benchmarks stay IL.
    expect(project).toContain(`<PublishReadyToRun Condition="'$(RuntimeIdentifier)' != ''">true</PublishReadyToRun>`)
    const rids = [...release.matchAll(/^ +rid: ([\w-]+)$/gm)].map(match => match[1]).sort()
    expect(rids).toEqual(['linux-x64', 'osx-arm64', 'win-x64'])
    expect(/<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(project)?.[1].split(';').sort()).toEqual(rids)
    const lock = JSON.parse(await readFile('backend/Varia.Backend/packages.lock.json', 'utf8'))
    for (const rid of rids) expect(Object.keys(lock.dependencies), rid).toContain(`${backendTfms.netTfm}/${rid}`)
    // Without locked mode, the RID's restore re-resolves packages silently instead of using the lock file.
    const prepare = await readFile('scripts/package-prepare.mjs', 'utf8')
    expect(pack).toContain('node scripts/package-prepare.mjs --rid ${{ inputs.rid }}')
    expect(prepare).toContain('dotnet publish backend/Varia.Backend/Varia.Backend.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingBackendDir}')
    expect(prepare).toContain('dotnet publish backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingLangHostDir}')
    expect(prepare).toContain('dotnet publish backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingRunnerDir}')
    expect(readyToRunAssemblies).toContain('Varia.Backend.dll')
    // CI's Linux benchmarks publish the same way on every pull request and hand it to the node bench, which fails unless
    // those assemblies are ReadyToRun (tests/bench/backend.bench.ts).
    const ci = await readFile('.github/workflows/ci.yml', 'utf8')
    const bench = ci.slice(ci.indexOf('\n  bench-linux:'), ci.indexOf('\n  regressions:'))
    expect(bench).toContain('dotnet publish backend/Varia.Backend/Varia.Backend.csproj -c Release -r linux-x64 --self-contained true -p:RestoreLockedMode=true -o "$GITHUB_WORKSPACE/artifacts/bench-backend")')
    expect(bench).toMatch(/env:\n {10}VARIA_BENCH_BACKEND: artifacts\/bench-backend\/Varia\.Backend\n {8}run: \|\n {10}npm run bench\n/)
    const nodeBench = await readFile('tests/bench/backend.bench.ts', 'utf8')
    expect(nodeBench).toContain("readyToRunAssemblies.filter(name => !isReadyToRun(join(dirname(published), name)))")
  })
  it('tells ReadyToRun assemblies from IL-only ones, as the packaged smoke test reads the backend', () => {
    // The shared framework ships ReadyToRun; its reference pack is IL only.
    const runtimes = spawnSync('dotnet', ['--list-runtimes'], { encoding: 'utf8' }).stdout
    const runtimePattern = new RegExp(`^Microsoft\\.NETCore\\.App (${backendTfms.netMajor}\\.\\S+) \\[(.+)\\]$`, 'm')
    const [, version, folder] = runtimePattern.exec(runtimes) ?? []
    expect(version, runtimes).toBeDefined()
    const shared = join(folder, version)
    expect(isReadyToRun(join(shared, 'System.Text.Json.dll'))).toBe(true)
    const refs = join(dirname(dirname(folder)), 'packs', 'Microsoft.NETCore.App.Ref')
    const ref = join(refs, readdirSync(refs).filter(name => name.startsWith(`${backendTfms.netMajor}.`)).sort().at(-1)!, 'ref', backendTfms.netTfm, 'System.Text.Json.dll')
    expect(isReadyToRun(ref)).toBe(false)
    expect(isReadyToRun(join(shared, 'Microsoft.NETCore.App.deps.json'))).toBe(false)
  })
  it('isolates Windows Varia.SsisHost (.NET Framework 4.8 x64) with zero Microsoft.SqlServer compile refs and wires packaging', async () => {
    const project = await readFile('backend/Varia.SsisHost/Varia.SsisHost.csproj', 'utf8')
    const slnx = await readFile('Varia.SsisHost.slnx', 'utf8')
    const mainSlnx = await readFile('Varia.SqlManager.slnx', 'utf8')
    expect(slnx).toContain('backend/Varia.SsisHost/Varia.SsisHost.csproj')
    expect(slnx).toContain('backend/Varia.SsisHost.Tests/Varia.SsisHost.Tests.csproj')
    expect(mainSlnx).not.toContain('Varia.SsisHost')
    expect(project).toContain('<TargetFramework>net48</TargetFramework>')
    expect(project).toContain('<PlatformTarget>x64</PlatformTarget>')
    expect(project).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    expect(project).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    expect(project).toContain('<TreatWarningsAsErrors>true</TreatWarningsAsErrors>')
    expect(project.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/Microsoft\.SqlServer/i)
    const testProject = await readFile('backend/Varia.SsisHost.Tests/Varia.SsisHost.Tests.csproj', 'utf8')
    expect(testProject).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    expect(testProject.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/Microsoft\.SqlServer/i)
    const builder = await readFile('electron-builder.yml', 'utf8')
    expect(builder).toContain('from: artifacts/ssis-host')
    expect(builder).toContain('to: ssis-host')
    const smoke = await readFile('scripts/packaged-smoke.mjs', 'utf8')
    expect(smoke).toContain("resolve(resources, 'ssis-host', 'Varia.SsisHost.exe')")
  })
  it('isolates Varia.Ssis.ScriptLangHost with zero shared ProjectReferences, IL-only Roslyn, and en-only satellites', async () => {
    const project = await readFile('backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj', 'utf8')
    const mainSlnx = await readFile('Varia.SqlManager.slnx', 'utf8')
    expect(mainSlnx).toContain('backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj')
    expect(project).toContain('<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>')
    expect(project).toContain('<PublishReadyToRun>false</PublishReadyToRun>')
    expect(project).toContain('<SatelliteResourceLanguages>en</SatelliteResourceLanguages>')
    expect(project).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    expect(project).toContain(`<EnableRuntimePackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableRuntimePackDownload>`)
    expect(project).toContain(`<EnableAppHostPackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableAppHostPackDownload>`)
    const stripped = project.replace(/<!--[\s\S]*?-->/g, '')
    expect(stripped).not.toContain('<ProjectReference')
    expect(stripped).not.toContain('InternalsVisibleTo')
    const smoke = await readFile('scripts/packaged-smoke.mjs', 'utf8')
    expect(smoke).toContain('Varia.Ssis.ScriptLangHost.dll')
    const appimage = await readFile('scripts/appimage-check.mjs', 'utf8')
    expect(appimage).toContain('resources/backend/Varia.Ssis.ScriptLangHost')
  })
  it('merges staged dual apphosts deterministically while preserving R2R binaries and failing loudly on DLL version or hash conflicts', async () => {
    await mkdir('artifacts', { recursive: true })
    directory = await mkdtemp(join(resolve('artifacts'), 'dual-merge-test-'))
    const backendDir = join(directory, 'staging-backend')
    const langHostDir = join(directory, 'staging-langhost')
    const outputDir = join(directory, 'release-backend')
    await mkdir(join(langHostDir, 'en'), { recursive: true })
    await mkdir(backendDir, { recursive: true })

    const makeDeps = (pkgVersion: string, asmVersion: string, projectName: string) => ({
      runtimeTarget: { name: '.NETCoreApp,Version=v11.0/win-x64' },
      targets: {
        '.NETCoreApp,Version=v11.0/win-x64': {
          [`${projectName}/1.0.0`]: { runtime: { [`${projectName}.dll`]: {} } },
          [`Shared.Pkg/${pkgVersion}`]: { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: asmVersion, fileVersion: asmVersion } } }
        }
      },
      libraries: {
        [`${projectName}/1.0.0`]: { type: 'project' },
        [`Shared.Pkg/${pkgVersion}`]: { type: 'package' }
      }
    })

    await writeFile(join(backendDir, 'Varia.Backend.exe'), 'backend-exe')
    await writeFile(join(backendDir, 'Varia.Backend.dll'), 'backend-r2r')
    await writeFile(join(backendDir, 'Varia.Backend.deps.json'), JSON.stringify(makeDeps('1.0.0', '1.0.0.0', 'Varia.Backend')))
    await writeFile(join(backendDir, 'Shared.Pkg.dll'), 'SHARED-R2R-BINARY')
    await writeFile(join(backendDir, 'coreclr.dll'), 'IDENTICAL-NATIVE-CORECLR')

    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.exe'), 'langhost-exe')
    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.dll'), 'langhost-il')
    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify(makeDeps('1.0.0', '1.0.0.0', 'Varia.Ssis.ScriptLangHost')))
    await writeFile(join(langHostDir, 'Shared.Pkg.dll'), 'SHARED-IL-ONLY-BINARY')
    await writeFile(join(langHostDir, 'coreclr.dll'), 'IDENTICAL-NATIVE-CORECLR')
    await writeFile(join(langHostDir, 'Microsoft.CodeAnalysis.CSharp.dll'), 'roslyn-il')
    await writeFile(join(langHostDir, 'en', 'Microsoft.CodeAnalysis.CSharp.resources.dll'), 'roslyn-en')

    // Happy path: identical versions merge cleanly and preserve Varia.Backend's R2R binary (never overwritten by IL-only).
    const summary = mergeDualApphosts({ backendDir, langHostDir, outputDir, rid: 'win-x64' })
    expect(summary.langHostUniqueFiles).toBe(5)
    expect(await readFile(join(outputDir, 'Shared.Pkg.dll'), 'utf8')).toBe('SHARED-R2R-BINARY')
    expect(await readFile(join(outputDir, 'Microsoft.CodeAnalysis.CSharp.dll'), 'utf8')).toBe('roslyn-il')
    expect(await readFile(join(outputDir, 'en', 'Microsoft.CodeAnalysis.CSharp.resources.dll'), 'utf8')).toBe('roslyn-en')

    // Conflict 1: package/assembly version mismatch in .deps.json fails loudly.
    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify(makeDeps('2.0.0', '2.0.0.0', 'Varia.Ssis.ScriptLangHost')))
    expect(() => mergeDualApphosts({ backendDir, langHostDir, outputDir, rid: 'win-x64' })).toThrow(/Dual-apphost \.deps\.json conflict[\s\S]*Shared\.Pkg/)

    // Restore matching deps, then test Conflict 2: differing SHA-256 hash on an unverified overlapping binary fails loudly.
    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify(makeDeps('1.0.0', '1.0.0.0', 'Varia.Ssis.ScriptLangHost')))
    await writeFile(join(langHostDir, 'coreclr.dll'), 'MISMATCHED-NATIVE-CORECLR')
    expect(() => mergeDualApphosts({ backendDir, langHostDir, outputDir, rid: 'win-x64' })).toThrow(/Dual-apphost file collision[\s\S]*coreclr\.dll/)

    // Restore coreclr.dll and test 3-apphost co-located merge (Varia.Backend + ScriptLangHost + Varia.Ssis.Runner) with pairwise checks.
    await writeFile(join(langHostDir, 'coreclr.dll'), 'IDENTICAL-NATIVE-CORECLR')
    const runnerDir = join(directory, 'staging-runner')
    await mkdir(runnerDir, { recursive: true })
    await writeFile(join(runnerDir, 'Varia.Ssis.Runner.exe'), 'runner-exe')
    await writeFile(join(runnerDir, 'Varia.Ssis.Runner.dll'), 'runner-r2r')
    await writeFile(join(runnerDir, 'Varia.Ssis.Runner.deps.json'), JSON.stringify(makeDeps('1.0.0', '1.0.0.0', 'Varia.Ssis.Runner')))
    await writeFile(join(runnerDir, 'Shared.Pkg.dll'), 'SHARED-RUNNER-R2R')
    await writeFile(join(runnerDir, 'coreclr.dll'), 'IDENTICAL-NATIVE-CORECLR')
    await writeFile(join(runnerDir, 'Varia.Ssis.Engine.dll'), 'engine-r2r')

    const triSummary = mergeCoLocatedApphosts({ backendDir, langHostDir, runnerDir, outputDir, rid: 'win-x64' })
    expect(triSummary.runnerUniqueFiles).toBe(4)
    expect(await readFile(join(outputDir, 'Shared.Pkg.dll'), 'utf8')).toBe('SHARED-R2R-BINARY')
    expect(await readFile(join(outputDir, 'Varia.Ssis.Runner.exe'), 'utf8')).toBe('runner-exe')
    expect(await readFile(join(outputDir, 'Varia.Ssis.Engine.dll'), 'utf8')).toBe('engine-r2r')

    // Pairwise conflict between Varia.Ssis.ScriptLangHost and Varia.Ssis.Runner fails loudly.
    const langOnlyConflictDeps = {
      runtimeTarget: { name: '.NETCoreApp,Version=v11.0/win-x64' },
      targets: {
        '.NETCoreApp,Version=v11.0/win-x64': {
          'Varia.Ssis.Runner/1.0.0': { runtime: { 'Varia.Ssis.Runner.dll': {} } },
          'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } },
          'Secondary.Pkg/2.0.0': { runtime: { 'lib/net11.0/Secondary.Pkg.dll': { assemblyVersion: '2.0.0.0', fileVersion: '2.0.0.0' } } }
        }
      },
      libraries: {
        'Varia.Ssis.Runner/1.0.0': { type: 'project' },
        'Shared.Pkg/1.0.0': { type: 'package' },
        'Secondary.Pkg/2.0.0': { type: 'package' }
      }
    }
    const langWithSecondary = {
      runtimeTarget: { name: '.NETCoreApp,Version=v11.0/win-x64' },
      targets: {
        '.NETCoreApp,Version=v11.0/win-x64': {
          'Varia.Ssis.ScriptLangHost/1.0.0': { runtime: { 'Varia.Ssis.ScriptLangHost.dll': {} } },
          'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } },
          'Secondary.Pkg/1.0.0': { runtime: { 'lib/net11.0/Secondary.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } }
        }
      },
      libraries: {
        'Varia.Ssis.ScriptLangHost/1.0.0': { type: 'project' },
        'Shared.Pkg/1.0.0': { type: 'package' },
        'Secondary.Pkg/1.0.0': { type: 'package' }
      }
    }
    await writeFile(join(langHostDir, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify(langWithSecondary))
    await writeFile(join(runnerDir, 'Varia.Ssis.Runner.deps.json'), JSON.stringify(langOnlyConflictDeps))
    expect(() => mergeCoLocatedApphosts({ backendDir, langHostDir, runnerDir, outputDir, rid: 'win-x64' })).toThrow(/Co-located apphost \.deps\.json conflict between Varia\.Ssis\.Runner and Varia\.Ssis\.ScriptLangHost[\s\S]*Secondary\.Pkg/)
  })
  it('configures Varia.Ssis.Runner as ReadyToRun, zero-Roslyn, locked RID-guarded apphost in Varia.SqlManager.slnx', async () => {
    const project = await readFile('backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj', 'utf8')
    const mainSlnx = await readFile('Varia.SqlManager.slnx', 'utf8')
    expect(mainSlnx).toContain('backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj')
    expect(project).toContain('<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>')
    expect(project).toContain(`<PublishReadyToRun Condition="'$(RuntimeIdentifier)' != ''">true</PublishReadyToRun>`)
    expect(project).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    expect(project).toContain(`<EnableRuntimePackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableRuntimePackDownload>`)
    expect(project).toContain(`<EnableAppHostPackDownload Condition="'$(RuntimeIdentifier)' == ''">false</EnableAppHostPackDownload>`)
    const stripped = project.replace(/<!--[\s\S]*?-->/g, '')
    expect(stripped).not.toMatch(/Microsoft\.CodeAnalysis/i)
    expect(stripped).not.toContain('InternalsVisibleTo')
    const lockText = await readFile('backend/Varia.Ssis.Runner/packages.lock.json', 'utf8')
    expect(lockText).not.toMatch(/Microsoft\.CodeAnalysis/i)
    const smoke = await readFile('scripts/packaged-smoke.mjs', 'utf8')
    expect(smoke).toContain('Varia.Ssis.Runner.dll')
    const appimage = await readFile('scripts/appimage-check.mjs', 'utf8')
    expect(appimage).toContain('resources/backend/Varia.Ssis.Runner')
  })
  it('isolates Tier B Varia.Ssis.ScriptSdk (single-source modern .NET, zero NuGet deps) and Varia.Ssis.ScriptProxyShim (net472, zero SSIS refs) and wires offline resources/ssis-sdk packaging', async () => {
    const sdkCsproj = await readFile('backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj', 'utf8')
    const shimCsproj = await readFile('backend/Varia.Ssis.ScriptProxyShim/Varia.Ssis.ScriptProxyShim.csproj', 'utf8')
    const mainSlnx = await readFile('Varia.SqlManager.slnx', 'utf8')
    const hostSlnx = await readFile('Varia.SsisHost.slnx', 'utf8')

    expect(mainSlnx).toContain('backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj')
    expect(mainSlnx).toContain('backend/Varia.Ssis.ScriptProxyShim/Varia.Ssis.ScriptProxyShim.csproj')
    expect(hostSlnx).toContain('backend/Varia.Ssis.ScriptProxyShim/Varia.Ssis.ScriptProxyShim.csproj')

    const sdkStripped = sdkCsproj.replace(/<!--[\s\S]*?-->/g, '')
    expect(sdkStripped).toContain('<TargetFramework>$(VariaScriptSdkTargetFramework)</TargetFramework>')
    expect(backendTfms.scriptSdkTfm).toBe(backendTfms.netTfm)
    expect(sdkStripped).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    expect(sdkStripped).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    expect(sdkStripped).not.toContain('<PackageReference')

    const shimStripped = shimCsproj.replace(/<!--[\s\S]*?-->/g, '')
    expect(shimStripped).toContain('<TargetFramework>net472</TargetFramework>')
    expect(shimStripped).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    expect(shimStripped).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    // Pin the metapackage (not .net472 directly) so Linux/macOS locked restores match Windows without NU1004.
    expect(shimStripped).toContain('Include="Microsoft.NETFramework.ReferenceAssemblies"')
    expect(shimStripped).not.toMatch(/Microsoft\.SqlServer/i)

    const builder = await readFile('electron-builder.yml', 'utf8')
    expect(builder).toContain('from: artifacts/ssis-sdk')
    expect(builder).toContain('to: ssis-sdk')
    expect(builder).toContain('Varia.Ssis.ScriptSdk.nupkg')
    expect(builder).toContain('Varia.Ssis.ScriptProxyShim.dll')

    const smoke = await readFile('scripts/packaged-smoke.mjs', 'utf8')
    expect(smoke).toContain("resolve(resources, 'ssis-sdk', 'Varia.Ssis.ScriptSdk.nupkg')")
    expect(smoke).toContain("resolve(resources, 'ssis-sdk', 'Varia.Ssis.ScriptProxyShim.dll')")

    const appimage = await readFile('scripts/appimage-check.mjs', 'utf8')
    expect(appimage).toContain('resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg')
    expect(appimage).toContain('resources/ssis-sdk/Varia.Ssis.ScriptProxyShim.dll')
  })
})
