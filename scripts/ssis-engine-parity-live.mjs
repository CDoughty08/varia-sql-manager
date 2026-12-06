// Opt-in differential parity runner: Varia.Ssis.Engine (.NET) vs. live Windows DTExec (15.0 / 16.0 / 17.0).
// Always runs deterministic offline self-parity fixtures; runs full live SQL Server + DTExec differential
// parity when VARIA_TEST_SSIS_PARITY=1 (default when invoking this script on Windows unless --offline-only
// or VARIA_TEST_SSIS_PARITY=0|false|no is passed).
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    configuration: { type: 'string', default: 'Release' },
    'no-build': { type: 'boolean', default: false },
    'offline-only': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false }
  }
})

if (values.help) {
  console.log(`Usage: node scripts/ssis-engine-parity-live.mjs [options]

Runs Varia.Ssis.Engine offline self-parity fixtures and (on Windows with SQL Server + DTExec)
live differential parity against Windows DTExec 15.0/16.0/17.0.

Options:
  --configuration <Debug|Release>  Build configuration (default: Release)
  --no-build                       Pass --no-build to dotnet run
  --offline-only                   Run only offline self-parity fixtures (skip live DTExec)
  -h, --help                       Show this help text

Environment variables:
  VARIA_TEST_SSIS_PARITY           Set to 0, false, or no to opt out of live DTExec parity
  VARIA_TEST_SQL_SERVER            SQL Server instance (default: localhost)
  VARIA_TEST_SQL_USER / PASSWORD   Optional SQL authentication credentials
  VARIA_TEST_DTEXEC_PATH           Optional fully qualified path to local DTExec.exe`)
  process.exit(0)
}

const config = values.configuration
if (config !== 'Debug' && config !== 'Release') {
  console.error(`Invalid --configuration '${config}'. Expected 'Debug' or 'Release'.`)
  process.exit(1)
}

const isWindows = process.platform === 'win32'
const explicitParityRaw = process.env.VARIA_TEST_SSIS_PARITY?.trim().toLowerCase()
const parityOptedOut = explicitParityRaw === '0' || explicitParityRaw === 'false' || explicitParityRaw === 'no'
const runLive = !values['offline-only'] && isWindows && !parityOptedOut
const sqlServer = process.env.VARIA_TEST_SQL_SERVER?.trim() || 'localhost'

if (values['offline-only']) {
  console.log('==> Running Varia.Ssis.Engine offline self-parity fixtures (--offline-only)...')
} else if (!isWindows) {
  console.log(`==> Non-Windows host (${process.platform}): running offline self-parity fixtures (live DTExec parity requires Windows).`)
} else if (parityOptedOut) {
  console.log(`==> VARIA_TEST_SSIS_PARITY=${process.env.VARIA_TEST_SSIS_PARITY}: running offline self-parity fixtures only.`)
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
