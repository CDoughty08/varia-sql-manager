import { join } from 'node:path'
import { variaNetTargetFramework } from '../../shared/backend-tfm'

export interface ScriptLangSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly packaged: boolean
  readonly requires?: string
}

const commonLangHostEnvAllowlist = new Set([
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
  'VARIA_SSIS_SDK_DIR'
])

const windowsLangHostEnvAllowlist = new Set([
  ...commonLangHostEnvAllowlist,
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

const posixLangHostEnvAllowlist = new Set([
  ...commonLangHostEnvAllowlist,
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR'
])

/**
 * Scrubs Electron Main's environment before spawning `Varia.Ssis.ScriptLangHost` using a strict
 * platform-specific allowlist (matching `scrubSsisHostEnv`), stripping cloud/SQL/API credentials
 * and runtime/linker injection hooks (`DOTNET_STARTUP_HOOKS`, `LD_PRELOAD`, `DYLD_*`, `NODE_OPTIONS`, etc.).
 */
export function scrubScriptLangHostEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const allowlist = platform === 'win32' ? windowsLangHostEnvAllowlist : posixLangHostEnvAllowlist
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!allowlist.has(key.toUpperCase())) continue
    scrubbed[key] = value
  }
  return scrubbed
}

/**
 * Resolves how Electron main launches the isolated Varia.Ssis.ScriptLangHost (.NET 11 Roslyn) sidecar.
 * Packaged builds share resources/backend/ with Varia.Backend (deterministically merged by package-prepare.mjs).
 * Unpackaged builds run the framework-dependent DLL under `dotnet`.
 */
export function scriptLangSpawnSpec(options: {
  packaged: boolean
  root: string
  resourcesPath: string
  platform: NodeJS.Platform
  smokeTest: boolean
  env?: NodeJS.ProcessEnv
}): ScriptLangSpawnSpec {
  const scrubbed = scrubScriptLangHostEnv(options.env ?? process.env, options.platform)
  const sdkDir = options.packaged
    ? join(options.resourcesPath, 'ssis-sdk')
    : join(options.root, 'artifacts', 'ssis-sdk')
  const env: NodeJS.ProcessEnv = {
    ...scrubbed,
    ...(scrubbed.VARIA_SSIS_SDK_DIR ? {} : { VARIA_SSIS_SDK_DIR: sdkDir })
  }
  if (options.packaged) {
    const command = join(options.resourcesPath, 'backend', options.platform === 'win32' ? 'Varia.Ssis.ScriptLangHost.exe' : 'Varia.Ssis.ScriptLangHost')
    return { command, args: [], cwd: options.resourcesPath, env, packaged: true, requires: command }
  }
  const dll = join(options.root, 'backend/Varia.Ssis.ScriptLangHost/bin', options.smokeTest ? 'Release' : 'Debug', `${variaNetTargetFramework}/Varia.Ssis.ScriptLangHost.dll`)
  return { command: 'dotnet', args: [dll], cwd: options.root, env, packaged: false, requires: dll }
}
