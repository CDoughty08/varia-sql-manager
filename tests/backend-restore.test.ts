import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs') as {
  parseDirectoryBuildProps: () => { netTfm: string }
}

// The backend and C# script language host list the release RIDs so packages.lock.json covers each RID-specific publish
// (package.yml restores them locked). That list once made every plain restore (npm run check, npm run dev, each CI job)
// download 12 runtime and apphost packs, about 257 MB, for platforms the build never targets (#300).

const backendProject = 'backend/Varia.Backend/Varia.Backend.csproj'
const langHostProject = 'backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj'
const runnerProject = 'backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj'
const remoteHostProject = 'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
const runtimePack = /^Microsoft\.(NETCore|AspNetCore|WindowsDesktop)\.App\.(Runtime|Host|Crossgen2)\./

/** The packages a restore would download besides the lock file's: NuGet writes these to project.assets.json's downloadDependencies. */
function packageDownloads(project: string, ...properties: string[]): string[] {
  const output = execFileSync('dotnet', ['msbuild', project, '-nologo', '-t:CollectPackageDownloads', '-getItem:PackageDownload', ...properties], { encoding: 'utf8' })
  const { Items } = JSON.parse(output.slice(output.indexOf('{'))) as { Items: { PackageDownload: { Identity: string }[] } }
  return Items.PackageDownload.map(item => item.Identity)
}

describe('backend restore', () => {
  it('downloads no runtime or apphost packs for a plain restore of Varia.Backend, Varia.Ssis.ScriptLangHost, Varia.Ssis.Runner, or Varia.SsisRemoteHost', () => {
    expect(packageDownloads(backendProject).filter(name => runtimePack.test(name))).toEqual([])
    expect(packageDownloads(langHostProject).filter(name => runtimePack.test(name))).toEqual([])
    expect(packageDownloads(runnerProject).filter(name => runtimePack.test(name))).toEqual([])
    expect(packageDownloads(remoteHostProject).filter(name => runtimePack.test(name))).toEqual([])
  }, 120_000)
  it('still downloads the target runtime and ReadyToRun compiler for Varia.Backend and Varia.Ssis.Runner, and runtime (no Crossgen2) for IL-only ScriptLangHost', () => {
    const backendDownloads = packageDownloads(backendProject, '-p:RuntimeIdentifier=linux-x64', '-p:SelfContained=true')
    expect(backendDownloads).toContain('Microsoft.NETCore.App.Runtime.linux-x64')
    expect(backendDownloads.some(name => name.startsWith('Microsoft.NETCore.App.Crossgen2.'))).toBe(true)

    const langHostDownloads = packageDownloads(langHostProject, '-p:RuntimeIdentifier=linux-x64', '-p:SelfContained=true')
    expect(langHostDownloads).toContain('Microsoft.NETCore.App.Runtime.linux-x64')
    expect(langHostDownloads.some(name => name.startsWith('Microsoft.NETCore.App.Crossgen2.'))).toBe(false)

    const runnerDownloads = packageDownloads(runnerProject, '-p:RuntimeIdentifier=linux-x64', '-p:SelfContained=true')
    expect(runnerDownloads).toContain('Microsoft.NETCore.App.Runtime.linux-x64')
    expect(runnerDownloads.some(name => name.startsWith('Microsoft.NETCore.App.Crossgen2.'))).toBe(true)
  }, 120_000)
  it('keeps all co-located lock files\' RID sections in step with their projects, so locked RID-specific publishes stay valid', () => {
    const backendRids = /<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(readFileSync(backendProject, 'utf8'))?.[1].split(';')
    const langHostRids = /<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(readFileSync(langHostProject, 'utf8'))?.[1].split(';')
    const runnerRids = /<RuntimeIdentifiers>([^<]+)<\/RuntimeIdentifiers>/.exec(readFileSync(runnerProject, 'utf8'))?.[1].split(';')
    expect(langHostRids).toEqual(backendRids)
    expect(runnerRids).toEqual(backendRids)

    const backendLock = JSON.parse(readFileSync('backend/Varia.Backend/packages.lock.json', 'utf8')) as { dependencies: Record<string, unknown> }
    const langHostLock = JSON.parse(readFileSync('backend/Varia.Ssis.ScriptLangHost/packages.lock.json', 'utf8')) as { dependencies: Record<string, unknown> }
    const runnerLock = JSON.parse(readFileSync('backend/Varia.Ssis.Runner/packages.lock.json', 'utf8')) as { dependencies: Record<string, unknown> }
    const netTfm = parseDirectoryBuildProps().netTfm
    const expectedKeys = [netTfm, ...backendRids!.map(rid => `${netTfm}/${rid}`)].sort()
    expect(Object.keys(backendLock.dependencies).sort()).toEqual(expectedKeys)
    expect(Object.keys(langHostLock.dependencies).sort()).toEqual(expectedKeys)
    expect(Object.keys(runnerLock.dependencies).sort()).toEqual(expectedKeys)

    expect(readFileSync('.github/workflows/package.yml', 'utf8')).toContain('node scripts/package-prepare.mjs --rid ${{ inputs.rid }}')
    const prepare = readFileSync('scripts/package-prepare.mjs', 'utf8')
    expect(prepare).toMatch(/dotnet publish backend\/Varia\.Backend\/Varia\.Backend\.csproj .*-r \$\{rid\} .*-p:RestoreLockedMode=true/)
    expect(prepare).toMatch(/dotnet publish backend\/Varia\.Ssis\.ScriptLangHost\/Varia\.Ssis\.ScriptLangHost\.csproj .*-r \$\{rid\} .*-p:RestoreLockedMode=true/)
    expect(prepare).toMatch(/dotnet publish backend\/Varia\.Ssis\.Runner\/Varia\.Ssis\.Runner\.csproj .*-r \$\{rid\} .*-p:RestoreLockedMode=true/)
  })
  it('pins the Microsoft.NETFramework.ReferenceAssemblies metapackage on every locked net4* project so Linux/macOS restore never fails with NU1004', () => {
    const lockedNet4Projects: string[] = []
    for (const entry of readdirSync('backend', { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const csproj = join('backend', entry.name, `${entry.name}.csproj`)
      let xml: string
      try { xml = readFileSync(csproj, 'utf8') } catch { continue }
      if (!/<RestorePackagesWithLockFile>\s*true\s*<\/RestorePackagesWithLockFile>/i.test(xml)) continue
      // Locked projects must never declare OS-conditional PackageReferences that diverge across Windows/Linux/macOS.
      expect(xml, csproj).not.toMatch(/<PackageReference\b[^>]*\bCondition\s*=/)
      expect(xml, csproj).not.toMatch(/<ItemGroup\b[^>]*\bCondition\s*=\s*"[^"]*(?:IsOSPlatform|'?\$\(OS\)'?)[^"]*"[^>]*>(?:(?!<\/ItemGroup>)[\s\S])*?<PackageReference\b/)
      if (/<TargetFramework>\s*net4\d+\s*<\/TargetFramework>/i.test(xml)) {
        lockedNet4Projects.push(csproj)
        expect(xml, csproj).toMatch(/<PackageReference\s+Include="Microsoft\.NETFramework\.ReferenceAssemblies"\s+Version="[^"]+"/)
        expect(xml, csproj).not.toMatch(/<PackageReference\s+Include="Microsoft\.NETFramework\.ReferenceAssemblies\.net\d+"/)
      }
    }
    expect(lockedNet4Projects.length).toBeGreaterThanOrEqual(3)
  })
})
