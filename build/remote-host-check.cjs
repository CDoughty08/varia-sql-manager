const { existsSync, statSync } = require('node:fs')
const { join } = require('node:path')

// Standalone Windows opt-in remote execution host bundle (artifacts/remote-host).
// Must contain BOTH Varia.SsisRemoteHost.exe AND the bundled ssis-host/Varia.SsisHost.exe
// so headless Windows Servers can run it without Varia Desktop installed.
const remoteHostExe = ['artifacts', 'remote-host', 'Varia.SsisRemoteHost.exe']
const bundledSsisHostExe = ['artifacts', 'remote-host', 'ssis-host', 'Varia.SsisHost.exe']
const bundledSsisHostConfig = ['artifacts', 'remote-host', 'ssis-host', 'Varia.SsisHost.exe.config']

/** Validates any standalone remote-host output directory directly (supports custom --output paths). */
function remoteHostProblemForDir(platform, remoteHostDir) {
  if (platform !== 'win32') return null
  const hostPath = join(remoteHostDir, 'Varia.SsisRemoteHost.exe')
  if (!existsSync(hostPath) || statSync(hostPath).size === 0) {
    return `The Windows SSIS remote host is not published (${remoteHostExe.join('/')}). Build it first: node scripts/build-ssis-remote-host.mjs --configuration Release --locked-mode --output artifacts/remote-host`
  }
  const ssisHostPath = join(remoteHostDir, 'ssis-host', 'Varia.SsisHost.exe')
  if (!existsSync(ssisHostPath) || statSync(ssisHostPath).size === 0) {
    return `The Windows SSIS remote host bundle is missing ${bundledSsisHostExe.join('/')}. Stage artifacts/ssis-host first and re-run scripts/build-ssis-remote-host.mjs.`
  }
  const ssisHostConfigPath = join(remoteHostDir, 'ssis-host', 'Varia.SsisHost.exe.config')
  if (!existsSync(ssisHostConfigPath) || statSync(ssisHostConfigPath).size === 0) {
    return `The Windows SSIS remote host bundle is missing ${bundledSsisHostConfig.join('/')}. Stage artifacts/ssis-host first and re-run scripts/build-ssis-remote-host.mjs.`
  }
  return null
}

/** Why the standalone Windows remote host bundle is incomplete in `projectDir`, or null. */
function remoteHostProblem(platform, projectDir) {
  return remoteHostProblemForDir(platform, join(projectDir, 'artifacts', 'remote-host'))
}

module.exports = { remoteHostProblem, remoteHostProblemForDir, remoteHostExe, bundledSsisHostExe, bundledSsisHostConfig }
