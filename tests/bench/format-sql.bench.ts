import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { BackendSupervisor } from '../../src/main/backend/supervisor'
import type { FormatSqlParams, FormatSqlResult } from '../../src/shared/formatting'
import { defaultSettings } from '../../src/shared/settings/catalog'
import type { QueryDocument } from '../../src/renderer/src/documents'
import { SqlFormattingService } from '../../src/renderer/src/services/sql-formatting'
import { buildRealistic10kFixture, createMountedBenchEditor } from './fixtures/format-10k'
import { median, record, type Metric } from './harness'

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

it('measures backend-inclusive Format on execute at 10,000 lines (real Release sidecar + mounted editor apply)', async () => {
  const dll = resolve('backend/Varia.Backend/bin/Release/net11.0/Varia.Backend.dll')
  if (!existsSync(dll)) throw new Error('Build the Release backend first: npm run check (or npm run backend:test).')

  const supervisor = new BackendSupervisor({ command: 'dotnet', args: [dll], cwd: process.cwd(), packaged: false })
  const ready = new Promise<void>((done, fail) => supervisor.onState(state => {
    if (state.status === 'ready') done()
    else if (state.status === 'failed') fail(new Error(state.message))
  }))
  supervisor.start()
  try {
    await ready
    const fixture = buildRealistic10kFixture()
    expect(fixture.unformatted.length).toBeLessThan(250_000)
    const doc: QueryDocument = { id: 'bench-f5-10k', name: 'BenchF510k.sql', dirty: false, savedVersionId: null, database: 'master' }
    const settings = {
      getSnapshot: () => ({
        revision: 1,
        loaded: true,
        values: { ...defaultSettings, 'textEditor.sqlFormatting.formatOnExecute': true }
      })
    }
    const svc = new SqlFormattingService(
      {
        formatSql: async (req: FormatSqlParams) => {
          const value = await supervisor.request('language.formatSql', req) as FormatSqlResult
          return { ok: true as const, value }
        }
      },
      settings
    )
    await svc.ensureLoaded()

    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const m = createMountedBenchEditor(fixture.unformatted)
      m.editor.setSelections([
        { selectionStartLineNumber: 5_000, selectionStartColumn: 5, positionLineNumber: 5_000, positionColumn: 5 }
      ])
      const t0 = performance.now()
      const status = await svc.maybeFormatOnExecute(doc, m.model, m.editor)
      const elapsed = performance.now() - t0
      expect(status).toBe('applied')
      expect(m.model.getValue().startsWith('-- Batch 0\nSELECT')).toBe(true)
      if (i >= 2) samples.push(elapsed)
    }
    record({
      id: 'node.formatSql.formatOnExecute10kLinesMs',
      value: median(samples),
      unit: 'ms',
      detail: `10,000-line realistic casing-drift script (${fixture.unformatted.length.toLocaleString('en-US')} chars), real Release backend IPC + renderer diff/executeEdits/selection mapping, median of 3 warm runs`
    })
  } finally {
    await supervisor.stop()
  }
})
