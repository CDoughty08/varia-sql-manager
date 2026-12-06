import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  formatDotNetTfmLabel,
  variaNetTargetFramework,
  variaScriptSdkDisplayName,
  variaScriptSdkTargetFramework,
  variaTierATargetFramework
} from '../src/shared/backend-tfm'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  defaultTierBTargetFramework
} from '../src/shared/ssis-studio/scripts'

const {
  formatDotNetDisplayName,
  parseDirectoryBuildProps,
  resolveProjectFramework
} = createRequire(import.meta.url)('../build/backend-tfm.cjs') as {
  formatDotNetDisplayName: (tfm: string) => string
  parseDirectoryBuildProps: (projectDir?: string, opts?: { fallbackToRepo?: boolean }) => {
    netTfm: string
    netVersion: string
    netMajor: number
    netDisplayName: string
    scriptSdkTfm: string
    scriptSdkVersion: string
    scriptSdkMajor: number
    scriptSdkDisplayName: string
    scriptSdkLibEntry: string
    scriptSdkXmlEntry: string
  } | undefined
  resolveProjectFramework: (csprojPath: string, projectDir?: string) => string | undefined
}

describe('Single-source-of-truth .NET TFM wiring (backend/Directory.Build.props)', () => {
  it('keeps backend/Directory.Build.props, global.json, and shared TypeScript constants in exact sync', () => {
    const props = parseDirectoryBuildProps('.')
    expect(props).toBeDefined()
    const globalSdkMajorMinor = JSON.parse(readFileSync('global.json', 'utf8')).sdk.version.split('.').slice(0, 2).join('.')
    expect(props!.netVersion).toBe(globalSdkMajorMinor)
    expect(props!.netTfm).toBe(`net${globalSdkMajorMinor}`)
    expect(props!.scriptSdkTfm).toBe(props!.netTfm)
    expect(props!.netMajor).toBeGreaterThanOrEqual(11)
    expect(props!.scriptSdkDisplayName).toBe(`.NET ${props!.scriptSdkMajor}`)
    expect(props!.scriptSdkLibEntry).toBe(`lib/${props!.scriptSdkTfm}/Varia.Ssis.ScriptSdk.dll`)

    // Shared TypeScript constants match backend/Directory.Build.props.
    expect(variaNetTargetFramework).toBe(props!.netTfm)
    expect(variaScriptSdkTargetFramework).toBe(props!.scriptSdkTfm)
    expect(variaScriptSdkDisplayName).toBe(props!.scriptSdkDisplayName)
    expect(variaTierATargetFramework).toBe('net472')
    expect(defaultTierBTargetFramework).toBe(props!.scriptSdkTfm)
    expect(defaultTierBDisplayName).toBe(props!.scriptSdkDisplayName)
    expect(defaultTierATargetFramework).toBe('net472')

    // Label formatter derives .NET major version dynamically for future .NET upgrades.
    expect(formatDotNetTfmLabel('net11.0')).toBe('.NET 11')
    expect(formatDotNetTfmLabel('net12.0')).toBe('.NET 12')
    expect(formatDotNetDisplayName('net13.0')).toBe('.NET 13')
  })

  it('wires every modern .NET csproj to backend/Directory.Build.props while isolating net48/net472 projects', () => {
    const modernNetProjects = [
      'backend/Varia.Backend/Varia.Backend.csproj',
      'backend/Varia.Ssis.Core/Varia.Ssis.Core.csproj',
      'backend/Varia.Ssis.Engine/Varia.Ssis.Engine.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Varia.Ssis.Engine.DtsFacade.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.ManagedDTS/Microsoft.SqlServer.ManagedDTS.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.PipelineHost/Microsoft.SqlServer.PipelineHost.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.DTSPipelineWrap/Microsoft.SqlServer.DTSPipelineWrap.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.DTSRuntimeWrap/Microsoft.SqlServer.DTSRuntimeWrap.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.ScriptTask/Microsoft.SqlServer.ScriptTask.csproj',
      'backend/Varia.Ssis.Engine.DtsFacade/Shims/Microsoft.SqlServer.TxScript/Microsoft.SqlServer.TxScript.csproj',
      'backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj',
      'backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj',
      'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj',
      'backend/Varia.SsisRemoteHost.Tests/Varia.SsisRemoteHost.Tests.csproj',
      'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
      'backend/Varia.Updater/Varia.Updater.csproj'
    ]
    for (const csproj of modernNetProjects) {
      const xml = readFileSync(csproj, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
      expect(xml, csproj).toContain('<TargetFramework>$(VariaNetTargetFramework)</TargetFramework>')
      expect(resolveProjectFramework(csproj, '.'), csproj).toBe(parseDirectoryBuildProps('.')!.netVersion)
    }

    const sdkXml = readFileSync('backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj', 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    expect(sdkXml).toContain('<TargetFramework>$(VariaScriptSdkTargetFramework)</TargetFramework>')
    expect(sdkXml).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    expect(sdkXml).toContain('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>')
    expect(sdkXml).not.toContain('<PackageReference')
    expect(resolveProjectFramework('backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj', '.')).toBe(parseDirectoryBuildProps('.')!.scriptSdkVersion)

    const propsXml = readFileSync('backend/Directory.Build.props', 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    expect(propsXml).not.toMatch(/<TargetFramework>/)
    expect(propsXml).toContain('<_Parameter1>VariaScriptSdkTfm</_Parameter1>')
    expect(propsXml).toContain('<_Parameter2>$(VariaScriptSdkTargetFramework)</_Parameter2>')

    // .NET Framework projects keep explicit net48/net472 and CPM opt-out untouched.
    for (const [csproj, tfm] of [
      ['backend/Varia.SsisHost/Varia.SsisHost.csproj', 'net48'],
      ['backend/Varia.SsisHost.Tests/Varia.SsisHost.Tests.csproj', 'net48'],
      ['backend/Varia.Ssis.ScriptProxyShim/Varia.Ssis.ScriptProxyShim.csproj', 'net472']
    ] as const) {
      const xml = readFileSync(csproj, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
      expect(xml, csproj).toContain(`<TargetFramework>${tfm}</TargetFramework>`)
      expect(xml, csproj).toContain('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')
    }
  })

  it('contains zero hardcoded net8.0 strings across packaging, SDK build/check, Roslyn, stager, and UI files', () => {
    const guardedFiles = [
      'scripts/build-ssis-sdk.mjs',
      'build/ssis-sdk-check.cjs',
      'scripts/package-prepare.mjs',
      'scripts/appimage-check.mjs',
      'scripts/packaged-smoke.mjs',
      'backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj',
      'backend/Varia.Ssis.ScriptSdk/packages.lock.json',
      'backend/Varia.Ssis.ScriptLangHost/SdkRefsProvider.cs',
      'backend/Varia.Ssis.Core/Scripts/TierBProjectStager.cs',
      'backend/Varia.Ssis.Core/Packaging/IspacBuilder.cs',
      'src/shared/backend-tfm.ts',
      'src/shared/ssis-studio/scripts.ts',
      'src/main/ssis-studio/script-lang-ipc.ts',
      'src/renderer/src/ssis-studio/ScriptEditorTab.tsx',
      'src/renderer/src/ssis-studio/DeployModal.tsx'
    ]
    for (const file of guardedFiles) {
      const text = readFileSync(file, 'utf8')
      expect(text, `${file} must not hardcode EOL net8.0`).not.toMatch(/net8\.0/i)
    }
  })

  it('resolves future .NET TFMs via Directory.Build.props indirection and rejects plural TargetFrameworks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varia-tfm-helper-'))
    try {
      mkdirSync(join(dir, 'backend', 'Varia.Backend'), { recursive: true })
      writeFileSync(join(dir, 'backend', 'Directory.Build.props'), `<Project>
  <PropertyGroup>
    <VariaNetTargetFramework>net12.0</VariaNetTargetFramework>
    <VariaScriptSdkTargetFramework>$(VariaNetTargetFramework)</VariaScriptSdkTargetFramework>
  </PropertyGroup>
</Project>`)
      const csproj = join(dir, 'backend', 'Varia.Backend', 'Varia.Backend.csproj')
      writeFileSync(csproj, '<Project><PropertyGroup><TargetFramework>$(VariaNetTargetFramework)</TargetFramework></PropertyGroup></Project>')
      const parsed = parseDirectoryBuildProps(dir)
      expect(parsed?.netTfm).toBe('net12.0')
      expect(parsed?.scriptSdkDisplayName).toBe('.NET 12')
      expect(parsed?.scriptSdkLibEntry).toBe('lib/net12.0/Varia.Ssis.ScriptSdk.dll')
      expect(resolveProjectFramework(csproj, dir)).toBe('12.0')

      writeFileSync(csproj, '<Project><PropertyGroup><TargetFrameworks>net12.0</TargetFrameworks></PropertyGroup></Project>')
      expect(resolveProjectFramework(csproj, dir)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
