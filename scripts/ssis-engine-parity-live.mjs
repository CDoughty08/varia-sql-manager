// Opt-in differential parity runner: Varia.Ssis.Engine (.NET) vs. live Windows DTExec (15.0 / 16.0 / 17.0).
// Always runs deterministic offline self-parity fixtures; runs full live SQL Server + DTExec differential
// parity when VARIA_TEST_SSIS_PARITY=1 (default when invoking this script on Windows unless --offline-only
// or VARIA_TEST_SSIS_PARITY=0 is passed).
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    configuration: { type: 'string', default: 'Release' },
    'no-build': { type: 'boolean', default: false },
    'offline-only': { type: 'boolean', default: false }
  }
})

const config = values.configuration
const isWindows = process.platform === 'win32'
const explicitParity = process.env.VARIA_TEST_SSIS_PARITY
const runLive = !values['offline-only'] && isWindows && explicitParity !== '0'
const sqlServer = process.env.VARIA_TEST_SQL_SERVER?.trim() || 'localhost'

if (values['offline-only']) {
  console.log('==> Running Varia.Ssis.Engine offline self-parity fixtures (--offline-only)...')
} else if (!isWindows) {
  console.log(`==> Non-Windows host (${process.platform}): running offline self-parity fixtures (live DTExec parity requires Windows).`)
} else if (explicitParity === '0') {
  console.log('==> VARIA_TEST_SSIS_PARITY=0: running offline self-parity fixtures only.')
} else {
  console.log(`==> Running Varia.Ssis.Engine vs. live Windows DTExec differential parity suite (SQL Server: ${sqlServer}, configuration: ${config})...`)
}

const args = [
  'run',
  '--project',
  'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
  '--configuration',
  config,
  ...(values['no-build'] ? ['--no-build'] : []),
  '--',
  '--ssis-engine-parity-checks'
]

const env = {
  ...process.env,
  VARIA_TEST_SSIS_PARITY: runLive ? '1' : '0',
  ...(runLive ? { VARIA_TEST_SQL_SERVER: sqlServer } : {})
}

const result = spawnSync('dotnet', args, {
  stdio: 'inherit',
  env
})

if (result.error) {
  console.error(`Failed to launch dotnet: ${result.error.message}`)
  process.exit(1)
}

if (result.status !== 0) {
  process.exit(result.status ?? 1)
}
