import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { variaNetTargetFramework } from '../../shared/backend-tfm'
import type { SsisHostSpawnSpec } from '../ssis-host/spawn-spec'

export type SsisRunnerSpawnSpec = SsisHostSpawnSpec

const commonRunnerEnvAllowlist = new Set([
  'PATH',
  'HOME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'DOTNET_ROOT',
  'DOTNET_ROOT_X64',
  'DOTNET_ROOT_ARM64',
  'DOTNET_CLI_HOME',
  'DOTNET_SKIP_FIRST_TIME_EXPERIENCE',
  'DOTNET_NOLOGO',
  'DOTNET_CLI_TELEMETRY_OPTOUT',
  'DOTNET_MULTILEVEL_LOOKUP',
  'NUGET_PACKAGES',
  'NLS_LANG',
  'ORACLE_HOME',
  'TNS_ADMIN',
  'ODBCINI',
  'ODBCSYSINI',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR'
])

const windowsRunnerEnvAllowlist = new Set([
  ...commonRunnerEnvAllowlist,
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'PATHEXT',
  'OS',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  'PUBLIC',
  'ALLUSERSPROFILE',
  'PROGRAMDATA',
  'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE',
  'USERNAME',
  'COMPUTERNAME',
  'LOGONSERVER',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION'
])

const posixRunnerEnvAllowlist = new Set([
  ...commonRunnerEnvAllowlist,
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'KRB5CCNAME',
  'KRB5_CONFIG'
])

/**
 * Scrubs Electron Main's environment before spawning `Varia.Ssis.Runner --rpc` using a strict
 * platform-specific allowlist (matching `scrubSsisHostEnv`), stripping cloud/SQL/API credentials
 * and runtime/linker injection hooks (`DOTNET_STARTUP_HOOKS`, `LD_PRELOAD`, `DYLD_*`, `NODE_OPTIONS`, etc.).
 */
export function scrubSsisRunnerEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const allowlist = platform === 'win32' ? windowsRunnerEnvAllowlist : posixRunnerEnvAllowlist
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!allowlist.has(key.toUpperCase())) continue
    scrubbed[key] = value
  }
  return scrubbed
}

/**
 * Resolves how Electron main launches the cross-platform `.NET` `Varia.Ssis.Runner --rpc` sidecar.
 * - Packaged builds launch the co-located self-contained apphost in `resources/backend/` alongside
 *   `Varia.Backend` and `Varia.Ssis.ScriptLangHost` (deterministically merged by `scripts/package-prepare.mjs`).
 * - Unpackaged smoke runs may set `VARIA_TEST_SSIS_RUNNER` (`mode` or `mode:arg`) with an absolute `VARIA_TEST_NODE`
 *   to exercise the real Protocol v2 supervisor against `tests/fixtures/ssis-host-mock.mjs`.
 * - Unpackaged dev/smoke runs check `artifacts/release-backend` when `exists` confirms a pre-staged apphost,
 *   otherwise launch the framework-dependent DLL (`backend/Varia.Ssis.Runner/bin/<Config>/<tfm>/Varia.Ssis.Runner.dll`) under `dotnet`.
 */
export function ssisRunnerSpawnSpec(options: {
  packaged: boolean
  root: string
  resourcesPath: string
  platform: NodeJS.Platform
  smokeTest: boolean
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}): SsisRunnerSpawnSpec {
  const env = scrubSsisRunnerEnv(options.env ?? process.env, options.platform)
  const exeName = options.platform === 'win32' ? 'Varia.Ssis.Runner.exe' : 'Varia.Ssis.Runner'

  if (options.packaged) {
    const command = join(options.resourcesPath, 'backend', exeName)
    return { command, args: ['--rpc'], cwd: options.resourcesPath, env, packaged: true, requires: command }
  }

  const fake = options.smokeTest ? options.env?.VARIA_TEST_SSIS_RUNNER : undefined
  if (fake) {
    const node = options.env?.VARIA_TEST_NODE
    if (!node || !isAbsolute(node)) throw new Error('VARIA_TEST_SSIS_RUNNER needs an absolute VARIA_TEST_NODE.')
    const [mode, argument] = fake.split(':', 2)
    return {
      command: node,
      args: ['--disable-warning=ExperimentalWarning', join(options.root, 'tests/fixtures/ssis-host-mock.mjs'), mode, ...(argument === undefined ? [] : [argument])],
      cwd: options.root,
      env,
      packaged: false
    }
  }

  const exists = options.exists ?? existsSync
  const dll = join(options.root, 'backend/Varia.Ssis.Runner/bin', options.smokeTest ? 'Release' : 'Debug', `${variaNetTargetFramework}/Varia.Ssis.Runner.dll`)
  if (!exists(dll)) {
    const stagedExe = join(options.root, 'artifacts/release-backend', exeName)
    if (exists(stagedExe)) {
      return { command: stagedExe, args: ['--rpc'], cwd: options.root, env, packaged: false, requires: stagedExe }
    }
  }

  return { command: 'dotnet', args: [dll, '--rpc'], cwd: options.root, env, packaged: false, requires: dll }
}
