import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

it('measures Agent history discovery and a fixed running attempt at the history row cap', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
    '--configuration', 'Release', '--', '--agent-history-bench'], { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const metrics = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric)
  expect(metrics).toMatchObject([{ id: 'node.agent.fixedMs', unit: 'ms' }, { id: 'node.agent.discoveryMs', unit: 'ms' }])
  for (const metric of metrics) expect(metric.value).toBeGreaterThan(0)
  record(...metrics)
})
