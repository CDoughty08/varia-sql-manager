// Opt-in live cross-project SSIS script reuse verification matrix harness (PR 6C).
// Requires Windows + SQL Server Integration Services (DTExec + live SSISDB) and VARIA_TEST_SSIS_MATRIX=1.
// When VARIA_TEST_SSIS_MATRIX=1 is unset, exits 0 cleanly without touching SQL Server or building.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildSsisSdk } from './build-ssis-sdk.mjs'
import { ssisHostBuildArgs } from './build-ssis-host.mjs'

const { values } = parseArgs({
  options: {
    configuration: { type: 'string', default: 'Release' },
    'no-build': { type: 'boolean', default: false }
  }
})

if (process.env.VARIA_TEST_SSIS_MATRIX !== '1') {
  console.log('SSIS cross-project script reuse live matrix skipped. Set VARIA_TEST_SSIS_MATRIX=1 (and optionally VARIA_TEST_SQL_SERVER, default localhost) on Windows to run.')
  process.exit(0)
}

if (process.platform !== 'win32') {
  console.log('SSIS cross-project script reuse live matrix requires Windows (DTExec / ManagedDTS / SSISDB). Skipping.')
  process.exit(0)
}

const config = values.configuration
const sqlServer = process.env.VARIA_TEST_SQL_SERVER?.trim() || 'localhost'
const sdkOutDir = resolve('artifacts/ssis-sdk')
const ssisHostExe = resolve(`backend/Varia.SsisHost/bin/${config}/net48/Varia.SsisHost.exe`)
const ssisHostTestsExe = resolve(`backend/Varia.SsisHost.Tests/bin/${config}/net48/Varia.SsisHost.Tests.exe`)

function run(command, args, label, extraEnv = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv }
  })
  if (result.error) {
    throw new Error(`${label} failed to launch: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`${label} exited with code ${result.status ?? 1}.`)
  }
}

const exportDir = mkdtempSync(join(tmpdir(), 'varia-ssis-matrix-host-'))
const exportManifest = join(exportDir, 'matrix-manifest.xml')

try {
  if (!values['no-build']) {
    console.log('==> Building bundled Tier B SSIS SDK assets (Varia.Ssis.ScriptSdk.nupkg + Varia.Ssis.ScriptProxyShim.dll)...')
    buildSsisSdk({ configuration: config, output: sdkOutDir })

    console.log(`==> Building Varia.SsisHost.slnx (${config})...`)
    run('dotnet', ssisHostBuildArgs({ configuration: config, solution: true }), 'Build Varia.SsisHost.slnx')
  }

  if (!existsSync(ssisHostExe) || !existsSync(ssisHostTestsExe)) {
    throw new Error(`Expected Varia.SsisHost binaries at ${ssisHostExe} and ${ssisHostTestsExe}. Run without --no-build.`)
  }

  console.log(`==> Running Varia.Backend.Tests --live-suite SsisScriptMatrix (SQL Server: ${sqlServer})...`)
  run(
    'dotnet',
    [
      'run',
      '--project',
      'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
      '--configuration',
      config,
      ...(values['no-build'] ? ['--no-build'] : []),
      '--',
      '--live-suite',
      'SsisScriptMatrix'
    ],
    'Varia.Backend.Tests SsisScriptMatrix',
    {
      VARIA_TEST_SSIS_MATRIX: '1',
      VARIA_TEST_SQL_SERVER: sqlServer,
      VARIA_TEST_SSIS_SDK_DIR: sdkOutDir,
      VARIA_TEST_SSIS_HOST_EXE: ssisHostExe,
      VARIA_TEST_SSIS_MATRIX_EXPORT_MANIFEST: exportManifest
    }
  )

  console.log('==> Running Varia.SsisHost.Tests in-process ExecutionRunHandler matrix verification...')
  run(
    ssisHostTestsExe,
    [],
    'Varia.SsisHost.Tests SsisScriptMatrixHostChecks',
    {
      VARIA_TEST_SSIS_MATRIX: '1',
      VARIA_TEST_SSIS_MATRIX_MANIFEST: exportManifest
    }
  )

  console.log('==> SSIS cross-project script reuse live matrix PASSED (12/12 cells across DTExec, Varia.SsisHost, and live SSISDB).')
} finally {
  rmSync(exportDir, { recursive: true, force: true })
}
