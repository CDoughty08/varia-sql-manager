// Builds the isolated Windows .NET Framework 4.8 x64 Varia.SsisHost sidecar.
// With --if-windows, exits 0 as a no-op on Linux and macOS so `npm run backend:build` works everywhere.
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const ssisHostProject = 'backend/Varia.SsisHost/Varia.SsisHost.csproj'
export const ssisHostSolution = 'Varia.SsisHost.slnx'

export function ssisHostBuildArgs({ configuration = 'Debug', output, lockedMode = false, solution = false } = {}) {
  const args = ['build', solution ? ssisHostSolution : ssisHostProject, '--configuration', configuration, '--nologo']
  if (lockedMode) args.push('-p:RestoreLockedMode=true')
  if (output) args.push('-o', output)
  return args
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      configuration: { type: 'string', default: 'Debug' },
      output: { type: 'string' },
      'locked-mode': { type: 'boolean', default: false },
      'if-windows': { type: 'boolean', default: false },
      solution: { type: 'boolean', default: false }
    }
  })
  if (process.platform !== 'win32') {
    if (values['if-windows']) process.exit(0)
    console.error('Varia.SsisHost targets .NET Framework 4.8 x64 and can only be built on Windows.')
    process.exit(1)
  }
  const args = ssisHostBuildArgs({
    configuration: values.configuration,
    output: values.output,
    lockedMode: values['locked-mode'],
    solution: values.solution
  })
  const result = spawnSync('dotnet', args, { stdio: 'inherit' })
  if (result.error) {
    console.error(result.error.message)
    process.exit(1)
  }
  process.exit(result.status ?? 1)
}
