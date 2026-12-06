import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { variaNetTargetFramework } from '../../shared/backend-tfm'
import type { SsisHostSpawnSpec } from '../ssis-host/spawn-spec'

export type SsisRunnerSpawnSpec = SsisHostSpawnSpec

const scrubbedSecretPrefixes = ['VARIA_TEST_SQL_', 'VARIA_TEST_ENTRA_', 'VARIA_TEST_BIGQUERY_', 'AZURE_', 'GOOGLE_APPLICATION_CREDENTIALS']

function scrubRunnerEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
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
  const env = scrubRunnerEnv(options.env)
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
