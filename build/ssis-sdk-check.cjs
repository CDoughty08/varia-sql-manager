const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { parseDirectoryBuildProps } = require('./backend-tfm.cjs')

// electron-builder only warns when an extraResources folder is missing, so a release packaged before
// Varia.Ssis.ScriptSdk.nupkg & Varia.Ssis.ScriptProxyShim.dll were built would ship without resources/ssis-sdk/.
// Refuse to pack on all platforms (Windows, Linux, macOS).
const sdkDir = ['artifacts', 'ssis-sdk']
const requiredAssets = ['Varia.Ssis.ScriptSdk.nupkg', 'Varia.Ssis.ScriptProxyShim.dll']

/** Why a package cannot ship resources/ssis-sdk from `projectDir` yet, or null. */
function ssisSdkProblem(projectDir) {
  const tfms = parseDirectoryBuildProps(projectDir, { fallbackToRepo: true })
  if (!tfms) {
    return 'Could not read <VariaScriptSdkTargetFramework> from backend/Directory.Build.props.'
  }
  const expectedLibEntry = tfms.scriptSdkLibEntry

  for (const asset of requiredAssets) {
    const fullPath = join(projectDir, ...sdkDir, asset)
    if (!existsSync(fullPath)) {
      return `The bundled Tier B SSIS SDK asset is missing (${sdkDir.join('/')}/${asset}). Build it first: node scripts/build-ssis-sdk.mjs --configuration Release --locked-mode --output artifacts/ssis-sdk`
    }
    const bytes = readFileSync(fullPath)
    if (bytes.length < 64) {
      return `The bundled Tier B SSIS SDK asset is empty or truncated (${sdkDir.join('/')}/${asset}). Rebuild it: node scripts/build-ssis-sdk.mjs --configuration Release --locked-mode --output artifacts/ssis-sdk`
    }
    if (asset.endsWith('.nupkg')) {
      // Valid ZIP local file header magic: PK\x03\x04
      if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
        return `The bundled Tier B SDK package (${sdkDir.join('/')}/${asset}) is not a valid .nupkg archive.`
      }
      const ascii = bytes.toString('latin1')
      if (!ascii.includes(expectedLibEntry)) {
        return `The bundled Tier B SDK package (${sdkDir.join('/')}/${asset}) does not contain ${expectedLibEntry}.`
      }
    } else if (asset.endsWith('.dll')) {
      // Valid PE header magic: MZ
      if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
        return `The bundled Tier B proxy shim (${sdkDir.join('/')}/${asset}) is not a valid PE assembly.`
      }
    }
  }
  return null
}

module.exports = { ssisSdkProblem, requiredAssets }
