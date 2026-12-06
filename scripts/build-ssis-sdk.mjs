// Packs backend/Varia.Ssis.ScriptSdk ($(VariaScriptSdkTargetFramework), zero third-party deps) into
// Varia.Ssis.ScriptSdk.nupkg and builds backend/Varia.Ssis.ScriptProxyShim (net472, zero SSIS compile refs)
// into Varia.Ssis.ScriptProxyShim.dll, placing both offline Tier B SDK assets into the target output directory
// (default: artifacts/ssis-sdk). Runs cross-platform on Linux, macOS, and Windows CI.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { parseDirectoryBuildProps } from '../build/backend-tfm.cjs'

const sdkProject = 'backend/Varia.Ssis.ScriptSdk/Varia.Ssis.ScriptSdk.csproj'
const shimProject = 'backend/Varia.Ssis.ScriptProxyShim/Varia.Ssis.ScriptProxyShim.csproj'

function runDotnet(args, label) {
  const result = spawnSync('dotnet', args, { stdio: 'inherit' })
  if (result.error) throw new Error(`${label} failed to launch dotnet: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${label} exited with code ${result.status ?? 1}.`)
}

export function buildSsisSdk({ configuration = 'Release', lockedMode = false, output = 'artifacts/ssis-sdk' } = {}) {
  const tfms = parseDirectoryBuildProps()
  if (!tfms) {
    throw new Error('Could not parse <VariaScriptSdkTargetFramework> from backend/Directory.Build.props.')
  }
  const outDir = resolve(output)
  const tempPackDir = mkdtempSync(join(tmpdir(), 'varia-ssis-sdk-pack-'))
  try {
    const lockedArgs = lockedMode ? ['-p:RestoreLockedMode=true'] : []

    runDotnet(
      ['pack', sdkProject, '-c', configuration, ...lockedArgs, '--nologo', '-o', tempPackDir],
      'Pack Varia.Ssis.ScriptSdk'
    )

    const nupkg = readdirSync(tempPackDir)
      .filter(name => /^Varia\.Ssis\.ScriptSdk\..*\.nupkg$/i.test(name) && !name.endsWith('.snupkg'))
      .sort()
      .at(-1)
    if (!nupkg) {
      throw new Error(`dotnet pack did not produce a Varia.Ssis.ScriptSdk.*.nupkg in ${tempPackDir}.`)
    }

    const nupkgPath = join(tempPackDir, nupkg)
    const nupkgBytes = readFileSync(nupkgPath)
    if (!nupkgBytes.toString('latin1').includes(tfms.scriptSdkLibEntry)) {
      throw new Error(`Packed ${nupkg} does not contain expected ${tfms.scriptSdkLibEntry}.`)
    }

    runDotnet(
      ['build', shimProject, '-c', configuration, ...lockedArgs, '--nologo'],
      'Build Varia.Ssis.ScriptProxyShim'
    )

    const shimDll = resolve(`backend/Varia.Ssis.ScriptProxyShim/bin/${configuration}/net472/Varia.Ssis.ScriptProxyShim.dll`)
    if (!existsSync(shimDll)) {
      throw new Error(`Expected built shim assembly at ${shimDll}.`)
    }

    mkdirSync(outDir, { recursive: true })
    copyFileSync(nupkgPath, join(outDir, 'Varia.Ssis.ScriptSdk.nupkg'))
    copyFileSync(shimDll, join(outDir, 'Varia.Ssis.ScriptProxyShim.dll'))
    return {
      outputDir: outDir,
      targetFramework: tfms.scriptSdkTfm,
      nupkg: join(outDir, 'Varia.Ssis.ScriptSdk.nupkg'),
      shimDll: join(outDir, 'Varia.Ssis.ScriptProxyShim.dll')
    }
  } finally {
    rmSync(tempPackDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      configuration: { type: 'string', default: 'Release' },
      'locked-mode': { type: 'boolean', default: false },
      output: { type: 'string', default: 'artifacts/ssis-sdk' }
    }
  })
  const built = buildSsisSdk({
    configuration: values.configuration,
    lockedMode: values['locked-mode'],
    output: values.output
  })
  console.log(`Built Tier B SSIS SDK (${built.targetFramework}) assets into ${built.outputDir}`)
}
