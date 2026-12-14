import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

// BigQuery / GoogleSQL formatter (SqlFormatService + BigQueryFormatter + SqlFormatVerifier) driven through
// Varia.Backend.Tests (--bigquery-format-bench) near the 1,000,000-character input cap with full output
// verification and 2nd-pass idempotence checking: guards dense normalize verification throughput, the
// byte-identical 2nd-pass fast path, and O(n) allocation under repeated 120-deep nested function statements.
it('measures BigQuery formatter dense normalize, already-formatted fast path, and repeated 120-deep statements', () => {
  const output = execFileSync(
    'dotnet',
    ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--bigquery-format-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 }
  )
  const measured = new Map(
    output
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Metric)
      .map(metric => [metric.id, metric])
  )
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.bqFormat.denseNormalize1MMs', ...read('node.bqFormat.denseNormalize1MMs') },
    { id: 'node.bqFormat.alreadyFormatted1MMs', ...read('node.bqFormat.alreadyFormatted1MMs') },
    { id: 'node.bqFormat.deepNesting1MMs', ...read('node.bqFormat.deepNesting1MMs') },
    { id: 'node.bqFormat.deepNesting1MAllocatedMb', ...read('node.bqFormat.deepNesting1MAllocatedMb') }
  )
})
