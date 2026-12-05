const { Arch } = require('builder-util')
const { updaterProblem } = require('./updater-check.cjs')
const { ssisHostProblem } = require('./ssis-host-check.cjs')
const { ssisSdkProblem } = require('./ssis-sdk-check.cjs')
const { backendProblem } = require('./backend-check.cjs')

function hostRid(platform, arch) {
  const os = platform === 'win32' ? 'win' : platform === 'darwin' ? 'osx' : platform
  return `${os}-${arch}`
}

// Build-time only: verify the dual-apphost backend (Varia.Backend + Varia.Ssis.ScriptLangHost), bundled Tier B SSIS SDK, update helper and Windows SSIS host, and prepare Electron for the target architecture.
module.exports = async function beforePack(context) {
  const problem = updaterProblem(context.electronPlatformName, context.packager.projectDir)
  if (problem) throw new Error(problem)
  const ssisHost = ssisHostProblem(context.electronPlatformName, context.packager.projectDir)
  if (ssisHost) throw new Error(ssisHost)
  const ssisSdk = ssisSdkProblem(context.packager.projectDir)
  if (ssisSdk) throw new Error(ssisSdk)
  const rid = hostRid(context.electronPlatformName, Arch[context.arch])
  const backend = backendProblem(rid, context.packager.projectDir)
  if (backend) throw new Error(backend)
  const { prepareElectron } = await import('../scripts/prepare-electron.mjs')
  const electron = await prepareElectron({ projectRoot: context.packager.projectDir, platform: context.electronPlatformName, arch: Arch[context.arch] })
  context.packager.config.electronDownload = { cache: electron.cacheRoot }
}
