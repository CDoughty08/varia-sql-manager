import { join } from 'node:path'

export interface SsisHostSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly packaged: boolean
  readonly requires?: string
}

/**
 * Resolves how main launches the Windows-only .NET Framework 4.8 x64 Varia.SsisHost.exe sidecar.
 * Returns undefined on non-Windows platforms so SsisHostSupervisor degrades cleanly to `{ supported: false, reason: 'windows-only' }`.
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
  if (options.packaged) {
    const command = join(options.resourcesPath, 'ssis-host', 'Varia.SsisHost.exe')
    return { command, args: [], cwd: options.resourcesPath, env: options.env, packaged: true, requires: command }
  }
  const exe = join(options.root, 'backend/Varia.SsisHost/bin', options.smokeTest ? 'Release' : 'Debug', 'net48/Varia.SsisHost.exe')
  return { command: exe, args: [], cwd: options.root, env: options.env, packaged: false, requires: exe }
}
