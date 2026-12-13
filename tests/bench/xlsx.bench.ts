import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

// Streaming native Excel (.xlsx) export (backend/Varia.Backend/Results/XlsxWriter.cs) driven through the real
// ResultJobs.ExportAsync over an in-memory 300,000 × 10 mixed-type result set inside Varia.Backend.Tests
// (--xlsx-export-bench): guards streaming throughput and near-zero per-cell allocations.
it('measures streaming .xlsx export throughput and per-cell allocations over 300,000 mixed rows', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--xlsx-export-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.xlsxExport.exportMs', ...read('node.xlsxExport.exportMs') },
    { id: 'node.xlsxExport.allocatedBytesPerCell', ...read('node.xlsxExport.allocatedBytesPerCell') }
  )
})
