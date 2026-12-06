const { existsSync } = require('node:fs')
const { join } = require('node:path')

// electron-builder only warns when an extraResources folder is missing, so a Windows package built before Varia.SsisHost
// was compiled would ship without resources/ssis-host/Varia.SsisHost.exe. Refuse to build one.
const sidecar = ['artifacts', 'ssis-host', 'Varia.SsisHost.exe']

/** Why a package for `platform` cannot be built from `projectDir` yet, or null. */
function ssisHostProblem(platform, projectDir) {
  if (platform !== 'win32' || existsSync(join(projectDir, ...sidecar))) return null
  return `The Windows SSIS host is not built (${sidecar.join('/')}). Build it first: node scripts/build-ssis-host.mjs --configuration Release --locked-mode --output artifacts/ssis-host`
}

module.exports = { ssisHostProblem }
