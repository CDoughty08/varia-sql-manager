import { isAbsolute, join } from 'node:path'

export interface SsisHostSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly packaged: boolean
  readonly requires?: string
}

const ssisHostEnvAllowlist = new Set([
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'PATHEXT',
  'OS',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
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
  'PROCESSOR_REVISION',
  'DOTNET_ROOT',
  'DOTNET_ROOT_X64',
  'DOTNET_ROOT_ARM64',
  'NLS_LANG',
  'ORACLE_HOME',
  'TNS_ADMIN',
  'ODBCINI',
  'ODBCSYSINI',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'VARIA_SSIS_TARGET_BAND'
])

/**
 * Scrubs Electron Main's environment before spawning `Varia.SsisHost.exe` (which executes user scripts,
 * Execute Process tasks, and 3rd-party COM extensions), retaining only required Windows/.NET/SSIS/SSPI
 * runtime variables and stripping cloud/SQL/Varia credentials and profiler/runtime injection hooks.
 */
export function scrubSsisHostEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!ssisHostEnvAllowlist.has(key.toUpperCase())) continue
    scrubbed[key] = value
  }
  return scrubbed
}

/**
 * Resolves how main launches the Windows-only .NET Framework 4.8 x64 Varia.SsisHost.exe sidecar.
 * Returns undefined on non-Windows platforms so SsisHostSupervisor degrades cleanly to `{ supported: false, reason: 'windows-only' }`.
 * Unpackaged smoke runs may set `VARIA_TEST_SSIS_HOST` (`mode` or `mode:arg`) with an absolute `VARIA_TEST_NODE`
 * to exercise the real Protocol v2 supervisor against `tests/fixtures/ssis-host-mock.mjs`.
 */
export function ssisHostSpawnSpec(options: {
  packaged: boolean
  root: string
  resourcesPath: string
  platform: NodeJS.Platform
  smokeTest: boolean
  env?: NodeJS.ProcessEnv
}): SsisHostSpawnSpec | undefined {
  if (options.platform !== 'win32') return undefined
  const env = scrubSsisHostEnv(options.env)
  if (options.packaged) {
    const command = join(options.resourcesPath, 'ssis-host', 'Varia.SsisHost.exe')
    return { command, args: [], cwd: options.resourcesPath, env, packaged: true, requires: command }
  }
  const fake = options.smokeTest ? options.env?.VARIA_TEST_SSIS_HOST : undefined
  if (fake) {
    const node = options.env?.VARIA_TEST_NODE
    if (!node || !isAbsolute(node)) throw new Error('VARIA_TEST_SSIS_HOST needs an absolute VARIA_TEST_NODE.')
    const [mode, argument] = fake.split(':', 2)
    return {
      command: node,
      args: ['--disable-warning=ExperimentalWarning', join(options.root, 'tests/fixtures/ssis-host-mock.mjs'), mode, ...(argument === undefined ? [] : [argument])],
      cwd: options.root,
      env,
      packaged: false
    }
  }
  const exe = join(options.root, 'backend/Varia.SsisHost/bin', options.smokeTest ? 'Release' : 'Debug', 'net48/Varia.SsisHost.exe')
  return { command: exe, args: [], cwd: options.root, env, packaged: false, requires: exe }
}
