import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { QueryHistoryKeyStore, queryHistoryKeyFile } from '../../src/main/query-history-key'
import { QueryHistoryStore } from '../../src/main/query-history-store'
import { testCipher } from '../../src/main/secret-cipher'
import { queryHistoryLimits, redactCredentialDdl } from '../../src/shared/query-history'
import { median, percentile, record } from './harness'

function buildTwoKbSql(index: number): string {
  const header = `-- Query #${index}\nSELECT TOP (100) o.OrderId, o.CustomerId, o.TotalAmount\nFROM dbo.Orders o\nWHERE o.Region = 'Region_${index % 25}'\n`
  const pad = "  AND o.Note <> 'padding_segment_alpha_beta_gamma_delta_epsilon'\n"
  const repeats = Math.max(1, Math.floor((2_048 - header.length - 32) / pad.length))
  return `${header}${pad.repeat(repeats)}ORDER BY o.OrderId DESC; -- end_${index}`
}

it('measures credential DDL redaction at 1M chars and 20,000 unterminated sp_password lines', () => {
  // 1M-char mixed script (queries + credential DDL)
  const chunk = "SELECT a, b, c FROM dbo.TableName WHERE Status = 'Active' AND TenantId = 42;\nCREATE LOGIN [u] WITH PASSWORD = 'SecretValue123!';\n"
  const repeats = Math.floor(queryHistoryLimits.maxSqlChars / chunk.length)
  const oneMillionScript = chunk.repeat(repeats).slice(0, queryHistoryLimits.maxSqlChars)

  const oneMSamples: number[] = []
  for (let i = 0; i < 6; i++) {
    const start = performance.now()
    const res = redactCredentialDdl(oneMillionScript, 'sqlserver')
    const elapsed = performance.now() - start
    expect(res.redacted).toBe(true)
    expect(res.sqlText).not.toContain('SecretValue123!')
    if (i >= 1) oneMSamples.push(elapsed)
  }
  record({
    id: 'node.queryHistory.redact1MMs',
    value: median(oneMSamples),
    unit: 'ms',
    detail: '1,000,000-char mixed SQL + credential DDL script, median of 5 warm runs'
  })

  // 20,000 unterminated `EXEC sp_password NULL, 'pwN', 'uN'` lines (~838K chars)
  const lines: string[] = []
  for (let i = 0; i < 20_000; i++) {
    lines.push(`EXEC sp_password NULL, 'pw${i}', 'u${i}'`)
  }
  lines.push("SELECT 'keep_safe' AS ok")
  const unterminatedScript = lines.join('\n')

  const procSamples: number[] = []
  for (let i = 0; i < 6; i++) {
    const start = performance.now()
    const res = redactCredentialDdl(unterminatedScript, 'sqlserver')
    const elapsed = performance.now() - start
    expect(res.redacted).toBe(true)
    expect(res.sqlText).not.toContain("'pw19999'")
    expect(res.sqlText).toContain("SELECT 'keep_safe' AS ok")
    if (i >= 1) procSamples.push(elapsed)
  }
  record({
    id: 'node.queryHistory.redactUnterminated20kMs',
    value: median(procSamples),
    unit: 'ms',
    detail: '20,000 unterminated EXEC sp_password lines (~838K chars), median of 5 warm runs'
  })
})

it('measures encrypted QueryHistoryStore record() and search at 1,000 and 5,000 entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'varia-qh-bench-'))
  try {
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    let clock = 1_700_000_000_000
    const store = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1_000),
      maxEntries: queryHistoryLimits.maxEntries,
      maxPayloadBytes: 64 * 1024 * 1024
    })

    // Seed 1,000 × ~2 KiB entries
    for (let i = 0; i < 1_000; i++) {
      await store.record({
        sqlText: buildTwoKbSql(i),
        dialect: 'sqlserver',
        server: `SQL-BENCH-${i % 4}`,
        database: 'BenchDB',
        status: 'succeeded',
        durationMs: 12,
        rowCount: 100
      })
    }

    // Measure 30 record() calls at 1,000 entries
    const rec1000Samples: number[] = []
    for (let i = 1_000; i < 1_030; i++) {
      const start = performance.now()
      const entry = await store.record({
        sqlText: buildTwoKbSql(i),
        dialect: 'sqlserver',
        server: 'SQL-BENCH-0',
        database: 'BenchDB',
        status: 'succeeded',
        durationMs: 12,
        rowCount: 100
      })
      rec1000Samples.push(performance.now() - start)
      expect(entry).not.toBeNull()
    }
    record({
      id: 'node.queryHistory.recordAt1000P50Ms',
      value: percentile(rec1000Samples, 50),
      unit: 'ms',
      detail: '30 encrypted record() calls at 1,000 entries (2 KiB SQL), p50'
    })

    // Flush and reopen a cold store to measure cold vs warm search miss over 1,000+ entries
    await store.flush()
    const coldStore = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      maxEntries: queryHistoryLimits.maxEntries,
      maxPayloadBytes: 64 * 1024 * 1024
    })
    await coldStore.status()
    const coldSearchStart = performance.now()
    const coldRes = await coldStore.list({ search: 'zzz_nonexistent_needle_1000' })
    const coldSearchMs = performance.now() - coldSearchStart
    expect(coldRes.entries).toHaveLength(0)
    record({
      id: 'node.queryHistory.search1000ColdMs',
      value: coldSearchMs,
      unit: 'ms',
      detail: 'Cold full-text search miss across 1,030 × 2 KiB encrypted entries'
    })

    const warm1000Samples: number[] = []
    for (let i = 0; i < 6; i++) {
      const start = performance.now()
      const res = await coldStore.list({ search: `zzz_nonexistent_warm_${i}` })
      const elapsed = performance.now() - start
      expect(res.entries).toHaveLength(0)
      if (i >= 1) warm1000Samples.push(elapsed)
    }
    record({
      id: 'node.queryHistory.search1000WarmMs',
      value: median(warm1000Samples),
      unit: 'ms',
      detail: 'Warm cached full-text search miss across 1,030 × 2 KiB entries, median of 5'
    })
    await coldStore.dispose()

    // Fill from 1,030 to 5,000 entries on the primary store
    for (let i = 1_030; i < 5_000; i++) {
      await store.record({
        sqlText: buildTwoKbSql(i),
        dialect: 'sqlserver',
        server: `SQL-BENCH-${i % 4}`,
        database: 'BenchDB',
        status: 'succeeded',
        durationMs: 12,
        rowCount: 100
      })
    }

    // Measure 30 record() calls at full 5,000-entry ring buffer (including eviction)
    const rec5000Samples: number[] = []
    for (let i = 5_000; i < 5_030; i++) {
      const start = performance.now()
      const entry = await store.record({
        sqlText: buildTwoKbSql(i),
        dialect: 'sqlserver',
        server: 'SQL-BENCH-0',
        database: 'BenchDB',
        status: 'succeeded',
        durationMs: 12,
        rowCount: 100
      })
      rec5000Samples.push(performance.now() - start)
      expect(entry).not.toBeNull()
    }
    record({
      id: 'node.queryHistory.recordAt5000P50Ms',
      value: percentile(rec5000Samples, 50),
      unit: 'ms',
      detail: '30 encrypted record() calls at 5,000-entry ring cap (2 KiB SQL + eviction), p50'
    })

    // Warm search miss across all 5,000 × 2 KiB entries
    const warm5000Samples: number[] = []
    for (let i = 0; i < 6; i++) {
      const start = performance.now()
      const res = await store.list({ search: `zzz_nonexistent_5k_${i}` })
      const elapsed = performance.now() - start
      expect(res.entries).toHaveLength(0)
      if (i >= 1) warm5000Samples.push(elapsed)
    }
    record({
      id: 'node.queryHistory.search5000WarmMs',
      value: median(warm5000Samples),
      unit: 'ms',
      detail: 'Warm cached full-text search miss across 5,000 × 2 KiB entries, median of 5'
    })

    await store.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
