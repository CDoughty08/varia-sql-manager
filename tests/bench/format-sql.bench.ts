import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

// T-SQL CST/Doc-IR formatter throughput, allocation, range-formatting, and catalog build benchmarks
// (backend/Varia.Backend.Tests/TsqlFormatBench.cs): formats mixed T-SQL scripts at 1k lines, 10k lines,
// near the 1,000,000-character limit (multi-batch and single-batch with no GO), a 5,000-row UNION ALL seed
// script, ~500 KB single-batch and many-GO range formatting, and cold catalog builds below and above the
// 131,072-column cap.
it('measures T-SQL formatSql across full, single-batch, UNION ALL, range, and catalog workloads', () => {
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
    { id: 'node.formatSql.singleBatchNearLimitMs', ...read('node.formatSql.singleBatchNearLimitMs') },
    { id: 'node.formatSql.denseNearLimitMs', ...read('node.formatSql.denseNearLimitMs') },
    { id: 'node.formatSql.aliasInsertionNearLimitMs', ...read('node.formatSql.aliasInsertionNearLimitMs') },
    { id: 'node.formatSql.nearLimitPeakWorkingSetMb', ...read('node.formatSql.nearLimitPeakWorkingSetMb') },
    { id: 'node.formatSql.unionAll5kAllocatedMb', ...read('node.formatSql.unionAll5kAllocatedMb') },
    { id: 'node.formatSql.nestedSubqueryDepthMs', ...read('node.formatSql.nestedSubqueryDepthMs') },
    { id: 'node.formatSql.binaryChain40kMs', ...read('node.formatSql.binaryChain40kMs') },
    { id: 'node.formatSql.binaryChain40kAllocatedMb', ...read('node.formatSql.binaryChain40kAllocatedMb') },
    { id: 'node.formatSql.parenAndChain127Ms', ...read('node.formatSql.parenAndChain127Ms') },
    { id: 'node.formatSql.range500kSingleBatchMs', ...read('node.formatSql.range500kSingleBatchMs') },
    { id: 'node.formatSql.range500kNoSemiMs', ...read('node.formatSql.range500kNoSemiMs') },
    { id: 'node.formatSql.range500kInProcMs', ...read('node.formatSql.range500kInProcMs') },
    { id: 'node.formatSql.range500kManyGoMs', ...read('node.formatSql.range500kManyGoMs') },
    { id: 'node.formatSql.catalogBuild8kMs', ...read('node.formatSql.catalogBuild8kMs') },
    { id: 'node.formatSql.catalogBuildOverCapMs', ...read('node.formatSql.catalogBuildOverCapMs') }
  )
})
