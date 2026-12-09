const { existsSync, statSync } = require('node:fs')
const { join } = require('node:path')

// electron-builder only warns when an extraResources folder is missing, so a Windows package built before Varia.SsisHost
// was compiled would ship without resources/ssis-host/Varia.SsisHost.exe or Varia.SsisHost.exe.config. Refuse to build one.
const sidecar = ['artifacts', 'ssis-host', 'Varia.SsisHost.exe']
const sidecarConfig = ['artifacts', 'ssis-host', 'Varia.SsisHost.exe.config']

/** Why a package for `platform` cannot be built from `projectDir` yet, or null. */
function ssisHostProblem(platform, projectDir) {
  if (platform !== 'win32') return null
  const exePath = join(projectDir, ...sidecar)
  if (!existsSync(exePath) || statSync(exePath).size === 0) {
    return `The Windows SSIS host is not built (${sidecar.join('/')}). Build it first: node scripts/build-ssis-host.mjs --configuration Release --locked-mode --output artifacts/ssis-host`
  }
  const configPath = join(projectDir, ...sidecarConfig)
  if (!existsSync(configPath) || statSync(configPath).size === 0) {
    return `The Windows SSIS host config is missing (${sidecarConfig.join('/')}). Rebuild it first: node scripts/build-ssis-host.mjs --configuration Release --locked-mode --output artifacts/ssis-host`
  }
  return null
}

module.exports = { ssisHostProblem }
