import { describe, expect, it, vi } from 'vitest'
import {
  BIGQUERY_PARAMETER_SCALAR_TYPES,
  bigQueryParameterLimits,
  bigQueryQueryParametersSchema,
  validateBigQueryParameter,
  validateBigQueryScalarValue,
  type BigQueryQueryParameter
} from '../src/shared/bigquery/parameters'
import { extractGoogleSqlParameters, MIXED_PARAMETER_MODE_ERROR } from '../src/shared/googlesql/parameters'
import {
  analyzeBigQueryCostHygiene,
  parseClusteringColumns,
  parsePartitionColumn
} from '../src/shared/googlesql/cost-hygiene'
import { optionsAllow } from '../src/shared/ipc/methods'
import { requestSchemas } from '../src/main/validation'
import type { IndexLookup } from '../src/shared/completion/model'
import type { LanguageLookupAnswer, LanguageLookupObject, LanguageLookupPath } from '../src/shared/language-lookup'
import { BigQuerySpendService, formatTodaySpendLabel } from '../src/renderer/src/bigquery/BigQuerySpendService'
import { BigQueryParameterService, positionalOffsetBefore } from '../src/renderer/src/bigquery/BigQueryParameterService'
import { BigQueryCostHygieneService } from '../src/renderer/src/bigquery/BigQueryCostHygieneService'
import { BigQueryCostService, costOptOut } from '../src/renderer/src/services/bigquery-cost'
import { defaultSettings } from '../src/shared/settings/catalog'

const MiB = 1024 * 1024
const GiB = 1024 * MiB

function makeLookup(tables: Record<string, { object: LanguageLookupObject; columns: string[] }>): IndexLookup {
  return async (requests: readonly LanguageLookupPath[]): Promise<LanguageLookupAnswer[]> => {
    return requests.map(req => {
      const key = req.path.join('.').toLowerCase()
      const hit = tables[key]
      if (!hit) {
        return { state: 'absent', path: [...req.path], items: [], truncated: false }
      }
      return {
        state: 'ready',
        path: [...req.path],
        object: hit.object,
        items: hit.columns.map(name => ({ name, kind: 'bqColumn', type: 'STRING', nullable: true })),
        truncated: false
      }
    })
  }
}

describe('BigQuery @param & ? query parameter extraction (Section 6.2)', () => {
  it('extracts undeclared @named_param values in order and deduplicates case-insensitively', () => {
    const res = extractGoogleSqlParameters(`
      SELECT * FROM analytics.orders
      WHERE region = @region AND amount > @min_amount AND backup_region = @REGION
    `)
    expect(res.mode).toBe('named')
    expect(res.error).toBeUndefined()
    expect(res.named.map(p => p.name)).toEqual(['region', 'min_amount'])
    expect(res.named[0].spans).toHaveLength(2)
    expect(res.positional).toEqual([])
  })

  it('strictly ignores @@system_var, DECLARE variables, strings, comments, backticks, and legacy snapshot decorators', () => {
    const sql = `
      DECLARE cutoff DATE DEFAULT CURRENT_DATE();
      DECLARE a, b INT64;
      -- @in_line_comment and ?
      # @in_hash_comment and ?
      /* @in_block_comment and ? */
      SELECT
        @@dataset_project_id,
        @@script.job_id,
        '@in_single_string ?',
        "@in_double_string ?",
        '''@in_triple_string ?''',
        \`col@backtick?\`,
        @cutoff,
        @a,
        @b,
        @real_param
      FROM analytics.events@1700000000000
      JOIN analytics.events@-3600000 ON TRUE
      JOIN analytics.events@snapshot_v1 ON TRUE
      JOIN \`my-proj.analytics.events\`@yesterday ON TRUE
      WHERE status = @status AND id = @real_param
    `
    const res = extractGoogleSqlParameters(sql)
    expect(res.mode).toBe('named')
    expect(res.declaredVariables).toEqual(expect.arrayContaining(['cutoff', 'a', 'b']))
    expect(res.named.map(p => p.name)).toEqual(['real_param', 'status'])
    expect(res.positional).toEqual([])
  })

  it('extracts positional ? parameters in order and ignores ? in strings/comments', () => {
    const res = extractGoogleSqlParameters(`
      -- ignore ?
      SELECT '?' AS q, * FROM analytics.orders WHERE region = ? AND total >= ?
    `)
    expect(res.mode).toBe('positional')
    expect(res.error).toBeUndefined()
    expect(res.positional.map(p => p.label)).toEqual(['?1', '?2'])
    expect(res.named).toEqual([])
  })

  it('explicitly detects and blocks mixed NAMED (@p) and POSITIONAL (?) modes', () => {
    const res = extractGoogleSqlParameters('SELECT * FROM analytics.orders WHERE region = @region AND id = ?')
    expect(res.mode).toBe('mixed')
    expect(res.error).toBe(MIXED_PARAMETER_MODE_ERROR)
    expect(res.named.map(p => p.name)).toEqual(['region'])
    expect(res.positional).toHaveLength(1)
  })
})

describe('BigQuery parameter schema, ARRAY<T>, NULL, validation & provider boundary', () => {
  it('validates all 12 scalar types, ARRAY<T>, and NULL bindings', () => {
    const allScalars: BigQueryQueryParameter[] = [
      { name: 's', type: 'STRING', value: 'hello' },
      { name: 'i', type: 'INT64', value: '42' },
      { name: 'f', type: 'FLOAT64', value: '3.14' },
      { name: 'n', type: 'NUMERIC', value: '12.34' },
      { name: 'bn', type: 'BIGNUMERIC', value: '999999999999999999.5' },
      { name: 'b', type: 'BOOL', value: 'true' },
      { name: 'd', type: 'DATE', value: '2026-05-01' },
      { name: 'dt', type: 'DATETIME', value: '2026-05-01 12:30:00' },
      { name: 't', type: 'TIME', value: '12:30:00.5' },
      { name: 'ts', type: 'TIMESTAMP', value: '2026-05-01T12:30:00Z' },
      { name: 'by', type: 'BYTES', value: 'SGVsbG8=' },
      { name: 'j', type: 'JSON', value: '{"k":1}' }
    ]
    expect(BIGQUERY_PARAMETER_SCALAR_TYPES).toHaveLength(12)
    expect(bigQueryQueryParametersSchema.safeParse(allScalars).success).toBe(true)
    for (const param of allScalars) {
      expect(validateBigQueryParameter(param)).toBeUndefined()
    }

    const arrayAndNull: BigQueryQueryParameter[] = [
      { name: 'ids', type: 'INT64', isArray: true, arrayValues: ['1', '2', '3'] },
      { name: 'opt', type: 'DATE', isNull: true },
      { name: 'opt_arr', type: 'STRING', isArray: true, isNull: true }
    ]
    expect(bigQueryQueryParametersSchema.safeParse(arrayAndNull).success).toBe(true)
    expect(validateBigQueryParameter(arrayAndNull[0])).toBeUndefined()
    expect(validateBigQueryParameter(arrayAndNull[1])).toBeUndefined()

    // Invalid scalar / array element checks
    expect(validateBigQueryScalarValue('INT64', 'not_int')).toBeDefined()
    expect(validateBigQueryScalarValue('DATE', '2026-02-30')).toBeDefined()
    expect(validateBigQueryScalarValue('JSON', '{broken')).toBeDefined()
    expect(validateBigQueryParameter({ name: 'bad_arr', type: 'INT64', isArray: true, arrayValues: ['1', 'abc'] })).toContain('Item 2')
  })

  it('rejects mixed NAMED + POSITIONAL, duplicate names, and oversized payloads in Zod validation', () => {
    const mixed = bigQueryQueryParametersSchema.safeParse([
      { name: 'a', type: 'STRING', value: 'x' },
      { type: 'INT64', value: '1' }
    ])
    expect(mixed.success).toBe(false)

    const dup = bigQueryQueryParametersSchema.safeParse([
      { name: 'Region', type: 'STRING', value: 'us' },
      { name: 'region', type: 'STRING', value: 'eu' }
    ])
    expect(dup.success).toBe(false)

    const tooMany = bigQueryQueryParametersSchema.safeParse(
      Array.from({ length: bigQueryParameterLimits.maxCount + 1 }, (_, i) => ({ name: `p${i}`, type: 'INT64', value: '1' }))
    )
    expect(tooMany.success).toBe(false)
  })

  it('rejects parameters on SQL Server in optionsAllow while allowing them on BigQuery', () => {
    const payload = {
      connectionId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      queryId: '33333333-3333-4333-8333-333333333333',
      sql: 'SELECT @p',
      maxRows: 100,
      timeoutSeconds: 30,
      parameters: [{ name: 'p', type: 'STRING' as const, value: 'ok' }]
    }
    expect(requestSchemas['query.execute'].safeParse(payload).success).toBe(true)
    expect(optionsAllow('query.execute', 'bigquery', payload)).toBe(true)
    expect(optionsAllow('query.execute', 'sqlserver', payload)).toBe(false)
  })

  it('keeps parameter values strictly session-only in memory and clears them when a tab closes', () => {
    let sqlText = 'SELECT * FROM t WHERE region = @region AND ids IN UNNEST(@ids)'
    let onChange: (() => void) | undefined
    const model = {
      getValue: () => sqlText,
      isDisposed: () => false,
      onDidChangeContent: (cb: () => void) => { onChange = cb; return { dispose: () => { onChange = undefined } } }
    }
    let docs: Array<{ id: string; title: string; database: string; provider: 'bigquery' }> = [
      { id: 'tab-1', title: 'Query 1', database: 'analytics', provider: 'bigquery' }
    ]
    const docListeners = new Set<() => void>()
    const service = new BigQueryParameterService({
      get: id => docs.find(d => d.id === id) as never,
      getModel: id => (id === 'tab-1' ? model : undefined) as never,
      getSnapshot: () => ({ documents: docs, activeId: docs[0]?.id, busy: false }) as never,
      subscribe: cb => { docListeners.add(cb); return () => docListeners.delete(cb) }
    })

    service.updateBinding('tab-1', 'named:region', { type: 'STRING', value: 'secret-token-value' })
    service.updateBinding('tab-1', 'named:ids', { type: 'INT64', isArray: true, arrayValues: ['101', '202'] })
    const built = service.buildForSql('tab-1', sqlText)
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.parameters).toEqual([
        { name: 'region', type: 'STRING', value: 'secret-token-value' },
        { name: 'ids', type: 'INT64', isArray: true, arrayValues: ['101', '202'] }
      ])
    }
    // Document metadata object itself contains no parameter values (never leaks into Hot Exit / AutoRecover).
    expect(JSON.stringify(docs)).not.toContain('secret-token-value')

    // Mixed mode in SQL blocks payload building.
    sqlText = 'SELECT @region, ?'
    onChange?.()
    expect(service.buildForSql('tab-1', sqlText).ok).toBe(false)

    // Closing tab wipes all in-memory bindings.
    docs = []
    for (const cb of docListeners) cb()
    expect(service.stateFor('tab-1')).toBeUndefined()
    service.dispose()
  })
})

describe('BigQuery free Cost-Hygiene analyzer (Section 6.3)', () => {
  const wideColumns = Array.from({ length: 18 }, (_, i) => (i === 0 ? 'event_date' : i === 1 ? 'tenant_id' : i === 2 ? 'region' : i === 3 ? 'payload' : `col_${i}`))

  const lookup = makeLookup({
    'proj.analytics.events': {
      object: {
        name: 'events',
        kind: 'bqTable',
        detailed: true,
        bytes: 200 * MiB,
        partitioning: 'DAY on event_date',
        clustering: 'tenant_id, region, col_4',
        requirePartitionFilter: true
      },
      columns: [...wideColumns, 'payload.user_id', 'payload.device']
    },
    'proj.analytics.big_part': {
      object: {
        name: 'big_part',
        kind: 'bqTable',
        detailed: true,
        bytes: 150 * MiB,
        partitioning: 'DAY on _PARTITIONTIME'
      },
      columns: ['id', 'amount']
    },
    'proj.analytics.small_table': {
      object: {
        name: 'small_table',
        kind: 'bqTable',
        detailed: true,
        bytes: 5 * MiB,
        partitioning: 'DAY on created_date',
        clustering: 'tenant_id, region'
      },
      columns: wideColumns
    }
  })

  it('parses partitioning and clustering strings accurately', () => {
    expect(parsePartitionColumn('DAY on event_date')).toBe('event_date')
    expect(parsePartitionColumn('DAY on _PARTITIONTIME')).toBe('_PARTITIONTIME')
    expect(parsePartitionColumn('integer range on customer_id')).toBe('customer_id')
    expect(parseClusteringColumns('tenant_id, region, event_ts')).toEqual(['tenant_id', 'region', 'event_ts'])
  })

  it('emits unfiltered-partition, select-star-wide, and clustering-prefix hints for unhygienic query', async () => {
    const sql = 'SELECT * FROM analytics.events e WHERE e.region = "US"'
    const hints = await analyzeBigQueryCostHygiene(sql, { project: 'proj', dataset: 'analytics' }, lookup)
    expect(hints.map(h => h.code)).toEqual(expect.arrayContaining(['unfiltered-partition', 'select-star-wide', 'clustering-prefix']))
    const partHint = hints.find(h => h.code === 'unfiltered-partition')!
    expect(partHint.severity).toBe('info')
    expect(partHint.message).toContain('requires a partition filter')
    const starHint = hints.find(h => h.code === 'select-star-wide')!
    expect(starHint.starLabel).toBe('*')
    const clusterHint = hints.find(h => h.code === 'clustering-prefix')!
    expect(clusterHint.column).toBe('region')
    expect(clusterHint.leadingColumn).toBe('tenant_id')
  })

  it('clears hints when partition column and leading clustering column are filtered and avoids SELECT *', async () => {
    const sql = 'SELECT event_date, tenant_id, region FROM analytics.events e WHERE e.event_date >= "2026-01-01" AND e.tenant_id = "t1" AND e.region = "US"'
    const hints = await analyzeBigQueryCostHygiene(sql, { project: 'proj', dataset: 'analytics' }, lookup)
    expect(hints).toEqual([])
  })

  it('accepts _PARTITIONDATE for ingestion-time _PARTITIONTIME partitioned tables', async () => {
    const unfiltered = await analyzeBigQueryCostHygiene('SELECT id FROM analytics.big_part', { project: 'proj', dataset: 'analytics' }, lookup)
    expect(unfiltered.map(h => h.code)).toEqual(['unfiltered-partition'])

    const filtered = await analyzeBigQueryCostHygiene('SELECT id FROM analytics.big_part WHERE _PARTITIONDATE = "2026-01-01"', { project: 'proj', dataset: 'analytics' }, lookup)
    expect(filtered).toEqual([])
  })

  it('skips struct wildcards (payload.*) and small tables below byte thresholds', async () => {
    const structSql = 'SELECT payload.* FROM analytics.events WHERE event_date = "2026-01-01"'
    const structHints = await analyzeBigQueryCostHygiene(structSql, { project: 'proj', dataset: 'analytics' }, lookup)
    expect(structHints.some(h => h.code === 'select-star-wide')).toBe(false)

    const smallSql = 'SELECT * FROM analytics.small_table WHERE tenant_id = "t1"'
    const smallHints = await analyzeBigQueryCostHygiene(smallSql, { project: 'proj', dataset: 'analytics' }, lookup)
    expect(smallHints).toEqual([])
  })
})

describe('Today\'s BigQuery Spend Counter (Section 6.3)', () => {
  it('accumulates ONLY top-level jobs (parentJobId == null), deduplicates by (connectionId, jobId), honors Bytes only, and supports Reset Today', () => {
    let clock = new Date(2026, 11, 14, 10, 0, 0).getTime()
    const spend = new BigQuerySpendService({ now: () => clock })

    // Top-level query 1: 10 GiB billed
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_top_1',
      statementType: 'SELECT',
      bytesBilled: 10 * GiB,
      completedAt: clock
    })).toBe(true)

    // Multi-statement SCRIPT parent job: 14.6 GiB billed
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_script_parent',
      statementType: 'SCRIPT',
      bytesBilled: Math.round(14.6 * GiB),
      parentJobId: null,
      completedAt: clock + 1000
    })).toBe(true)

    // Script child jobs MUST NOT be double-counted!
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'script_child_1',
      statementType: 'SELECT',
      bytesBilled: 10 * GiB,
      parentJobId: 'varia_script_parent',
      completedAt: clock + 500
    })).toBe(false)
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'script_child_2',
      statementType: 'SELECT',
      bytesBilled: Math.round(4.6 * GiB),
      parentJobId: 'varia_script_parent',
      completedAt: clock + 800
    })).toBe(false)

    // Duplicate delivery of (conn-1, varia_top_1) MUST NOT double-count!
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_top_1',
      statementType: 'SELECT',
      bytesBilled: 10 * GiB,
      completedAt: clock
    })).toBe(false)

    // Cache hit contributes 0 B billed
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_cached',
      statementType: 'SELECT',
      bytesProcessed: 5 * GiB,
      bytesBilled: 0,
      cacheHit: true,
      completedAt: clock + 2000
    })).toBe(true)

    const snap = spend.getSnapshot()
    expect(snap.jobCount).toBe(3)
    expect(snap.totalBytesBilled).toBe(10 * GiB + Math.round(14.6 * GiB))
    expect(formatTodaySpendLabel(snap.totalBytesBilled, true)).toBe('Today: 24.60 GiB · ~$0.15')
    expect(formatTodaySpendLabel(snap.totalBytesBilled, false)).toBe('Today: 24.60 GiB')

    // Reset Today clears counter and prevents re-adding already-seen jobs today
    spend.resetToday()
    expect(spend.getSnapshot().totalBytesBilled).toBe(0)
    expect(spend.getSnapshot().jobCount).toBe(0)
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_top_1',
      bytesBilled: 10 * GiB,
      completedAt: clock + 3000
    })).toBe(false)

    // Local midnight rollover starts a fresh day
    clock = new Date(2026, 11, 15, 0, 5, 0).getTime()
    expect(spend.recordJob({
      connectionId: 'conn-1',
      project: 'proj-a',
      jobId: 'varia_next_day',
      bytesBilled: 2 * GiB,
      completedAt: clock
    })).toBe(true)
    expect(spend.getSnapshot().dayKey).toBe('2026-12-15')
    expect(spend.getSnapshot().totalBytesBilled).toBe(2 * GiB)
    spend.dispose()
  })

  it('listens to EventBus query.finished events automatically', () => {
    const listeners = new Set<(e: unknown) => void>()
    const spend = new BigQuerySpendService({
      events: {
        subscribe: cb => {
          listeners.add(cb as (e: unknown) => void)
          return { dispose: () => { listeners.delete(cb as (e: unknown) => void) } }
        }
      },
      connectionForTab: vi.fn(() => 'conn-bq')
    })

    for (const cb of listeners) {
      cb({
        type: 'query.finished',
        tabId: 'tab-1',
        queryId: 'q-1',
        summary: {
          job: {
            project: 'proj-x',
            jobId: 'varia_ev_1',
            statementType: 'SELECT',
            bytesProcessed: 2 * GiB,
            bytesBilled: 2 * GiB,
            cacheHit: false
          }
        }
      })
    }
    expect(spend.getSnapshot().totalBytesBilled).toBe(2 * GiB)
    expect(spend.getSnapshot().jobCount).toBe(1)
    spend.dispose()
  })

  it('H2: ignores detached/superseded/stub events so re-attach records real spend, and never falls back to bytesProcessed', () => {
    const listeners = new Set<(e: unknown) => void>()
    const nowMs = new Date(2026, 11, 14, 14, 0, 0).getTime()
    const spend = new BigQuerySpendService({
      now: () => nowMs,
      enableTimers: false,
      events: {
        subscribe: cb => {
          listeners.add(cb as (e: unknown) => void)
          return { dispose: () => { listeners.delete(cb as (e: unknown) => void) } }
        }
      },
      connectionForTab: () => 'conn-bq'
    })

    const emit = (summary: Record<string, unknown>) => {
      for (const cb of listeners) cb({ type: 'query.finished', tabId: 'tab-1', queryId: 'q-1', summary })
    }

    // 1. Detached job with stub JobSummary must NOT poison dedup with 0 B
    emit({ status: 'detached', job: { project: 'proj-x', jobId: 'job_reattach' } })
    expect(spend.getSnapshot().jobCount).toBe(0)
    expect(spend.getSnapshot().totalBytesBilled).toBe(0)

    // 2. Superseded summary also ignored
    emit({ status: 'superseded', job: { project: 'proj-x', jobId: 'job_reattach', bytesBilled: 5 * GiB, endedAt: nowMs } })
    expect(spend.getSnapshot().jobCount).toBe(0)

    // 3. Completed stub lacking endedAt, bytesBilled, and cacheHit also ignored
    emit({ status: 'completed', job: { project: 'proj-x', jobId: 'job_reattach' } })
    expect(spend.getSnapshot().jobCount).toBe(0)

    // 4. Later re-attached terminal completion records the real billed bytes!
    emit({ status: 'completed', job: { project: 'proj-x', jobId: 'job_reattach', bytesProcessed: 12 * GiB, bytesBilled: 12 * GiB, cacheHit: false, endedAt: nowMs } })
    expect(spend.getSnapshot().jobCount).toBe(1)
    expect(spend.getSnapshot().totalBytesBilled).toBe(12 * GiB)

    // 5. Failed/unbilled job with bytesProcessed > 0 and bytesBilled === undefined must record 0 B (NEVER bytesProcessed!)
    emit({ status: 'failed', job: { project: 'proj-x', jobId: 'job_failed_unbilled', bytesProcessed: 50 * GiB, endedAt: nowMs + 1000 } })
    expect(spend.getSnapshot().jobCount).toBe(2)
    expect(spend.getSnapshot().totalBytesBilled).toBe(12 * GiB)

    spend.dispose()
  })

  it('M5: caps recentJobs at 25 while preserving O(1) running totals across >25 jobs', () => {
    const nowMs = new Date(2026, 11, 14, 15, 0, 0).getTime()
    const spend = new BigQuerySpendService({ now: () => nowMs, enableTimers: false })
    for (let i = 0; i < 40; i++) {
      spend.recordJob({
        connectionId: 'conn-1',
        project: 'proj-a',
        jobId: `job_${String(i).padStart(3, '0')}`,
        bytesBilled: MiB,
        completedAt: nowMs + i * 1000
      })
    }
    const snap = spend.getSnapshot()
    expect(snap.jobCount).toBe(40)
    expect(snap.totalBytesBilled).toBe(40 * MiB)
    expect(snap.recentJobs).toHaveLength(25)
    expect(snap.recentJobs[0].jobId).toBe('job_039')
    expect(snap.recentJobs[24].jobId).toBe('job_015')
    spend.dispose()
  })
})

describe('Round 1 adversarial review regression tests', () => {
  it('L4: validates DATE years 0001-0099 accurately and rejects hex literals in FLOAT64', () => {
    expect(validateBigQueryScalarValue('DATE', '0001-01-01')).toBeUndefined()
    expect(validateBigQueryScalarValue('DATE', '0004-02-29')).toBeUndefined()
    expect(validateBigQueryScalarValue('DATE', '0005-02-29')).toBeDefined()
    expect(validateBigQueryScalarValue('DATE', '0099-12-31')).toBeUndefined()
    expect(validateBigQueryScalarValue('FLOAT64', '0x10')).toBeDefined()
    expect(validateBigQueryScalarValue('FLOAT64', '0b101')).toBeDefined()
    expect(validateBigQueryScalarValue('FLOAT64', '0o77')).toBeDefined()
    expect(validateBigQueryScalarValue('FLOAT64', '1.5e-3')).toBeUndefined()
    expect(validateBigQueryScalarValue('FLOAT64', '-Infinity')).toBeUndefined()
  })

  it('M4: only treats statement-initial DECLARE as script variable declarations', () => {
    const res = extractGoogleSqlParameters('SELECT 1 AS declare FROM t WHERE x = @from')
    expect(res.declaredVariables).toEqual([])
    expect(res.mode).toBe('named')
    expect(res.named.map(p => p.name)).toEqual(['from'])

    const inBegin = extractGoogleSqlParameters('BEGIN DECLARE x INT64; SELECT @x, @y; END')
    expect(inBegin.declaredVariables).toEqual(['x'])
    expect(inBegin.named.map(p => p.name)).toEqual(['y'])
  })

  it('H1 & M1 & M4: maps Statement 2 positional ? to pos:1, clears bindings on connection switch/disconnect, and enforces renderer bounds', () => {
    const fullSql = 'SELECT ? AS first_val;\nSELECT ? AS second_val;'
    expect(positionalOffsetBefore(fullSql, 2, 1)).toBe(1)

    let currentConn: string | undefined = 'conn-dev'
    const docListeners = new Set<() => void>()
    const model = {
      getValue: () => fullSql,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: (id: string) => (id === 'tab-1' ? { id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' } : undefined) as never,
      getModel: (id: string) => (id === 'tab-1' ? model : undefined) as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' }] }) as never,
      subscribe: (cb: () => void) => { docListeners.add(cb); return () => { docListeners.delete(cb) } }
    }
    const params = new BigQueryParameterService(docs)
    params.updateBinding('tab-1', 'pos:0', { type: 'STRING', value: 'secret-first' })
    params.updateBinding('tab-1', 'pos:1', { type: 'INT64', value: '777' })

    // H1: Statement 2 via lineMap maps its `?` to pos:1 ('777'), NOT pos:0 ('secret-first')!
    const stmt2ByLineMap = params.buildForSql('tab-1', 'SELECT ? AS second_val;', {
      startLine: 2,
      startColumn: 1,
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }]
    })
    expect(stmt2ByLineMap.ok).toBe(true)
    if (stmt2ByLineMap.ok) {
      expect(stmt2ByLineMap.parameters).toEqual([{ type: 'INT64', value: '777' }])
    }

    // H1: Selection Execute starting at line 2 col 1 also maps `?` to pos:1 ('777')!
    const stmt2BySelection = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(stmt2BySelection.ok).toBe(true)
    if (stmt2BySelection.ok) {
      expect(stmt2BySelection.parameters).toEqual([{ type: 'INT64', value: '777' }])
    }

    // M4: Enforce maxCount (128), maxNameChars (128), and maxTotalValueChars (262,144) in buildForSql
    const tooManySql = `SELECT ${Array.from({ length: 129 }, (_, i) => `@p${i}`).join(', ')}`
    const tooMany = params.buildForSql('tab-1', tooManySql)
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.error).toContain('128')

    const overlongName = 'a'.repeat(129)
    const badName = params.buildForSql('tab-1', `SELECT @${overlongName}`)
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.error).toContain('128')

    // M1: Switching connection from conn-dev -> conn-prod clears session-only bindings!
    currentConn = 'conn-prod'
    for (const cb of docListeners) cb()
    const afterSwitch = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(afterSwitch.ok).toBe(true)
    if (afterSwitch.ok) {
      expect(afterSwitch.parameters).toEqual([{ type: 'STRING', value: '' }])
    }

    // M1: Re-bind and disconnect (connectionId -> undefined) also clears bindings!
    params.updateBinding('tab-1', 'pos:0', { type: 'STRING', value: 'prod-secret' })
    currentConn = undefined
    for (const cb of docListeners) cb()
    const afterDisconnect = params.buildForSql('tab-1', 'SELECT ? AS first_val;', { startLine: 1, startColumn: 1 })
    expect(afterDisconnect.ok).toBe(true)
    if (afterDisconnect.ok) {
      expect(afterDisconnect.parameters).toEqual([{ type: 'STRING', value: '' }])
    }
    params.dispose()
  })

  it('H3 & L3: handles CASE WHEN in WHERE/ON, excludes HAVING/QUALIFY from partition pruning, and supports 3/4-part column qualifiers', async () => {
    const lookup = makeLookup({
      'proj.analytics.events': {
        object: {
          name: 'events',
          kind: 'bqTable',
          detailed: true,
          partitioning: 'DAY on event_date',
          clustering: 'tenant_id, region',
          requirePartitionFilter: true,
          bytes: 200 * MiB
        },
        columns: ['event_date', 'tenant_id', 'region', 'amount']
      }
    })

    // H3a: CASE WHEN inside WHERE must NOT truncate the WHERE scan before `event_date`
    const caseInWhere = 'SELECT tenant_id FROM analytics.events WHERE CASE WHEN amount > 10 THEN 1 ELSE 0 END = 1 AND event_date >= "2026-01-01"'
    expect(await analyzeBigQueryCostHygiene(caseInWhere, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])

    // H3b: CASE WHEN inside JOIN ON must NOT truncate ON before `event_date`
    const caseInOn = 'SELECT e.tenant_id FROM analytics.events e JOIN analytics.other o ON CASE WHEN e.amount > 0 THEN 1 ELSE 0 END = 1 AND e.event_date = o.d'
    expect(await analyzeBigQueryCostHygiene(caseInOn, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])

    // H3c: HAVING and QUALIFY MUST NOT satisfy partition filter (must still flag unfiltered-partition!)
    const havingOnly = 'SELECT event_date, COUNT(*) FROM analytics.events GROUP BY event_date HAVING event_date >= "2026-01-01"'
    expect((await analyzeBigQueryCostHygiene(havingOnly, { project: 'proj', dataset: 'analytics' }, lookup)).map(h => h.code)).toContain('unfiltered-partition')

    const qualifyOnly = 'SELECT event_date FROM analytics.events QUALIFY event_date = "2026-01-01"'
    expect((await analyzeBigQueryCostHygiene(qualifyOnly, { project: 'proj', dataset: 'analytics' }, lookup)).map(h => h.code)).toContain('unfiltered-partition')

    // L3: 3-part (`analytics.events.event_date`) and 4-part (`proj.analytics.events.event_date`) qualifiers satisfy partition filter
    const threePart = 'SELECT amount FROM analytics.events WHERE analytics.events.event_date = "2026-01-01"'
    expect(await analyzeBigQueryCostHygiene(threePart, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])

    const fourPart = 'SELECT amount FROM proj.analytics.events WHERE proj.analytics.events.event_date = "2026-01-01"'
    expect(await analyzeBigQueryCostHygiene(fourPart, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])
  })

  it('M2: BigQueryCostHygieneService.expandStarHint routes >200-column tables through confirmation and notifies on failure', async () => {
    const wide210 = Array.from({ length: 210 }, (_, i) => ({ name: `col_${i}`, kind: 'bqColumn' as const, type: 'STRING', nullable: true }))
    const sql = 'SELECT * FROM analytics.huge_table'
    let modelText = sql
    const confirmExpandStar = vi.fn(async () => 'cancelled')
    const notify = vi.fn()
    const applyEdits = vi.fn()
    const model = {
      uri: { toString: () => 'file:///tab-1.sql' },
      getValue: () => modelText,
      getVersionId: () => 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} }),
      getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }),
      pushEditOperations: applyEdits
    }
    const conn = {
      id: 'conn-1',
      generation: 1,
      server: 'proj',
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'proj' }
    }
    const service = new BigQueryCostHygieneService({
      api: {
        languageLookup: async () => ({
          ok: true,
          value: {
            index: 'ready',
            answers: [{
              state: 'ready',
              path: ['proj', 'analytics', 'huge_table'],
              object: { name: 'huge_table', kind: 'bqTable', detailed: true, bytes: 200 * MiB },
              items: wide210,
              truncated: false
            }]
          }
        })
      },
      documents: {
        get: () => ({ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }) as never,
        getModel: () => model as never,
        getSnapshot: () => ({ documents: [{ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }] }) as never,
        subscribe: () => () => {},
        revealLine: () => true,
        revision: () => 1
      },
      connections: {
        get: () => conn as never,
        isLive: () => true,
        subscribe: () => () => {}
      },
      settings: {
        get: (k) => defaultSettings[k],
        subscribe: () => () => {}
      },
      monaco: {
        MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 } as never,
        editor: {
          setModelMarkers: () => {},
          getEditors: () => []
        } as never
      } as never,
      confirmExpandStar,
      notify
    })

    const hints = await service.refreshTab('tab-1')
    const starHint = hints.find(h => h.code === 'select-star-wide')!
    expect(starHint).toBeDefined()

    // >200 columns MUST go through confirmExpandStar, NOT blindly splice!
    const expanded = await service.expandStarHint('tab-1', starHint)
    expect(expanded).toBe(false)
    expect(confirmExpandStar).toHaveBeenCalledTimes(1)
    expect(applyEdits).not.toHaveBeenCalled()

    // Changed SQL with no star notifies user instead of failing silently
    modelText = 'SELECT 1'
    const failed = await service.expandStarHint('tab-1', starHint)
    expect(failed).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('L5: BigQueryCostService.estimateFor invalidates cached bytes when parameter values change', async () => {
    const sql = 'SELECT @p'
    const model = {
      getValue: () => sql,
      getVersionId: () => 1,
      getLineCount: () => 1,
      getLineMaxColumn: () => sql.length + 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs)
    params.updateBinding('tab-1', 'named:p', { type: 'STRING', value: 'v1' })
    const conn = {
      id: 'conn-1',
      generation: 1,
      server: 'proj',
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'proj', authentication: 'gcloud' }
    }
    const cost = new BigQueryCostService({
      api: {
        bigQueryDryRun: async () => ({ ok: true, value: { bytesProcessed: 4096 } })
      },
      documents: docs,
      connections: {
        get: () => conn as never,
        isLive: () => true,
        subscribe: () => () => {}
      },
      settings: {
        get: (k: keyof typeof defaultSettings) => k === 'queryExecution.bigQuery.costPrompt' ? false as never : defaultSettings[k],
        subscribe: () => () => {},
        choose: async () => true
      } as never,
      events: { subscribe: () => ({ dispose: () => {} }) },
      monaco: {
        MarkerSeverity: { Error: 8 } as never,
        editor: { setModelMarkers: () => {} } as never
      },
      ask: async () => ({ run: true }),
      optOut: costOptOut({ loadConnectionLibrary: async () => ({ ok: true, value: [] }) as never, setBigQueryCostPrompt: async () => ({ ok: true, value: {} }) as never }),
      parameters: params
    })

    await cost.beforeExecute('tab-1', sql)
    expect(cost.estimateFor('tab-1', sql)).toBe(4096)

    // Changing parameter value invalidates estimateFor even for identical SQL!
    params.updateBinding('tab-1', 'named:p', { type: 'STRING', value: 'v2' })
    expect(cost.estimateFor('tab-1', sql)).toBeUndefined()

    cost.dispose()
    params.dispose()
  })

  it('R2-M1/L1/L2: preserves offline parameter bindings on initial connect, exposes globalError >128, clears preview on invalid params, and ignores CASE THEN declare ELSE', async () => {
    // 1. Offline tab (connectionId: undefined) -> initial connect ('conn-1') preserves bindings;
    //    subsequent switch ('conn-1' -> 'conn-2') and disconnect ('conn-2' -> undefined) clear them.
    let currentConn: string | undefined = undefined
    const listeners = new Set<() => void>()
    const sql = 'SELECT @tenant'
    const model = {
      getValue: () => sql,
      getVersionId: () => 1,
      getLineCount: () => 1,
      getLineMaxColumn: () => sql.length + 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-offline', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-offline', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' }] }) as never,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
    }
    const params = new BigQueryParameterService(docs)
    params.updateBinding('tab-offline', 'named:tenant', { type: 'STRING', value: 'acme' })
    expect(params.getSnapshot().get('tab-offline')?.rows[0].binding.value).toBe('acme')

    currentConn = 'conn-1'
    for (const fn of listeners) fn()
    expect(params.getSnapshot().get('tab-offline')?.rows[0].binding.value).toBe('acme')

    currentConn = 'conn-2'
    for (const fn of listeners) fn()
    expect(params.getSnapshot().get('tab-offline')?.rows[0].binding.value).toBe('')

    params.updateBinding('tab-offline', 'named:tenant', { type: 'STRING', value: 'secret' })
    currentConn = undefined
    for (const fn of listeners) fn()
    expect(params.getSnapshot().get('tab-offline')?.rows[0].binding.value).toBe('')
    params.dispose()

    // 2. globalError is populated for >128 parameters even when no individual row has an error
    const manySql = 'SELECT ' + Array.from({ length: 129 }, (_, i) => `@p${i}`).join(', ')
    const manyModel = { ...model, getValue: () => manySql }
    const manyDocs = {
      get: () => ({ id: 'tab-many', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1' }) as never,
      getModel: () => manyModel as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-many', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1' }] }) as never,
      subscribe: () => () => {}
    }
    const manyParams = new BigQueryParameterService(manyDocs)
    expect(manyParams.getSnapshot().get('tab-many')?.globalError).toMatch(/128/)
    manyParams.dispose()

    // 3. previewStatement clears active preview when moving to a statement with invalid/mixed params
    let currentSql = 'SELECT @a;\nSELECT @a, ?;'
    const prevModel = { ...model, getValue: () => currentSql }
    const prevDocs = {
      get: () => ({ id: 'tab-prev', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }) as never,
      getModel: () => prevModel as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-prev', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }] }) as never,
      subscribe: () => () => {}
    }
    const prevParams = new BigQueryParameterService(prevDocs)
    const conn = {
      id: 'conn-1',
      generation: 1,
      server: 'proj',
      providerId: 'bigquery',
      options: { provider: 'bigquery', project: 'proj', authentication: 'gcloud' }
    }
    const cost = new BigQueryCostService({
      api: { bigQueryDryRun: async () => ({ ok: true, value: { bytesProcessed: 8192 } }) },
      documents: prevDocs,
      connections: { get: () => conn as never, isLive: () => true, subscribe: () => () => {} },
      settings: { get: (k: keyof typeof defaultSettings) => defaultSettings[k], subscribe: () => () => {}, choose: async () => true } as never,
      events: { subscribe: () => ({ dispose: () => {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as never, editor: { setModelMarkers: () => {} } as never },
      ask: async () => ({ run: true }),
      optOut: costOptOut({ loadConnectionLibrary: async () => ({ ok: true, value: [] }) as never, setBigQueryCostPrompt: async () => ({ ok: true, value: {} }) as never }),
      parameters: prevParams
    })
    cost.previewStatement('tab-prev', 'SELECT @a;', undefined, 1, 1)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(cost.getSnapshot().get('tab-prev')?.phase).toBe('estimate')
    cost.previewStatement('tab-prev', 'SELECT @a, ?;', undefined, 1, 2)
    expect(cost.getSnapshot().get('tab-prev')).toBeUndefined()
    cost.dispose()
    prevParams.dispose()

    // 4. CASE WHEN flag THEN declare ELSE 0 END does not treat ELSE as a declared variable
    const extracted = extractGoogleSqlParameters('SELECT CASE WHEN flag THEN declare ELSE 0 END FROM t WHERE x = @else')
    expect(extracted.named.map(p => p.name)).toEqual(['else'])
  })
})
