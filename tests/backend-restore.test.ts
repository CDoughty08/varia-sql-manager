import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs') as {
  parseDirectoryBuildProps: () => { netTfm: string }
}

// The backend and C# script language host list the release RIDs so packages.lock.json covers each RID-specific publish
// (package.yml restores them locked). That list once made every plain restore (npm run check, npm run dev, each CI job)
// download 12 runtime and apphost packs, about 257 MB, for platforms the build never targets (#300).

const backendProject = 'backend/Varia.Backend/Varia.Backend.csproj'
const langHostProject = 'backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj'
const runtimePack = /^Microsoft\.(NETCore|AspNetCore|WindowsDesktop)\.App\.(Runtime|Host|Crossgen2)\./

/** The packages a restore would download besides the lock file's: NuGet writes these to project.assets.json's downloadDependencies. */
function packageDownloads(project: string, ...properties: string[]): string[] {
  const output = execFileSync('dotnet', ['msbuild', project, '-nologo', '-t:CollectPackageDownloads', '-getItem:PackageDownload', ...properties], { encoding: 'utf8' })
  const { Items } = JSON.parse(output.slice(output.indexOf('{'))) as { Items: { PackageDownload: { Identity: string }[] } }
  return Items.PackageDownload.map(item => item.Identity)
}

describe('backend restore', () => {
  it('downloads no runtime or apphost packs for a plain restore of Varia.Backend or Varia.Ssis.ScriptLangHost', () => {
    expect(packageDownloads(backendProject).filter(name => runtimePack.test(name))).toEqual([])
    expect(packageDownloads(langHostProject).filter(name => runtimePack.test(name))).toEqual([])
  }, 120_000)
  it('still downloads the target runtime and ReadyToRun compiler for Varia.Backend, and runtime (no Crossgen2) for IL-only ScriptLangHost', () => {
    const backendDownloads = packageDownloads(backendProject, '-p:RuntimeIdentifier=linux-x64', '-p:SelfContained=true')
    expect(backendDownloads).toContain('Microsoft.NETCore.App.Runtime.linux-x64')
    expect(backendDownloads.some(name => name.startsWith('Microsoft.NETCore.App.Crossgen2.'))).toBe(true)

    const langHostDownloads = packageDownloads(langHostProject, '-p:RuntimeIdentifier=linux-x64', '-p:SelfContained=true')
    expect(langHostDownloads).toContain('Microsoft.NETCore.App.Runtime.linux-x64')
    expect(langHostDownloads.some(name => name.startsWith('Microsoft.NETCore.App.Crossgen2.'))).toBe(false)
  }, 120_000)
  it('keeps both lock files\' RID sections in step with their projects, so locked RID-specific publishes stay valid', () => {
    const backendRids = /<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(readFileSync(backendProject, 'utf8'))?.[1].split(';')
    const langHostRids = /<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(readFileSync(langHostProject, 'utf8'))?.[1].split(';')
    expect(langHostRids).toEqual(backendRids)

    const backendLock = JSON.parse(readFileSync('backend/Varia.Backend/packages.lock.json', 'utf8')) as { dependencies: Record<string, unknown> }
    const langHostLock = JSON.parse(readFileSync('backend/Varia.Ssis.ScriptLangHost/packages.lock.json', 'utf8')) as { dependencies: Record<string, unknown> }
    const netTfm = parseDirectoryBuildProps().netTfm
    const expectedKeys = [netTfm, ...backendRids!.map(rid => `${netTfm}/${rid}`)].sort()
    expect(Object.keys(backendLock.dependencies).sort()).toEqual(expectedKeys)
    expect(Object.keys(langHostLock.dependencies).sort()).toEqual(expectedKeys)

    expect(readFileSync('.github/workflows/package.yml', 'utf8')).toContain('node scripts/package-prepare.mjs --rid ${{ inputs.rid }}')
    const prepare = readFileSync('scripts/package-prepare.mjs', 'utf8')
    expect(prepare).toMatch(/dotnet publish backend\/Varia\.Backend\/Varia\.Backend\.csproj .*-r \$\{rid\} .*-p:RestoreLockedMode=true/)
    expect(prepare).toMatch(/dotnet publish backend\/Varia\.Ssis\.ScriptLangHost\/Varia\.Ssis\.ScriptLangHost\.csproj .*-r \$\{rid\} .*-p:RestoreLockedMode=true/)
  })
})
