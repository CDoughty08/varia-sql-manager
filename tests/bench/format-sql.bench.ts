import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

// T-SQL CST/Doc-IR formatter throughput, allocation, and catalog build benchmarks (backend/Varia.Backend.Tests/TsqlFormatBench.cs):
// formats mixed T-SQL scripts at 1k lines, 10k lines, and near the 1,000,000-character limit with full Pass 1 + verifier +
// 2nd-pass idempotence, plus a cold 8,192-table × 8-column BuildTsqlFormatCatalog measurement.
it('measures T-SQL formatSql at 1k lines, 10k lines, near-limit with allocations, and 8k-table catalog build', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--tsql-format-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.formatSql.1kLinesMs', ...read('node.formatSql.1kLinesMs') },
    { id: 'node.formatSql.10kLinesMs', ...read('node.formatSql.10kLinesMs') },
    { id: 'node.formatSql.nearLimitMs', ...read('node.formatSql.nearLimitMs') },
    { id: 'node.formatSql.nearLimitAllocatedMb', ...read('node.formatSql.nearLimitAllocatedMb') },
    { id: 'node.formatSql.catalogBuild8kMs', ...read('node.formatSql.catalogBuild8kMs') }
  )
})
