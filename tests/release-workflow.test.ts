import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { backendSpawnSpec } from '../src/main/backend/spawn-spec'
import { scriptLangSpawnSpec } from '../src/main/ssis-lang-host/spawn-spec'
import { ssisRunnerSpawnSpec } from '../src/main/ssis-runner/spawn-spec'
import { ssisHostSpawnSpec } from '../src/main/ssis-host/spawn-spec'
import { windowIconPath } from '../src/main/window-icon'
import { productAppId } from '../src/shared/product'
import { appIconProblems, packagedIconProblems } from '../scripts/packaged-contents.mjs'
import { debDesktopProblems, debListingProblems, debMaintainerScriptProblems, debMimeProblems } from '../scripts/deb-check.mjs'
import { hasPassingCiResult, isAncestorCompareStatus, isPrerelease, parseCheckRuns, parseCompareStatus, verifyReleaseGate } from '../scripts/release-gate.mjs'

// Pull request runs compete for GitHub's 20 concurrent jobs (5 macOS) across every open pull request, so the queue, not the
// jobs, set most of a run's wall time (docs/ci.md). These checks keep the cost a pull request push adds outside ci.yml small:
// packaging only when a pull request changes what packaging reads, every superseded run cancelled, and no unused uploads
// before a tag.

const dir = '.github/workflows'
const text = (name: string) => readFileSync(`${dir}/${name}`, 'utf8')
const triggers = (yaml: string) => yaml.slice(yaml.indexOf('\non:'), yaml.search(/\n(concurrency|permissions|env|jobs):/))
const release = text('release.yml'), pack = text('package.yml')
const releasePaths = [...triggers(release).matchAll(/^ {6}- (\S+)$/gm)].map(match => match[1])

describe('Release builds', () => {
  it('publishes the same curated record as the app and refuses missing or mismatched tag notes', () => {
    expect(release).toContain('node scripts/release-notes.mjs "$RELEASE_TAG" release-notes.md')
    expect(release).toContain('args=(--verify-tag --notes-file release-notes.md)')
    expect(release).not.toContain('--generate-notes')
    expect(release.indexOf('- name: Prepare curated release notes')).toBeLessThan(release.indexOf('- name: Create release with curated notes'))
  })
  it('cancels the superseded run of every workflow a pull request triggers, but never a tag or a manual run', () => {
    for (const name of readdirSync(dir).filter(file => file.endsWith('.yml'))) {
      const yaml = text(name)
      if (!/^ {2}pull_request:/m.test(triggers(yaml))) continue
      expect(yaml, name).toMatch(/\nconcurrency:\n(?: {2}#.*\n)* {2}group: .*github\.event_name == 'pull_request'.*github\.ref.*github\.run_id/)
      expect(yaml, name).toMatch(/\n {2}cancel-in-progress: true\n/)
    }
  })
  it('packages every main push, tag and manual run, and a pull request only when it changes what packaging reads', () => {
    expect(triggers(release)).toMatch(/\n {2}push:\n {4}branches: \[main\]\n {4}tags: \['v\*'\]\n {2}workflow_dispatch:/)
    // Everything electron-builder, the fuses and the packaged smoke tests read, and nothing every pull request touches:
    // the smoke selectors (scripts/fixtures/ui.mjs) and main's index changed in a third of recent pull requests.
    for (const path of ['.github/workflows/release.yml', '.github/workflows/package.yml', 'electron-builder.yml', 'build/**', 'package-lock.json', 'backend/Directory.Build.props', 'backend/Directory.Packages.props', 'backend/Varia.Ssis.Core/Varia.Ssis.Core.csproj', 'backend/Varia.Ssis.Engine/Varia.Ssis.Engine.csproj', 'backend/Varia.Ssis.Engine.DtsFacade/**', 'backend/Varia.Ssis.Runner/**', 'backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj', 'backend/Varia.Ssis.ScriptSdk/**', 'backend/Varia.Ssis.ScriptProxyShim/**', 'scripts/packaged-smoke.mjs', 'scripts/packaged-contents.mjs', 'scripts/package-prepare.mjs', 'scripts/build-ssis-sdk.mjs', 'scripts/build-ssis-host.mjs', 'scripts/build-ssis-remote-host.mjs', 'scripts/portable-smoke.mjs', 'scripts/windows-installer-smoke.ps1', 'scripts/update-manifest.mjs', 'scripts/release-gate.mjs', 'src/shared/backend-tfm.ts', 'src/main/app-protocol.ts', 'src/main/backend/spawn-spec.ts', 'src/main/ssis-lang-host/spawn-spec.ts', 'src/main/ssis-runner/spawn-spec.ts', 'src/main/ssis-host/spawn-spec.ts', 'src/main/update-install.ts', 'src/main/update-staging.ts', 'backend/Varia.Updater/**', 'backend/Varia.SsisHost/**', 'backend/Varia.SsisRemoteHost/**', 'scripts/appimage-check.mjs', 'scripts/deb-check.mjs', 'scripts/macos-ui-smoke.mjs']) expect(releasePaths).toContain(path)
    expect(releasePaths).toContain('scripts/prepare-electron.mjs')
    expect(releasePaths).not.toContain('src/main/backend/sqltools-runtime.ts')
    expect(releasePaths).not.toContain('scripts/prepare-sqltools-service.mjs')
    for (const path of releasePaths) expect(path, path).not.toMatch(/^(src\/\*\*|src\/main\/index\.ts|scripts\/fixtures|package\.json|tests\/)/)
  })
  it('keeps complete packaging on every main push so cancellation cannot discard unfinished code validation', () => {
    expect(triggers(release)).not.toContain('paths-ignore:')
    expect(release).not.toContain('  scope:')
    expect(release).not.toContain('needs.scope')
    expect(release).toContain("group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main')) && github.ref || github.run_id }}")
  })
  it('publishes tags only when every packaging job succeeded and the tagged commit passed CI', () => {
    const publish = release.slice(release.indexOf('  release:\n'))
    expect(publish).toContain("if: ${{ !cancelled() && github.event_name == 'push' && startsWith(github.ref, 'refs/tags/') && needs.build.result == 'success' }}")
    expect(publish).toContain('needs: [build]')
    expect(publish).toMatch(/permissions:\n {6}contents: write\n {6}checks: read\n/)
    expect(publish).toContain('persist-credentials: false')
    expect(publish).not.toContain('fetch-depth: 0')
    expect(publish).toContain('run: node scripts/release-gate.mjs')
    expect(publish.indexOf('- name: Verify tagged commit passed CI')).toBeGreaterThan(-1)
    expect(publish.indexOf('- name: Verify tagged commit passed CI')).toBeLessThan(publish.indexOf('- name: Create release with curated notes'))

    const sha = 'a'.repeat(40), repo = 'owner/repo'
    const ciRun = (overrides: Record<string, unknown> = {}) => ({ name: 'CI result', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, ...overrides })
    expect(isPrerelease('v0.10.0')).toBe(false)
    expect(isPrerelease('v0.10.0-beta.1')).toBe(true)
    expect(isAncestorCompareStatus('ahead')).toBe(true)
    expect(isAncestorCompareStatus('identical')).toBe(true)
    expect(isAncestorCompareStatus('behind')).toBe(false)
    expect(isAncestorCompareStatus('diverged')).toBe(false)
    expect(parseCompareStatus(JSON.stringify({ status: 'ahead' }))).toBe('ahead')
    expect(() => parseCompareStatus('')).toThrow(/invalid JSON/)
    expect(() => parseCompareStatus(JSON.stringify({ message: 'Not Found' }))).toThrow(/Not Found/)
    expect(parseCheckRuns(JSON.stringify([{ check_runs: [ciRun()] }, { check_runs: [ciRun({ name: 'Other' })] }]))).toHaveLength(2)
    expect(() => parseCheckRuns('')).toThrow(/invalid JSON/)
    expect(() => parseCheckRuns('[]')).toThrow(/empty response/)
    expect(() => parseCheckRuns(JSON.stringify([{ message: 'Not Found' }]))).toThrow(/Not Found/)
    expect(hasPassingCiResult([ciRun()])).toBe(true)
    expect(hasPassingCiResult([ciRun({ name: 'Manual CI result' })])).toBe(false)
    expect(hasPassingCiResult([ciRun({ status: 'in_progress', conclusion: null })])).toBe(false)
    expect(hasPassingCiResult([ciRun({ conclusion: 'failure' })])).toBe(false)
    expect(hasPassingCiResult([ciRun({ conclusion: 'cancelled' })])).toBe(false)
    expect(hasPassingCiResult([ciRun({ app: { slug: 'third-party' } })])).toBe(false)

    // Stable tags verify main ancestry via GitHub's Compare API ('ahead' and 'identical') and then check CI result.
    for (const status of ['ahead', 'identical'] as const) {
      const ghCalls: string[][] = []
      verifyReleaseGate({
        tag: 'v0.10.1', sha, repo,
        execGh: (args: string[]) => {
          ghCalls.push(args)
          if (args[1].includes('/compare/')) return JSON.stringify({ status })
          return JSON.stringify([{ check_runs: [ciRun({ name: 'Manual CI result' })] }, { check_runs: [ciRun()] }])
        }
      })
      expect(ghCalls).toEqual([
        ['api', `repos/${repo}/compare/${sha}...main`],
        ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--slurp']
      ])
    }

    // Stable tags fail closed on 'behind', 'diverged', malformed compare payloads, or compare API errors.
    for (const status of ['behind', 'diverged'] as const) {
      expect(() => verifyReleaseGate({
        tag: 'v0.10.1', sha, repo,
        execGh: (args: string[]) => {
          if (args[1].includes('/compare/')) return JSON.stringify({ status })
          throw new Error('should not query check runs after ancestry failure')
        }
      })).toThrow(new RegExp(`not an ancestor of main \\(compare status: ${status}\\)`))
    }
    expect(() => verifyReleaseGate({
      tag: 'v0.10.1', sha, repo,
      execGh: () => { throw new Error('HTTP 500') }
    })).toThrow(/Could not compare/)

    // Prerelease tags skip main ancestry, but still require a completed successful CI result.
    const preGh: string[][] = []
    verifyReleaseGate({
      tag: 'v0.10.1-rc.1', sha, repo,
      execGh: (args: string[]) => { preGh.push(args); return JSON.stringify([{ check_runs: [ciRun()] }]) }
    })
    expect(preGh).toEqual([['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--slurp']])
    expect(() => verifyReleaseGate({
      tag: 'v0.10.1-rc.1', sha, repo,
      execGh: () => JSON.stringify([{ check_runs: [ciRun({ name: 'Manual CI result' })] }])
    })).toThrow(/only Manual CI result/)
    expect(() => verifyReleaseGate({
      tag: 'v0.10.1-rc.1', sha, repo,
      execGh: () => JSON.stringify([{ check_runs: [ciRun({ conclusion: 'failure' })] }])
    })).toThrow(/completed\/failure/)
    expect(() => verifyReleaseGate({
      tag: 'v0.10.1-rc.1', sha, repo,
      execGh: () => { throw new Error('HTTP 403') }
    })).toThrow(/Could not query GitHub check runs/)
  })
  it('adds at most three jobs and one macOS job to a pull request push, and packages no Intel macOS', () => {
    const matrix = release.slice(release.indexOf('  build:\n'), release.indexOf('  release:\n'))
    const runners = [...matrix.matchAll(/- runner: (\S+)/g)].map(match => match[1])
    expect(runners.length).toBeLessThanOrEqual(3)
    expect(runners.filter(runner => runner.startsWith('macos')).length).toBeLessThanOrEqual(1)
    expect(runners).not.toContain('macos-15-intel')
    // Intel Macs are not supported: no osx-x64 package, no Rosetta, and no weekly run that only it needed.
    for (const [name, workflow] of [['release.yml', release], ['package.yml', pack]]) expect(workflow, name).not.toMatch(/osx-x64|--mac[^\n]*--x64|rosetta|schedule/i)
  })
  it('keeps the packaged checks, caches NuGet, and skips only unused non-tag archive compression and macOS DMG/ZIP', () => {
    // Each packaged check runs on every packaging run: a condition on the ref or the event would quietly drop it before tags.
    const steps = pack.slice(pack.indexOf('\n    steps:\n')).split(/\n {6}- /).slice(1)
    for (const marker of ['scripts/packaged-smoke.mjs', 'scripts/portable-smoke.mjs', 'scripts/deb-check.mjs', 'scripts/macos-ui-smoke.mjs', 'windows-installer-smoke.ps1', 'Check release assets', 'Package application', 'scripts/package-prepare.mjs']) {
      const step = steps.find(candidate => candidate.includes(marker))
      expect(step, marker).toBeDefined()
      expect(/\n {8}if: (.*)/.exec(step!)?.[1] ?? '', marker).not.toMatch(/github\.ref|github\.event_name/)
    }
    expect(pack).toContain('cache: true\n          cache-dependency-path: backend/**/packages.lock.json')
    for (const name of ['ci.yml', 'bench-desktop.yml', 'ci-regressions.yml', 'sql-matrix.yml', 'agent-service.yml', 'package.yml']) {
      const yaml = text(name)
      expect(yaml, name).toContain('cache-dependency-path: backend/**/packages.lock.json')
      expect(yaml, name).not.toContain('cache-dependency-path: backend/Varia.Backend/packages.lock.json')
    }
    expect(pack).not.toContain('VARIA_PACKAGED_RID')
    expect(pack).toContain('--config.compression=store')
    expect(pack).toContain('--mac dir --arm64')
    expect(pack).toMatch(/- name: Type check\n {8}if: startsWith\(github\.ref, 'refs\/tags\/'\)\n/)
    expect(pack).toMatch(/- name: Upload release assets\n {8}if: startsWith\(github\.ref, 'refs\/tags\/'\) \|\| github\.event_name == 'workflow_dispatch'\n/)
  })
  // The installed Windows build updates by unpacking the release's archive with the helper in its resources: a release
  // without either, or a helper built after packaging, would leave every copy on the installer.
  it('publishes the update helper before packaging, and releases the Windows archive with the installers', () => {
    const prepareScript = readFileSync('scripts/package-prepare.mjs', 'utf8')
    expect(pack.indexOf('scripts/package-prepare.mjs')).toBeGreaterThan(-1)
    expect(pack.indexOf('scripts/package-prepare.mjs')).toBeLessThan(pack.indexOf('- name: Package application'))
    expect(pack).toContain("node scripts/package-prepare.mjs --rid ${{ inputs.rid }} ${{ runner.os == 'Windows' && '--updater --ssis-host --remote-host' || '' }}")
    expect(prepareScript).toContain('dotnet publish backend/Varia.Backend/Varia.Backend.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingBackendDir}')
    expect(prepareScript).toContain('dotnet publish backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingLangHostDir}')
    expect(prepareScript).toContain('dotnet publish backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingRunnerDir}')
    expect(prepareScript).toContain('dotnet publish backend/Varia.Updater/Varia.Updater.csproj -c Release -r ${rid} -o artifacts/updater')
    expect(prepareScript).toContain('node scripts/build-ssis-sdk.mjs --configuration Release --locked-mode --output artifacts/ssis-sdk')
    expect(prepareScript).toContain('node scripts/build-ssis-host.mjs --configuration Release --locked-mode --output artifacts/ssis-host')
    expect(prepareScript).toContain('node scripts/build-ssis-remote-host.mjs --configuration Release --rid ${values.rid} --locked-mode --output ${remoteHostDir}')
    expect(prepareScript).not.toContain('sqltools')
    expect(readFileSync('electron-builder.yml', 'utf8')).not.toContain('sqltools')
    expect(readFileSync('electron-builder.yml', 'utf8')).not.toContain('remote-host')
    expect(pack.indexOf('- name: Package application')).toBeLessThan(pack.indexOf('- name: Archive standalone Windows SSIS remote host'))
    expect(pack.indexOf('- name: Archive standalone Windows SSIS remote host')).toBeLessThan(pack.indexOf('- name: Check release assets'))
    expect(pack).toContain('"dist/Varia-SQL-Manager-$version-win-x64.zip", "dist/varia-remote-host-$version-win-x64.zip", "dist/win-unpacked/resources/backend/Varia.Ssis.ScriptLangHost.exe", "dist/win-unpacked/resources/backend/Varia.Ssis.Runner.exe", "dist/win-unpacked/resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg", "dist/win-unpacked/resources/ssis-sdk/Varia.Ssis.ScriptProxyShim.dll", "dist/win-unpacked/resources/updater/Varia.Updater.exe", "dist/win-unpacked/resources/ssis-host/Varia.SsisHost.exe"')
    const windows = release.slice(release.indexOf('rid: win-x64'), release.indexOf('- runner: ubuntu'))
    expect(windows).toMatch(/target: --win nsis portable zip --x64\n/)
    expect(windows).toMatch(/asset: \|\n {14}dist\/\*\.exe\n {14}dist\/\*\.zip\n/)
    // The installer smoke stages and swaps the archive, compares the result with the packaged files, then recovers.
    // It also has the helper refuse a folder that is not the installation's staging folder, and answer what main asks.
    expect(readFileSync('scripts/windows-installer-smoke.ps1', 'utf8')).toMatch(/\$code -ne 2 -or \(Test-Path -LiteralPath \$elsewhere\)[\s\S]*'check', '--sha512'[\s\S]*\$code -ne 3[\s\S]*'stage', '--archive'[\s\S]*AreAccessRulesProtected[\s\S]*'swap', '--pid'[\s\S]*Assert-Application 'swapped'[\s\S]*-ArgumentList 'recover'[\s\S]*Assert-Application 'recovered'/)
    // Uninstalling takes the staging folder with it: the uninstaller asks the helper, before the application's files go,
    // and the installer smoke uninstalls a copy with a release staged.
    expect(readFileSync('build/installer.nsh', 'utf8')).toMatch(/!macro customUnInstall\n {2}IfFileExists "\$INSTDIR\\resources\\updater\\Varia\.Updater\.exe" 0 varia_staging_done\n {4}ExecWait '"\$INSTDIR\\resources\\updater\\Varia\.Updater\.exe" uninstall --install "\$INSTDIR"'\n/)
    expect(readFileSync('scripts/windows-installer-smoke.ps1', 'utf8')).toMatch(/'\/S', '\/currentuser', "_\?=\$installDir"[\s\S]*Test-Path -LiteralPath \$exe[\s\S]*Test-Path -LiteralPath \$root\) \{ throw/)
    // electron-builder only warns about a missing extraResources folder: packaging refuses instead.
    const { updaterProblem } = createRequire(import.meta.url)('../build/updater-check.cjs')
    expect(readFileSync('build/before-pack.cjs', 'utf8')).toMatch(/updaterProblem\(context\.electronPlatformName, context\.packager\.projectDir\)\n {2}if \(problem\) throw new Error\(problem\)/)
    expect(updaterProblem('win32', join('artifacts', 'no-such-project'))).toMatch(/dotnet publish backend\/Varia\.Updater/)
    expect(updaterProblem('linux', join('artifacts', 'no-such-project'))).toBeNull()
    expect(updaterProblem('darwin', join('artifacts', 'no-such-project'))).toBeNull()
    const { ssisHostProblem } = createRequire(import.meta.url)('../build/ssis-host-check.cjs')
    expect(readFileSync('build/before-pack.cjs', 'utf8')).toMatch(/const ssisHost = ssisHostProblem\(context\.electronPlatformName, context\.packager\.projectDir\)\n {2}if \(ssisHost\) throw new Error\(ssisHost\)/)
    expect(ssisHostProblem('win32', join('artifacts', 'no-such-project'))).toMatch(/build-ssis-host\.mjs/)
    expect(ssisHostProblem('linux', join('artifacts', 'no-such-project'))).toBeNull()
    expect(ssisHostProblem('darwin', join('artifacts', 'no-such-project'))).toBeNull()
    const ssisProject = mkdtempSync(join(tmpdir(), 'varia-ssis-host-check-'))
    try {
      mkdirSync(join(ssisProject, 'artifacts', 'ssis-host'), { recursive: true })
      writeFileSync(join(ssisProject, 'artifacts', 'ssis-host', 'Varia.SsisHost.exe'), 'MZ')
      expect(ssisHostProblem('win32', ssisProject)).toMatch(/Varia\.SsisHost\.exe\.config/)
      writeFileSync(join(ssisProject, 'artifacts', 'ssis-host', 'Varia.SsisHost.exe.config'), '<configuration/>')
      expect(ssisHostProblem('win32', ssisProject)).toBeNull()
    } finally { rmSync(ssisProject, { recursive: true, force: true }) }
    const { remoteHostProblem } = createRequire(import.meta.url)('../build/remote-host-check.cjs')
    expect(remoteHostProblem('win32', join('artifacts', 'no-such-project'))).toMatch(/build-ssis-remote-host\.mjs/)
    expect(remoteHostProblem('linux', join('artifacts', 'no-such-project'))).toBeNull()
    expect(remoteHostProblem('darwin', join('artifacts', 'no-such-project'))).toBeNull()
    const remoteProject = mkdtempSync(join(tmpdir(), 'varia-remote-host-check-'))
    try {
      mkdirSync(join(remoteProject, 'artifacts', 'remote-host', 'ssis-host'), { recursive: true })
      writeFileSync(join(remoteProject, 'artifacts', 'remote-host', 'Varia.SsisRemoteHost.exe'), 'MZ')
      expect(remoteHostProblem('win32', remoteProject)).toMatch(/ssis-host\/Varia\.SsisHost\.exe/)
      writeFileSync(join(remoteProject, 'artifacts', 'remote-host', 'ssis-host', 'Varia.SsisHost.exe'), 'MZ')
      expect(remoteHostProblem('win32', remoteProject)).toMatch(/ssis-host\/Varia\.SsisHost\.exe\.config/)
      writeFileSync(join(remoteProject, 'artifacts', 'remote-host', 'ssis-host', 'Varia.SsisHost.exe.config'), '<configuration/>')
      expect(remoteHostProblem('win32', remoteProject)).toBeNull()
    } finally { rmSync(remoteProject, { recursive: true, force: true }) }
    const { ssisSdkProblem } = createRequire(import.meta.url)('../build/ssis-sdk-check.cjs')
    const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs')
    const { scriptSdkLibEntry } = parseDirectoryBuildProps('.')
    expect(readFileSync('build/before-pack.cjs', 'utf8')).toMatch(/const ssisSdk = ssisSdkProblem\(context\.packager\.projectDir\)\n {2}if \(ssisSdk\) throw new Error\(ssisSdk\)/)
    expect(ssisSdkProblem(join('artifacts', 'no-such-project'))).toMatch(/build-ssis-sdk\.mjs/)
    const sdkProject = mkdtempSync(join(tmpdir(), 'varia-ssis-sdk-check-'))
    try {
      mkdirSync(join(sdkProject, 'artifacts', 'ssis-sdk'), { recursive: true })
      writeFileSync(join(sdkProject, 'artifacts', 'ssis-sdk', 'Varia.Ssis.ScriptSdk.nupkg'), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(scriptSdkLibEntry + '0'.repeat(64))]))
      writeFileSync(join(sdkProject, 'artifacts', 'ssis-sdk', 'Varia.Ssis.ScriptProxyShim.dll'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128)]))
      expect(ssisSdkProblem(sdkProject)).toBeNull()
      writeFileSync(join(sdkProject, 'artifacts', 'ssis-sdk', 'Varia.Ssis.ScriptSdk.nupkg'), Buffer.alloc(128))
      expect(ssisSdkProblem(sdkProject)).toMatch(/not a valid \.nupkg/)
    } finally { rmSync(sdkProject, { recursive: true, force: true }) }
    // The same for the backend: without its self-contained publish for the target, the app fails at launch (spawn ENOENT).
    const { backendFramework, backendProblem, dtsFacadeShims, sqliteNative, sniNative, machOSigned, glibcNeeded, glibcFloor } = createRequire(import.meta.url)('../build/backend-check.cjs')
    expect(backendFramework('.')).toBe(JSON.parse(readFileSync('global.json', 'utf8')).sdk.version.split('.').slice(0, 2).join('.'))
    expect(readFileSync('build/before-pack.cjs', 'utf8')).toMatch(/const backend = backendProblem\(rid, context\.packager\.projectDir\)\n {2}if \(backend\) throw new Error\(backend\)/)
    const project = mkdtempSync(join(tmpdir(), 'varia-backend-check-')), published = join(project, 'artifacts', 'release-backend')
    mkdirSync(join(project, 'backend', 'Varia.Backend'), { recursive: true })
    writeFileSync(join(project, 'backend', 'Varia.Backend', 'Varia.Backend.csproj'), '<TargetFramework>net11.0</TargetFramework>')
    // A thin 64-bit Mach-O with one load command: LC_CODE_SIGNATURE (0x1d) when signed, LC_SEGMENT_64 (0x19) otherwise.
    const machO = (signed: boolean) => {
      const bytes = Buffer.alloc(48)
      bytes.writeUInt32LE(0xfeedfacf, 0)
      bytes.writeUInt32LE(1, 16)
      bytes.writeUInt32LE(signed ? 0x1d : 0x19, 32)
      bytes.writeUInt32LE(16, 36)
      return bytes
    }
    const publish = (rid: string, selfContained: boolean, version = '11.0', native: 'signed' | 'unsigned' | 'none' = 'signed', options: boolean | { include?: boolean; includeRunner?: boolean; includeFacadeShims?: boolean; signed?: boolean; runnerSigned?: boolean; backendSigned?: boolean; pkgVersion?: string; runnerPkgVersion?: string; sni?: boolean } = {}) => {
      const opts = typeof options === 'boolean' ? {} : options
      const sni = typeof options === 'boolean' ? options : (opts.sni ?? true)
      const includeLangHost = opts.include ?? true
      const includeRunner = opts.includeRunner ?? true
      const includeFacadeShims = opts.includeFacadeShims ?? true
      const langHostSigned = opts.signed ?? true
      const runnerSigned = opts.runnerSigned ?? true
      const backendSigned = opts.backendSigned ?? true
      const langPkgVersion = opts.pkgVersion ?? '1.0.0'
      const runnerPkgVersion = opts.runnerPkgVersion ?? '1.0.0'
      const targetKey = `.NETCoreApp,Version=v${version}/${rid}`
      rmSync(published, { recursive: true, force: true })
      mkdirSync(published, { recursive: true })
      if (includeFacadeShims) {
        mkdirSync(join(published, 'dts-facade'), { recursive: true })
        for (const shim of dtsFacadeShims as string[]) writeFileSync(join(published, 'dts-facade', shim), 'MZ')
      }
      writeFileSync(join(published, rid.startsWith('win-') ? 'Varia.Backend.exe' : 'Varia.Backend'), machO(backendSigned))
      if (native !== 'none') writeFileSync(join(published, sqliteNative(rid)), machO(native === 'signed'))
      const sniFile = sniNative(rid)
      if (sni && sniFile) writeFileSync(join(published, sniFile), '')
      writeFileSync(join(published, 'Varia.Backend.deps.json'), JSON.stringify({
        runtimeTarget: { name: targetKey },
        targets: { [targetKey]: { 'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } } } },
        libraries: { 'Shared.Pkg/1.0.0': { type: 'package' } }
      }))
      writeFileSync(join(published, 'Varia.Backend.runtimeconfig.json'), JSON.stringify({ runtimeOptions: selfContained ? { includedFrameworks: [{ name: 'Microsoft.NETCore.App' }] } : { framework: { name: 'Microsoft.NETCore.App' } } }))
      if (includeLangHost) {
        writeFileSync(join(published, rid.startsWith('win-') ? 'Varia.Ssis.ScriptLangHost.exe' : 'Varia.Ssis.ScriptLangHost'), machO(langHostSigned))
        writeFileSync(join(published, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify({
          runtimeTarget: { name: targetKey },
          targets: { [targetKey]: { [`Shared.Pkg/${langPkgVersion}`]: { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: `${langPkgVersion}.0`, fileVersion: `${langPkgVersion}.0` } } } } },
          libraries: { [`Shared.Pkg/${langPkgVersion}`]: { type: 'package' } }
        }))
        writeFileSync(join(published, 'Varia.Ssis.ScriptLangHost.runtimeconfig.json'), JSON.stringify({ runtimeOptions: selfContained ? { includedFrameworks: [{ name: 'Microsoft.NETCore.App' }] } : { framework: { name: 'Microsoft.NETCore.App' } } }))
      }
      if (includeRunner) {
        writeFileSync(join(published, rid.startsWith('win-') ? 'Varia.Ssis.Runner.exe' : 'Varia.Ssis.Runner'), machO(runnerSigned))
        writeFileSync(join(published, 'Varia.Ssis.Runner.deps.json'), JSON.stringify({
          runtimeTarget: { name: targetKey },
          targets: { [targetKey]: { [`Shared.Pkg/${runnerPkgVersion}`]: { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: `${runnerPkgVersion}.0`, fileVersion: `${runnerPkgVersion}.0` } } } } },
          libraries: { [`Shared.Pkg/${runnerPkgVersion}`]: { type: 'package' } }
        }))
        writeFileSync(join(published, 'Varia.Ssis.Runner.runtimeconfig.json'), JSON.stringify({ runtimeOptions: selfContained ? { includedFrameworks: [{ name: 'Microsoft.NETCore.App' }] } : { framework: { name: 'Microsoft.NETCore.App' } } }))
      }
    }
    try {
      expect(backendProblem('osx-arm64', project)).toMatch(/not published \(artifacts\/release-backend\/Varia\.Backend\)\. Publish it for osx-arm64 first .*: node scripts\/package-prepare\.mjs --rid osx-arm64$/)
      publish('linux-x64', true)
      expect(backendProblem('osx-arm64', project)).toMatch(/is for linux-x64, not osx-arm64/)
      publish('osx-arm64', true, '10.0')
      expect(backendProblem('osx-arm64', project)).toMatch(/different build \(\.NETCoreApp,Version=v10\.0, not \.NET 11\.0\)/)
      publish('osx-arm64', false)
      expect(backendProblem('osx-arm64', project)).toMatch(/not self-contained/)
      publish('osx-arm64', true)
      expect(backendProblem('osx-arm64', project)).toBeNull()
      expect(backendProblem('win-x64', project)).toMatch(/Varia\.Backend\.exe/)
      writeFileSync(join(published, 'Varia.Backend.deps.json'), '{')
      expect(backendProblem('osx-arm64', project)).toMatch(/no readable Varia\.Backend\.deps\.json/)
      publish('osx-arm64', true)
      writeFileSync(join(project, 'backend', 'Varia.Backend', 'Varia.Backend.csproj'), '<TargetFrameworks>net11.0</TargetFrameworks>')
      expect(backendProblem('osx-arm64', project)).toMatch(/Could not read the \.NET version/)
      writeFileSync(join(project, 'backend', 'Varia.Backend', 'Varia.Backend.csproj'), '<TargetFramework>net11.0</TargetFramework>')
      // SQLite's native library sits at the RID publish's root, by the RID's own name; on Apple silicon it must be signed.
      expect(['win-x64', 'linux-x64', 'osx-arm64'].map(rid => sqliteNative(rid))).toEqual(['e_sqlite3.dll', 'libe_sqlite3.so', 'libe_sqlite3.dylib'])
      // SqlClient's native SNI library is required for Windows RIDs only; Linux and macOS use managed SNI.
      expect(['win-x64', 'linux-x64', 'osx-arm64'].map(rid => sniNative(rid))).toEqual(['Microsoft.Data.SqlClient.SNI.dll', undefined, undefined])
      for (const rid of ['win-x64', 'linux-x64', 'osx-arm64']) {
        publish(rid, true, '11.0', 'none')
        expect(backendProblem(rid, project), rid).toContain(`has no ${sqliteNative(rid)} (SQLite's native library for ${rid})`)
        publish(rid, true)
        expect(backendProblem(rid, project), rid).toBeNull()
      }
      publish('win-x64', true, '11.0', 'signed', false)
      expect(backendProblem('win-x64', project)).toContain("has no Microsoft.Data.SqlClient.SNI.dll (SqlClient's native SNI library for win-x64)")
      publish('win-x64', true, '11.0', 'signed', true)
      expect(backendProblem('win-x64', project)).toBeNull()
      publish('osx-arm64', true, '11.0', 'unsigned')
      expect(backendProblem('osx-arm64', project)).toMatch(/carries no code signature, which Apple silicon refuses to load/)
      publish('osx-arm64', true, '11.0', 'signed', { include: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/C# script language host is not published/)
      publish('osx-arm64', true, '11.0', 'signed', { includeRunner: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/cross-platform SSIS runner is not published/)
      publish('osx-arm64', true, '11.0', 'signed', { backendSigned: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/Varia\.Backend.*carries no code signature/)
      publish('osx-arm64', true, '11.0', 'signed', { signed: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/Varia\.Ssis\.ScriptLangHost.*carries no code signature/)
      publish('osx-arm64', true, '11.0', 'signed', { runnerSigned: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/Varia\.Ssis\.Runner.*carries no code signature/)
      publish('osx-arm64', true, '11.0', 'signed', { pkgVersion: '2.0.0' })
      expect(backendProblem('osx-arm64', project)).toMatch(/incompatible dependency versions.*Shared\.Pkg/)
      publish('osx-arm64', true, '11.0', 'signed', { runnerPkgVersion: '2.0.0' })
      expect(backendProblem('osx-arm64', project)).toMatch(/Varia\.Backend vs Varia\.Ssis\.Runner.*incompatible dependency versions.*Shared\.Pkg/)
      // Pair 3 (Varia.Ssis.ScriptLangHost vs Varia.Ssis.Runner): conflict on a package absent from Varia.Backend.
      publish('osx-arm64', true, '11.0', 'signed')
      const pair3Target = '.NETCoreApp,Version=v11.0/osx-arm64'
      writeFileSync(join(published, 'Varia.Ssis.ScriptLangHost.deps.json'), JSON.stringify({
        runtimeTarget: { name: pair3Target },
        targets: {
          [pair3Target]: {
            'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } },
            'LangRunnerOnly.Pkg/1.0.0': { runtime: { 'lib/net11.0/LangRunnerOnly.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } }
          }
        },
        libraries: { 'Shared.Pkg/1.0.0': { type: 'package' }, 'LangRunnerOnly.Pkg/1.0.0': { type: 'package' } }
      }))
      writeFileSync(join(published, 'Varia.Ssis.Runner.deps.json'), JSON.stringify({
        runtimeTarget: { name: pair3Target },
        targets: {
          [pair3Target]: {
            'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } },
            'LangRunnerOnly.Pkg/2.0.0': { runtime: { 'lib/net11.0/LangRunnerOnly.Pkg.dll': { assemblyVersion: '2.0.0.0', fileVersion: '2.0.0.0' } } }
          }
        },
        libraries: { 'Shared.Pkg/1.0.0': { type: 'package' }, 'LangRunnerOnly.Pkg/2.0.0': { type: 'package' } }
      }))
      expect(backendProblem('osx-arm64', project)).toMatch(/Varia\.Ssis\.ScriptLangHost vs Varia\.Ssis\.Runner.*incompatible dependency versions.*LangRunnerOnly\.Pkg/)
      // Clean-room DtsFacade shim isolation: all 6 shims must live in dts-facade/, NEVER in root or .deps.json.
      publish('osx-arm64', true, '11.0', 'signed', { includeFacadeShims: false })
      expect(backendProblem('osx-arm64', project)).toMatch(/Missing required DtsFacade TypeForwardedTo shim .*dts-facade\/Microsoft\.SqlServer\.ManagedDTS\.dll/)
      publish('osx-arm64', true, '11.0', 'signed')
      writeFileSync(join(published, 'Microsoft.SqlServer.ManagedDTS.dll'), 'MZ')
      expect(backendProblem('osx-arm64', project)).toMatch(/must not appear in artifacts\/release-backend\/ root/)
      publish('osx-arm64', true, '11.0', 'signed')
      writeFileSync(join(published, 'Varia.Ssis.Runner.deps.json'), JSON.stringify({
        runtimeTarget: { name: pair3Target },
        targets: {
          [pair3Target]: {
            'Shared.Pkg/1.0.0': { runtime: { 'lib/net11.0/Shared.Pkg.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } },
            'Microsoft.SqlServer.ScriptTask/1.0.0': { runtime: { 'Microsoft.SqlServer.ScriptTask.dll': { assemblyVersion: '1.0.0.0', fileVersion: '1.0.0.0' } } }
          }
        },
        libraries: { 'Shared.Pkg/1.0.0': { type: 'package' }, 'Microsoft.SqlServer.ScriptTask/1.0.0': { type: 'project' } }
      }))
      expect(backendProblem('osx-arm64', project)).toMatch(/must not appear in Varia\.Ssis\.Runner\.deps\.json/)
      expect(machOSigned(join(project, 'no-such-file'))).toBe(false)
      // The Linux native may need glibc up to the documented floor, never past it.
      expect(glibcFloor).toBe('2.34')
      writeFileSync(join(published, 'libe_sqlite3.so'), 'GLIBC_2.2.5\0GLIBC_2.34\0GLIBC_2.17\0')
      publish('linux-x64', true, '11.0', 'none')
      writeFileSync(join(published, 'libe_sqlite3.so'), 'GLIBC_2.2.5\0GLIBC_2.34\0GLIBC_2.17\0')
      expect(glibcNeeded(join(published, 'libe_sqlite3.so'))).toBe('2.34')
      expect(backendProblem('linux-x64', project)).toBeNull()
      writeFileSync(join(published, 'libe_sqlite3.so'), 'GLIBC_2.34\0GLIBC_2.35\0')
      expect(backendProblem('linux-x64', project)).toMatch(/needs glibc 2\.35, above the documented floor of 2\.34/)
    } finally { rmSync(project, { recursive: true, force: true }) }
    const updaterProject = readFileSync('backend/Varia.Updater/Varia.Updater.csproj', 'utf8')
    expect(updaterProject).toContain('<PublishAot Condition="\'$(RuntimeIdentifier)\' != \'\'">true</PublishAot>')
    expect(updaterProject).toContain('<TreatWarningsAsErrors>true</TreatWarningsAsErrors>')
    const packagedSmoke = readFileSync('scripts/packaged-smoke.mjs', 'utf8')
    expect(packagedSmoke).toContain('window.varia.connect(')
    expect(packagedSmoke).toContain('tcp:127.0.0.1,${connectPort}')
    expect(packagedSmoke).toContain('connectTimeout: 2')
    expect(packagedSmoke).toContain("'BACKEND_ERROR'")
    expect(packagedSmoke).toContain('DllNotFoundException|TypeInitializationException')
  })
  // What the docs say about packaging must match the workflow: Apple silicon only, and the paths filter's 3,000-file limit.
  it('documents macOS packaging for Apple silicon only and the paths filter\'s 3,000-file limit', () => {
    const ci = readFileSync('docs/ci.md', 'utf8').replace(/\n\s*/g, ' ')
    expect(ci).toContain('macOS packages for Apple silicon only; Intel Macs are not supported')
    for (const [name, doc] of [['release.yml', release.replace(/\n# /g, ' ')], ['docs/ci.md', ci]]) expect(doc, name).toMatch(/first 3,000/)
    // Unreachable.Source is a malformed pipe address on purpose (a well-formed missing pipe crashed offline-stress copies).
    for (const file of ['docs/ci.md', 'backend/Varia.Backend.Tests/Unreachable.cs', 'tests/idle-waits.test.ts']) expect(readFileSync(file, 'utf8'), file).not.toMatch(/missing named pipe/)
  })
  // Packaged main starts the backend from resources/<extraResources' to:>; a rename on one side only broke the packaged
  // smoke test on the next main push, so it fails npm run check on every pull request instead.
  it('starts the packaged backend from the folder electron-builder copies it to', () => {
    const builder = readFileSync('electron-builder.yml', 'utf8')
    const to = /\n {2}- from: artifacts\/release-backend\n {4}to: (\S+)\n/.exec(builder)?.[1]
    expect(to).toBeDefined()
    const resourcesPath = join('opt', 'varia', 'resources')
    for (const [platform, exe, langExe, runnerExe] of [['win32', 'Varia.Backend.exe', 'Varia.Ssis.ScriptLangHost.exe', 'Varia.Ssis.Runner.exe'], ['linux', 'Varia.Backend', 'Varia.Ssis.ScriptLangHost', 'Varia.Ssis.Runner'], ['darwin', 'Varia.Backend', 'Varia.Ssis.ScriptLangHost', 'Varia.Ssis.Runner']] as const) {
      expect(backendSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform, smokeTest: false }).command, platform).toBe(join(resourcesPath, to!, exe))
      expect(scriptLangSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform, smokeTest: false }).command, platform).toBe(join(resourcesPath, to!, langExe))
      const runnerSpec = ssisRunnerSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform, smokeTest: false })
      expect(runnerSpec.command, platform).toBe(join(resourcesPath, to!, runnerExe))
      expect(runnerSpec.args, platform).toEqual(['--rpc'])
    }
    const ssisTo = /\n {4}- from: artifacts\/ssis-host\n {6}to: (\S+)\n/.exec(builder)?.[1]
    expect(ssisTo).toBe('ssis-host')
    expect(ssisHostSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform: 'win32', smokeTest: false })?.command).toBe(join(resourcesPath, ssisTo!, 'Varia.SsisHost.exe'))
    expect(ssisHostSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform: 'linux', smokeTest: false })).toBeUndefined()
    expect(ssisHostSpawnSpec({ packaged: true, root: 'app', resourcesPath, platform: 'darwin', smokeTest: false })).toBeUndefined()
  })

  it('ships valid Windows ICO, macOS ICNS, and Linux PNG application icons and bundles Windows and Linux window icons', () => {
    expect(appIconProblems('.')).toEqual([])
    const builder = readFileSync('electron-builder.yml', 'utf8')
    expect(builder).toMatch(new RegExp(`^appId: ${productAppId.replaceAll('.', '\\.')}$`, 'm'))
    const winSection = builder.slice(builder.indexOf('\nwin:\n') + 1, builder.indexOf('\nnsis:\n'))
    expect(winSection).toMatch(/^win:\n {2}icon: build\/icon\.ico\n/)
    expect(winSection).toMatch(/\n {2}extraResources:\n[\s\S]*?\n {4}- from: build\/icons\n {6}to: icons\n {6}filter: \['256x256\.png'\]/)
    expect(builder).toMatch(/^nsis:\n[\s\S]*? {2}installerIcon: build\/icon\.ico\n {2}uninstallerIcon: build\/icon\.ico/m)
    expect(builder).toMatch(/^linux:\n[\s\S]*? {2}extraResources:\n {4}- from: build\/icons\n {6}to: icons\n {6}filter: \['256x256\.png'\]/m)
    expect(readFileSync('src/main/index.ts', 'utf8')).toContain("if (process.platform === 'win32') app.setAppUserModelId(productAppId)")
    expect(readFileSync('scripts/appimage-check.mjs', 'utf8')).toContain("'resources/icons/256x256.png'")
    expect(readFileSync('scripts/packaged-smoke.mjs', 'utf8')).toContain('packagedIconProblems(resources, process.platform)')
    // Packaged and dev Windows/Linux window icon resolution (256x256 PNG keeps Windows WM_SETICON at 256x256@32bpp); macOS uses the app bundle icon directly.
    expect(windowIconPath({ platform: 'linux', packaged: true, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('app', 'out', 'main'), exists: () => true })).toBe(join('opt', 'varia', 'resources', 'icons', '256x256.png'))
    expect(windowIconPath({ platform: 'linux', packaged: false, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('repo', 'out', 'main'), exists: () => true })).toBe(join('repo', 'build', 'icons', '256x256.png'))
    expect(windowIconPath({ platform: 'linux', packaged: true, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('app', 'out', 'main'), exists: () => false })).toBeUndefined()
    expect(windowIconPath({ platform: 'win32', packaged: true, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('app', 'out', 'main'), exists: () => true })).toBe(join('opt', 'varia', 'resources', 'icons', '256x256.png'))
    expect(windowIconPath({ platform: 'win32', packaged: false, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('repo', 'out', 'main'), exists: () => true })).toBe(join('repo', 'build', 'icons', '256x256.png'))
    expect(windowIconPath({ platform: 'win32', packaged: true, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('app', 'out', 'main'), exists: () => false })).toBeUndefined()
    expect(windowIconPath({ platform: 'darwin', packaged: true, resourcesPath: join('opt', 'varia', 'resources'), mainDir: join('app', 'out', 'main'), exists: () => true })).toBeUndefined()
    // packagedIconProblems validates Windows, Linux and macOS packaged resources and catches missing/corrupt/wrong-size files.
    const stage = mkdtempSync(join(tmpdir(), 'varia-icon-pkg-'))
    try {
      expect(packagedIconProblems(stage, 'linux')).toEqual(['missing resources/icons/256x256.png'])
      expect(packagedIconProblems(stage, 'darwin')).toEqual(['missing Resources/icon.icns'])
      expect(packagedIconProblems(stage, 'win32')).toEqual(['missing resources/icons/256x256.png'])
      mkdirSync(join(stage, 'icons'), { recursive: true })
      writeFileSync(join(stage, 'icons', '256x256.png'), 'not a png')
      expect(packagedIconProblems(stage, 'win32')).toEqual(['resources/icons/256x256.png is not a valid 256x256 PNG'])
      expect(packagedIconProblems(stage, 'linux')).toEqual(['resources/icons/256x256.png is not a valid 256x256 PNG'])
      writeFileSync(join(stage, 'icons', '256x256.png'), readFileSync(join('build', 'icons', '128x128.png')))
      expect(packagedIconProblems(stage, 'win32')).toEqual(['resources/icons/256x256.png is not a valid 256x256 PNG'])
      writeFileSync(join(stage, 'icons', '256x256.png'), readFileSync(join('build', 'icons', '256x256.png')))
      writeFileSync(join(stage, 'icon.icns'), readFileSync(join('build', 'icon.icns')))
      expect(packagedIconProblems(stage, 'win32')).toEqual([])
      expect(packagedIconProblems(stage, 'linux')).toEqual([])
      expect(packagedIconProblems(stage, 'darwin')).toEqual([])
    } finally { rmSync(stage, { recursive: true, force: true }) }
  })

  it('registers .sql, .sqlplan and .xdl file associations in electron-builder.yml', () => {
    const builder = readFileSync('electron-builder.yml', 'utf8')
    expect(builder).toMatch(/^fileAssociations:\n {2}- ext: sql\n {4}name: SQL Query\n {4}mimeType: application\/sql\n {4}role: Editor\n {2}- ext: sqlplan\n {4}name: SQL Server Execution Plan\n {4}mimeType: application\/xml\n {4}role: Viewer\n {2}- ext: xdl\n {4}name: SQL Server Deadlock Graph\n {4}mimeType: application\/xml\n {4}role: Viewer$/m)
  })

  it('packages and verifies the Linux .deb target alongside AppImage with a non-setuid AppArmor userns profile', () => {
    const builder = readFileSync('electron-builder.yml', 'utf8')
    expect(builder).toMatch(/^linux:\n {2}target: \[AppImage, deb\]$/m)
    expect(builder).toMatch(/^deb:\n {2}packageName: varia-sql-manager\n {2}afterInstall: build\/linux-after-install\.sh\n {2}afterRemove: build\/linux-after-remove\.sh$/m)
    const linuxMatrix = release.slice(release.indexOf('rid: linux-x64'), release.indexOf('- runner: macos'))
    expect(linuxMatrix).toContain('target: --linux AppImage deb --x64')
    expect(linuxMatrix).toMatch(/asset: \|\n {14}dist\/\*\.AppImage\n {14}dist\/\*\.deb\n/)
    expect(pack).toContain('"dist/Varia-SQL-Manager-$version-linux-amd64.deb"')
    expect(pack).toContain('node scripts/deb-check.mjs inspect')
    expect(pack).toContain('test -f /etc/apparmor.d/varia-sql-manager')
    expect(pack).toContain('test ! -u "/opt/Varia SQL Manager/chrome-sandbox"')
    expect(pack).toContain('VARIA_PACKAGED_EXECUTABLE="/opt/Varia SQL Manager/varia-sql-manager"')
    expect(pack).toContain('sudo dpkg -r varia-sql-manager')
    expect(pack).toContain('test ! -e /etc/apparmor.d/varia-sql-manager')

    // Maintainer scripts must keep LF line endings, expand cleanly with FpmTarget's macro set, and never setuid chrome-sandbox.
    const rawPostinst = readFileSync('build/linux-after-install.sh', 'utf8')
    const rawPostrm = readFileSync('build/linux-after-remove.sh', 'utf8')
    expect(rawPostinst).not.toContain('\r')
    expect(rawPostrm).not.toContain('\r')
    const expand = (script: string) => script.replace(/\$\{([a-zA-Z]+)\}/g, (_match, key: string) => {
      if (key === 'executable') return 'varia-sql-manager'
      if (key === 'sanitizedProductName') return 'Varia SQL Manager'
      throw new Error(`Unexpected FpmTarget macro: ${key}`)
    })
    const postinst = expand(rawPostinst), postrm = expand(rawPostrm)
    expect(debMaintainerScriptProblems(postinst, postrm)).toEqual([])
    expect(debMaintainerScriptProblems(postinst.replace('chmod 0755', 'chmod 4755'), postrm)).toEqual(expect.arrayContaining([expect.stringMatching(/setuid\/setgid/)]))

    const sampleListing = [
      '-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/varia-sql-manager',
      '-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/chrome-sandbox',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/app.asar',
      '-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/backend/Varia.Backend',
      '-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/backend/Varia.Ssis.ScriptLangHost',
      '-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/backend/Varia.Ssis.Runner',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/ssis-sdk/Varia.Ssis.ScriptProxyShim.dll',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/resources/icons/256x256.png',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./usr/share/applications/varia-sql-manager.desktop',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./usr/share/mime/packages/varia-sql-manager.xml',
      '-rw-r--r-- root/root 100 2026-12-05 00:00 ./usr/share/icons/hicolor/256x256/apps/varia-sql-manager.png'
    ].join('\n')
    expect(debListingProblems(sampleListing)).toEqual([])
    expect(debListingProblems(sampleListing.replace('-rwxr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/chrome-sandbox', '-rwsr-xr-x root/root 100 2026-12-05 00:00 ./opt/Varia SQL Manager/chrome-sandbox'))).toEqual([expect.stringMatching(/setuid/)])
    expect(debDesktopProblems('[Desktop Entry]\nName=Varia SQL Manager\nExec="/opt/Varia SQL Manager/varia-sql-manager" %U\nIcon=varia-sql-manager\nMimeType=application/sql;application/xml;\n')).toEqual([])
    expect(debDesktopProblems('[Desktop Entry]\nExec="/opt/Varia SQL Manager/varia-sql-manager" --no-sandbox %U\n')).toEqual(expect.arrayContaining([expect.stringMatching(/--no-sandbox/)]))
    expect(debMimeProblems('<mime-info><mime-type type="application/sql"><glob pattern="*.sql"/></mime-type><mime-type type="application/xml"><glob pattern="*.sqlplan"/></mime-type></mime-info>')).toEqual([])
  })

  it('runs the compact macOS UI smoke check inside macOS packaging builds without adding a PR job', () => {
    const steps = pack.slice(pack.indexOf('\n    steps:\n')).split(/\n {6}- /).slice(1)
    const macUi = steps.find(candidate => candidate.includes('scripts/macos-ui-smoke.mjs'))
    expect(macUi).toBeDefined()
    expect(/\n {8}if: (.*)/.exec(macUi!)?.[1]).toBe("runner.os == 'macOS'")
    const script = readFileSync('scripts/macos-ui-smoke.mjs', 'utf8')
    expect(script).toContain('Menu.getApplicationMenu()')
    expect(script).toContain('submitConnect(')
    expect(script).toContain("page.keyboard.press('Meta+n')")
    expect(script).toContain("page.keyboard.press('Meta+Shift+p')")
    expect(script).toContain('-- varia-fake: sets=W1*5')
    expect(script.indexOf('submitConnect(')).toBeLessThan(script.indexOf('-- varia-fake: sets=W1*5'))
  })
})
