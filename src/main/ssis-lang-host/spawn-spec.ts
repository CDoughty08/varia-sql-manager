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

const scrubbedSecretPrefixes = ['VARIA_TEST_SQL_', 'VARIA_TEST_ENTRA_', 'VARIA_TEST_BIGQUERY_', 'AZURE_', 'GOOGLE_APPLICATION_CREDENTIALS']

function scrubLangHostEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined
  const copy: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (scrubbedSecretPrefixes.some(prefix => upper.startsWith(prefix))) continue
    copy[key] = value
  }
  return copy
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
  const scrubbed = scrubLangHostEnv(options.env)
  const sdkDir = options.packaged
    ? join(options.resourcesPath, 'ssis-sdk')
    : join(options.root, 'artifacts', 'ssis-sdk')
  const env: NodeJS.ProcessEnv = {
    ...(scrubbed ?? {}),
    ...(scrubbed?.VARIA_SSIS_SDK_DIR ? {} : { VARIA_SSIS_SDK_DIR: sdkDir })
  }
  if (options.packaged) {
    const command = join(options.resourcesPath, 'backend', options.platform === 'win32' ? 'Varia.Ssis.ScriptLangHost.exe' : 'Varia.Ssis.ScriptLangHost')
    return { command, args: [], cwd: options.resourcesPath, env, packaged: true, requires: command }
  }
  const dll = join(options.root, 'backend/Varia.Ssis.ScriptLangHost/bin', options.smokeTest ? 'Release' : 'Debug', `${variaNetTargetFramework}/Varia.Ssis.ScriptLangHost.dll`)
  return { command: 'dotnet', args: [dll], cwd: options.root, env, packaged: false, requires: dll }
}
