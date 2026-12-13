import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record } from './harness'

// Cross-budget out-of-order comparison (packed pinned baseline on the left, shuffled right in another query budget,
// 2% changed) driven through Varia.Backend.Tests (--result-work-bench --rows 200000 --only diff-baseline-shuffled):
// guards against per-row page-unpack regressions and verifies pin latency and BaselineBudget isolation.
it('measures cross-budget shuffled compare against a packed 200,000-row baseline', () => {
  const output = execFileSync(
    'dotnet',
    ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--result-work-bench', '--rows', '200000', '--only', 'diff-baseline-shuffled', '--runs', '3'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 }
  )
  const lines = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>)
  const pin = lines.find(line => line.id === 'pin-baseline') as { pinMs: number; pages: number; storeChargeDeltaBytes: number; managedHeapDeltaBytes: number } | undefined
  const diff = lines.find(line => line.id === 'diff-baseline-shuffled') as { stagesMs: { total: number; identity: number; matching: number; aligning: number } } | undefined
  const meta = lines.find(line => line.id === 'diff-baseline-shuffled-meta') as { leftPages: number; rightPages: number; lastUnpacks: number; unpacksPerPage: number; baselineStillPacked: boolean; baselineBudgetDeltaBytes: number } | undefined
  expect(pin, 'pin-baseline line').toBeTruthy()
  expect(diff, 'diff-baseline-shuffled line').toBeTruthy()
  expect(meta, 'diff-baseline-shuffled-meta line').toBeTruthy()
  expect(meta!.baselineStillPacked).toBe(true)
  expect(meta!.baselineBudgetDeltaBytes).toBe(0)
  record(
    {
      id: 'node.baselineDiff.shuffledMs',
      value: diff!.stagesMs.total,
      unit: 'ms',
      detail: `median of 3 (identity ${diff!.stagesMs.identity} ms, matching ${diff!.stagesMs.matching} ms, aligning ${diff!.stagesMs.aligning} ms)`
    },
    {
      id: 'node.baselineDiff.unpacksPerPage',
      value: meta!.unpacksPerPage,
      unit: '×',
      detail: `${meta!.lastUnpacks} unpacks across ${meta!.leftPages + meta!.rightPages} pages (${meta!.leftPages} baseline + ${meta!.rightPages} right)`
    },
    {
      id: 'node.baselinePin.ms',
      value: pin!.pinMs,
      unit: 'ms',
      detail: `${pin!.pages} packed pages; store charge +${Math.round(pin!.storeChargeDeltaBytes / 1024)} KiB, heap +${Math.round(pin!.managedHeapDeltaBytes / 1024)} KiB`
    }
  )
})
