// Builds the standalone opt-in Windows Varia.SsisRemoteHost release bundle (artifacts/remote-host)
// including bundled ssis-host/Varia.SsisHost.exe, and optionally archives it to a standalone zip
// (dist/varia-remote-host-<version>-win-x64.zip) without bloating desktop installers or auto-updates.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { stageProductLicenses, stageRuntimeNotices } from './license-files.mjs'

const { remoteHostProblemForDir } = createRequire(import.meta.url)('../build/remote-host-check.cjs')

export const remoteHostProject = 'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
export const defaultRemoteHostOutput = 'artifacts/remote-host'
export const defaultSsisHostDir = 'artifacts/ssis-host'

export function remoteHostPublishArgs({ configuration = 'Release', rid = 'win-x64', output = defaultRemoteHostOutput, lockedMode = false } = {}) {
  const args = [
    'publish',
    remoteHostProject,
    '-c', configuration,
    '-r', rid,
    '--self-contained', 'true',
    '-o', output,
    '--nologo'
  ]
  if (lockedMode) args.push('-p:RestoreLockedMode=true')
  return args
}

export function copyBundledSsisHost(ssisHostDir, remoteHostOutputDir) {
  if (!existsSync(join(ssisHostDir, 'Varia.SsisHost.exe'))) {
    throw new Error(`Missing ${join(ssisHostDir, 'Varia.SsisHost.exe')}; build artifacts/ssis-host before staging remote-host.`)
  }
  if (!existsSync(join(ssisHostDir, 'Varia.SsisHost.exe.config'))) {
    throw new Error(`Missing ${join(ssisHostDir, 'Varia.SsisHost.exe.config')}; build artifacts/ssis-host before staging remote-host.`)
  }
  const targetDir = join(remoteHostOutputDir, 'ssis-host')
  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(ssisHostDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    copyFileSync(join(ssisHostDir, entry.name), join(targetDir, entry.name))
  }
}

export function archiveRemoteHostZip(sourceDir, zipPath) {
  const absSource = resolve(sourceDir)
  const absZip = resolve(zipPath)
  mkdirSync(dirname(absZip), { recursive: true })
  rmSync(absZip, { force: true })
  // Windows ships BSD tar which supports `-a -cf` zip archives reliably without PowerShell escaping quirks.
  const result = spawnSync('tar', ['-a', '-cf', absZip, '-C', absSource, '.'], { stdio: 'inherit' })
  if (result.error) throw result.error
  if ((result.status ?? 1) !== 0) {
    throw new Error(`Failed to archive ${absZip} from ${absSource} (tar exit ${result.status}).`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      configuration: { type: 'string', default: 'Release' },
      rid: { type: 'string', default: 'win-x64' },
      output: { type: 'string', default: defaultRemoteHostOutput },
      'ssis-host-dir': { type: 'string', default: defaultSsisHostDir },
      'locked-mode': { type: 'boolean', default: false },
      'archive-only': { type: 'boolean', default: false },
      zip: { type: 'string' }
    }
  })

  if (process.platform !== 'win32') {
    console.error('Standalone Windows remote host packaging is only supported on Windows.')
    process.exit(1)
  }

  if (!values['archive-only']) {
    rmSync(values.output, { recursive: true, force: true })
    const args = remoteHostPublishArgs({
      configuration: values.configuration,
      rid: values.rid,
      output: values.output,
      lockedMode: values['locked-mode']
    })
    const result = spawnSync('dotnet', args, { stdio: 'inherit' })
    if (result.error) {
      console.error(result.error.message)
      process.exit(1)
    }
    if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1)
    copyBundledSsisHost(values['ssis-host-dir'], values.output)
    // The zip is distributed apart from the application, so it carries Varia's license, the notices and the runtimes' own.
    stageProductLicenses(values.output)
    stageRuntimeNotices({ depsPath: join(values.output, 'Varia.SsisRemoteHost.deps.json'), outputDir: values.output })
  }

  const problem = remoteHostProblemForDir('win32', resolve(values.output))
  if (problem) {
    console.error(problem)
    process.exit(1)
  }

  if (values.zip) {
    archiveRemoteHostZip(values.output, values.zip)
    console.log(`Archived standalone remote host: ${values.zip}`)
  }
}
