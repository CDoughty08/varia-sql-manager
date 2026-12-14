import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  BIGQUERY_PARAMETER_SCALAR_TYPES,
  bigQueryParameterLimits,
  bigQueryQueryParametersSchema,
  MAX_JSON_PARAMETER_DEPTH,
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
import { bigQueryJobSettledEventSchema, queryResultSchema } from '../src/shared/ipc/port-messages'
import { requestSchemas } from '../src/main/validation'
import type { IndexLookup } from '../src/shared/completion/model'
import type { LanguageLookupAnswer, LanguageLookupObject, LanguageLookupPath } from '../src/shared/language-lookup'
import { EventBus } from '../src/renderer/src/core/events'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import BigQueryCostChip from '../src/renderer/src/BigQueryCostChip'
import ParameterPopover from '../src/renderer/src/bigquery/ParameterPopover'
import { BigQuerySpendService, formatTodaySpendLabel } from '../src/renderer/src/bigquery/BigQuerySpendService'
import { BigQueryParameterService, positionalOffsetBefore } from '../src/renderer/src/bigquery/BigQueryParameterService'
import { BigQueryCostHygieneService } from '../src/renderer/src/bigquery/BigQueryCostHygieneService'
import { BigQueryCostService, costOptOut } from '../src/renderer/src/services/bigquery-cost'
import { QueryService } from '../src/renderer/src/services/queries'
import { RemoteViews } from '../src/renderer/src/results/remote-views'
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

  it('ignores @@system_var, strings, comments, backticks, and legacy snapshot decorators while keeping @param even with DECLARE', () => {
    const sql = `
      DECLARE start_date DATE DEFAULT @start_date;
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
        start_date,
        @real_param
      FROM analytics.events@1700000000000
      JOIN analytics.events@-3600000 ON TRUE
      JOIN analytics.events@snapshot_v1 ON TRUE
      JOIN \`my-proj.analytics.events\`@yesterday ON TRUE
      WHERE d >= start_date AND status = @status AND id = @real_param
    `
    const res = extractGoogleSqlParameters(sql)
    expect(res.mode).toBe('named')
    expect(res.named.map(p => p.name)).toEqual(['start_date', 'real_param', 'status'])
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

  it('extracts @x even when DECLARE x exists because GoogleSQL script variables are referenced bare', () => {
    const res = extractGoogleSqlParameters('SELECT 1 AS declare FROM t WHERE x = @from')
    expect(res.mode).toBe('named')
    expect(res.named.map(p => p.name)).toEqual(['from'])

    const declareInit = extractGoogleSqlParameters('DECLARE start_date DATE DEFAULT @start_date; SELECT * FROM t WHERE d >= start_date;')
    expect(declareInit.mode).toBe('named')
    expect(declareInit.named.map(p => p.name)).toEqual(['start_date'])

    const inBegin = extractGoogleSqlParameters('BEGIN DECLARE x INT64; SELECT @x, @y; END')
    expect(inBegin.named.map(p => p.name)).toEqual(['x', 'y'])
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

    // M1: Switching connection from conn-dev -> conn-prod clears session-only bindings (back to unset -> blocks)!
    currentConn = 'conn-prod'
    for (const cb of docListeners) cb()
    const afterSwitch = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(afterSwitch.ok).toBe(false)
    if (!afterSwitch.ok) {
      expect(afterSwitch.error).toBe('Positional parameter #2 has no value')
    }

    // M1: Re-bind and disconnect (connectionId -> undefined without target tracking) clears bindings (back to unset -> blocks)!
    params.updateBinding('tab-1', 'pos:0', { type: 'STRING', value: 'prod-secret' })
    currentConn = undefined
    for (const cb of docListeners) cb()
    const afterDisconnect = params.buildForSql('tab-1', 'SELECT ? AS first_val;', { startLine: 1, startColumn: 1 })
    expect(afterDisconnect.ok).toBe(false)
    if (!afterDisconnect.ok) {
      expect(afterDisconnect.error).toBe('Positional parameter #1 has no value')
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
    prevParams.updateBinding('tab-prev', 'named:a', { type: 'STRING', value: 'ok' })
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

describe('PR #1002 code review fixes, integration, accessibility & benchmarks', () => {
  it('MF2: queryResultSchema accepts BigQuery job summary with parentJobId and bigQueryJobSettledEventSchema validates settled jobs', () => {
    const parsed = queryResultSchema.safeParse({
      resultSets: [],
      discardedResultSets: 0,
      messages: [],
      recordsAffected: 0,
      elapsedMs: 42,
      status: 'completed',
      completedBatches: 1,
      totalBatches: 1,
      database: 'analytics',
      messagesTruncated: false,
      job: {
        project: 'my-proj',
        jobId: 'child_job_1',
        location: 'US',
        statementType: 'SELECT',
        bytesProcessed: 1024,
        bytesBilled: 10485760,
        parentJobId: 'script_1'
      },
      budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1 },
      completedAt: '2026-12-14T12:00:00Z'
    })
    expect(parsed.success).toBe(true)

    const settled = bigQueryJobSettledEventSchema.safeParse({
      type: 'bigquery.jobSettled',
      job: {
        project: 'my-proj',
        jobId: 'cancelled_job_1',
        location: 'US',
        bytesBilled: 5 * GiB,
        endedAt: Date.now()
      }
    })
    expect(settled.success).toBe(true)
  })

  it('MF3 + SF8 + SF9 + Nit2: unset @email blocks Execute before queryExecute, bound params reach queryExecute once, and parameterized errors are redacted in Query History', async () => {
    const events = new EventBus()
    const sqlText = 'UPDATE ds.people SET email = @email WHERE id = 7'
    const model = {
      getValue: () => sqlText,
      getValueLength: () => sqlText.length,
      getVersionId: () => 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const doc = { id: 'tab-u', kind: 'sql' as const, name: 'Query1.sql', provider: 'bigquery' as const, connectionId: 'conn-bq', database: 'ds' }
    const docService = {
      get: (id: string) => (id === 'tab-u' ? doc : undefined),
      getModel: (id: string) => (id === 'tab-u' ? model : undefined),
      getSnapshot: () => ({ documents: [doc], activeId: 'tab-u', busy: false }),
      subscribe: () => () => {},
      getExecuteText: () => ({ sql: sqlText, startLine: 1, startColumn: 1 }),
      revision: () => 1,
      update: () => {},
      revealLine: () => true
    }
    const params = new BigQueryParameterService(docService as never, { debounceMs: 0 })

    // 1. Unset @email returns ok: false in BOTH buildState and buildForSql!
    expect(params.stateFor('tab-u')?.hasErrors).toBe(true)
    expect(params.stateFor('tab-u')?.rows[0].unset).toBe(true)
    expect(params.stateFor('tab-u')?.rows[0].error).toBe('Parameter @email has no value')
    expect(params.buildForSql('tab-u', sqlText)).toEqual({ ok: false, error: 'Parameter @email has no value' })

    const executeMock = vi.fn(async () => ({
      ok: true as const,
      value: {
        resultSets: [],
        discardedResultSets: 0,
        messages: [{ text: "Invalid STRING value: 'secret-user@corp.example'", kind: 'error' as const }],
        recordsAffected: 0,
        elapsedMs: 12,
        status: 'failed' as const,
        error: { code: 'SQL_ERROR', message: "Cast error for 'secret-user@corp.example'", batchNumber: 1, iteration: 1 },
        completedBatches: 1,
        totalBatches: 1,
        database: 'ds',
        messagesTruncated: false,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1 },
        completedAt: '2026-12-14T12:00:00Z'
      }
    }))
    const blockedMock = vi.fn()
    const recorded: Array<{ errorSummary?: string }> = []
    const costGateMock = vi.fn(async (..._args: unknown[]) => true)
    const resultsSink = {
      begin: () => {},
      finish: async () => {},
      clear: () => {},
      close: () => {}
    }
    const conn = { id: 'conn-bq', generation: 1, server: 'proj', displayName: 'proj', database: 'ds', serverVersion: 'BigQuery', providerId: 'bigquery' as const }
    const queries = new QueryService(
      docService as never,
      { execute: executeMock as never, cancel: vi.fn() as never, confirmSessions: vi.fn() as never, querySessionState: vi.fn() as never },
      id => (id === 'conn-bq' ? conn : undefined),
      events,
      resultsSink as never
    )
    const buildSpy = vi.fn((tabId: string, sql: string, slice?: unknown) => params.buildForSql(tabId, sql, slice as never))
    queries.bigQueryParametersForSql = buildSpy
    queries.onBigQueryParametersBlocked = blockedMock
    queries.setCostGate(costGateMock)
    queries.onQueryRecorded = rec => { recorded.push(rec) }

    // Never-edited @email blocks via onBigQueryParametersBlocked and NEVER calls api.execute!
    await queries.execute('tab-u')
    expect(blockedMock).toHaveBeenCalledWith('tab-u', 'Parameter @email has no value')
    expect(executeMock).not.toHaveBeenCalled()
    expect(costGateMock).not.toHaveBeenCalled()

    // Explicitly setting value allows Execute, builds payload ONCE before costGate, forwards to api.execute,
    // and redacts raw BigQuery error message from Query History so parameter values never leak!
    buildSpy.mockClear()
    params.updateBinding('tab-u', 'named:email', { type: 'STRING', value: 'secret-user@corp.example' })
    await queries.execute('tab-u')
    expect(buildSpy).toHaveBeenCalledTimes(1)
    expect(costGateMock).toHaveBeenCalledTimes(1)
    expect(costGateMock.mock.calls[0]?.[6]).toEqual({
      ok: true,
      parameters: [{ name: 'email', type: 'STRING', value: 'secret-user@corp.example' }],
      signature: JSON.stringify([{ name: 'email', type: 'STRING', value: 'secret-user@corp.example' }])
    })
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect((executeMock.mock.calls[0] as unknown as [{ parameters?: unknown }])[0].parameters).toEqual([
      { name: 'email', type: 'STRING', value: 'secret-user@corp.example' }
    ])
    expect(recorded).toHaveLength(1)
    expect(recorded[0].errorSummary).toContain('SQL_ERROR')
    expect(recorded[0].errorSummary).not.toContain('secret-user@corp.example')

    // Explicit empty string '' and NULL both mark binding as set and validate cleanly!
    params.clearTab('tab-u')
    expect(params.buildForSql('tab-u', sqlText).ok).toBe(false)
    params.updateBinding('tab-u', 'named:email', { value: '', set: true })
    expect(params.buildForSql('tab-u', sqlText)).toEqual({
      ok: true,
      parameters: [{ name: 'email', type: 'STRING', value: '' }],
      signature: JSON.stringify([{ name: 'email', type: 'STRING', value: '' }])
    })
    params.clearTab('tab-u')
    params.updateBinding('tab-u', 'named:email', { isNull: true })
    expect(params.buildForSql('tab-u', sqlText)).toEqual({
      ok: true,
      parameters: [{ name: 'email', type: 'STRING', isNull: true }],
      signature: JSON.stringify([{ name: 'email', type: 'STRING', isNull: true }])
    })

    queries.dispose()
    params.dispose()
  })

  it('MF4 + MF5: Spend counts cancelled settled jobs, multi-target jobs, remoteQuery reruns; dedups across connection handles; skips Job History Open Results', async () => {
    const events = new EventBus()
    const nowMs = new Date(2026, 11, 14, 16, 0, 0).getTime()
    let settledCb: ((job: { project: string; jobId: string; location?: string; bytesBilled?: number; endedAt?: number; cacheHit?: boolean }) => void) | undefined
    const spend = new BigQuerySpendService({
      events,
      onJobSettled: cb => { settledCb = cb as never; return () => { settledCb = undefined } },
      now: () => nowMs,
      enableTimers: false
    })

    // 1. Cancelled job stub on query.finished does NOT poison dedup with 0 B; subsequent bigquery.jobSettled records final bytesBilled!
    events.emit({
      type: 'query.finished',
      tabId: 'tab-1',
      queryId: 'q-cancel',
      summary: {
        resultSets: [], discardedResultSets: 0, messages: [], recordsAffected: 0, elapsedMs: 100,
        status: 'cancelled', completedBatches: 0, totalBatches: 1, database: '', messagesTruncated: false,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1, generation: 1 }, completedAt: '2026-12-14T16:00:00Z',
        job: { project: 'proj-a', jobId: 'cancelled_1', location: 'US' }
      }
    })
    expect(spend.getSnapshot().jobCount).toBe(0)
    settledCb?.({ project: 'proj-a', jobId: 'cancelled_1', location: 'US', bytesBilled: 4 * GiB, endedAt: nowMs, cacheHit: false })
    expect(spend.getSnapshot().jobCount).toBe(1)
    expect(spend.getSnapshot().totalBytesBilled).toBe(4 * GiB)

    // 2. Multi-target query.finished records each BigQuery target's job!
    events.emit({
      type: 'query.finished',
      tabId: 'tab-multi',
      queryId: 'q-multi',
      multiSummary: {
        status: 'completed',
        mode: 'fireAndForget',
        targets: [
          {
            targetKey: 't1', provider: 'bigquery', label: 'BQ 1', status: 'succeeded',
            batchesCompleted: 1, batchesTotal: 1, rowsAffected: 5, elapsedMs: 50, resultSetIds: [],
            job: { project: 'proj-a', jobId: 'multi_j1', location: 'US', bytesBilled: 2 * GiB, endedAt: nowMs }
          },
          {
            targetKey: 't2', provider: 'bigquery', label: 'BQ 2', status: 'succeeded',
            batchesCompleted: 1, batchesTotal: 1, rowsAffected: 5, elapsedMs: 60, resultSetIds: [],
            job: { project: 'proj-b', jobId: 'multi_j2', location: 'EU', bytesBilled: 3 * GiB, endedAt: nowMs }
          }
        ],
        resultSets: [], discardedResultSets: 0, messages: [], messagesTruncated: false,
        elapsedMs: 60, budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1, generation: 1 }, completedAt: '2026-12-14T16:00:01Z'
      }
    })
    expect(spend.getSnapshot().jobCount).toBe(3)
    expect(spend.getSnapshot().totalBytesBilled).toBe(9 * GiB)

    // 3. results.remoteQuery rerun routes its job summary into spend via RemoteViews.onJobSummary!
    const remoteViews = new RemoteViews({
      api: {
        remoteQuery: async () => ({
          ok: true,
          value: {
            resultSets: [{ resultId: 9, generation: 1, index: 1, batchNumber: 1, iteration: 1, kind: 'rows', columns: [], rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 64, state: 'complete', incomplete: false, truncatedCells: 0 }],
            discardedResultSets: 0, messages: [], recordsAffected: 1, elapsedMs: 20, status: 'completed',
            completedBatches: 1, totalBatches: 1, database: '', messagesTruncated: false,
            budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1, generation: 1 }, completedAt: '2026-12-14T16:00:02Z',
            job: { project: 'proj-a', jobId: 'remote_rerun_1', location: 'US', statementType: 'SELECT', bytesBilled: 1 * GiB, endedAt: nowMs }
          }
        }),
        cancel: async () => ({ ok: true, value: { cancelled: true } })
      },
      client: {
        open: d => ({ key: { resultId: d.resultId, generation: d.generation }, close: async () => {} } as never),
        onQueryEvent: () => ({ dispose: () => {} }),
        applySummary: () => {}
      },
      estimate: async () => ({ bytesProcessed: 1 * GiB }),
      onJobSummary: (_tabId, summary) => { spend.recordFromSummary(summary) }
    })
    await remoteViews.rerun('tab-1', { key: { resultId: 1, generation: 1 } } as never, new AbortController().signal)
    expect(spend.getSnapshot().jobCount).toBe(4)
    expect(spend.getSnapshot().totalBytesBilled).toBe(10 * GiB)

    // 4. MF5a: Same job under connection handle A then handle B counts ONCE!
    expect(spend.recordJob({ connectionId: 'conn-A', project: 'proj-a', location: 'US', jobId: 'dedup_job', bytesBilled: 512 * MiB, completedAt: nowMs })).toBe(true)
    expect(spend.recordJob({ connectionId: 'conn-B', project: 'proj-a', location: 'US', jobId: 'dedup_job', bytesBilled: 512 * MiB, completedAt: nowMs })).toBe(false)
    expect(spend.getSnapshot().jobCount).toBe(5)

    // 5. MF5b: Non-adopting query.attach (Job History > Open Results) does NOT increment Today's Spend!
    events.emit({
      type: 'query.finished',
      tabId: 'tab-open-res',
      queryId: 'q-open-res',
      attach: { adopt: false, origin: 'jobHistory' },
      summary: {
        resultSets: [], discardedResultSets: 0, messages: [], recordsAffected: 0, elapsedMs: 5,
        status: 'completed', completedBatches: 1, totalBatches: 1, database: '', messagesTruncated: false,
        budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1, generation: 1 }, completedAt: '2026-12-14T16:00:03Z',
        job: { project: 'proj-a', jobId: 'historical_job_99', location: 'US', bytesBilled: 50 * GiB, endedAt: nowMs }
      }
    })
    expect(spend.getSnapshot().jobCount).toBe(5)
    expect(spend.getSnapshot().totalBytesBilled).toBe(10 * GiB + 512 * MiB)
    spend.dispose()
  })

  it('SF4: preserves typed parameter bindings across reconnect / backend recovery to the same project, clears only on target/project change', () => {
    let currentConn: string | undefined = 'conn-guid-1'
    const connMap = new Map<string, { id: string; targetId?: string; server: string; options: { provider: 'bigquery'; project: string } }>([
      ['conn-guid-1', { id: 'conn-guid-1', targetId: 'target-alpha', server: 'proj-a', options: { provider: 'bigquery', project: 'proj-a' } }],
      ['conn-guid-2', { id: 'conn-guid-2', targetId: 'target-alpha', server: 'proj-a', options: { provider: 'bigquery', project: 'proj-a' } }],
      ['conn-guid-3', { id: 'conn-guid-3', targetId: 'target-beta', server: 'proj-b', options: { provider: 'bigquery', project: 'proj-b' } }]
    ])
    const docListeners = new Set<() => void>()
    const model = { getValue: () => 'SELECT @region', isDisposed: () => false, onDidChangeContent: () => ({ dispose: () => {} }) }
    const docs = {
      get: () => ({ id: 'tab-rec', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-rec', kind: 'sql', provider: 'bigquery', connectionId: currentConn, database: 'analytics' }] }) as never,
      subscribe: (cb: () => void) => { docListeners.add(cb); return () => { docListeners.delete(cb) } }
    }
    const connections = {
      get: (id: string) => connMap.get(id) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { connections, debounceMs: 0 })
    params.updateBinding('tab-rec', 'named:region', { type: 'STRING', value: 'us-west1' })

    // Reconnect / backend recovery changes connectionId GUID while keeping the same project/target -> KEEP bindings!
    currentConn = 'conn-guid-2'
    for (const cb of docListeners) cb()
    expect(params.stateFor('tab-rec')?.rows[0].binding.value).toBe('us-west1')
    expect(params.stateFor('tab-rec')?.rows[0].binding.set).toBe(true)

    // Switching to a different project/target -> CLEAR bindings!
    currentConn = 'conn-guid-3'
    for (const cb of docListeners) cb()
    expect(params.stateFor('tab-rec')?.rows[0].binding.set).toBe(false)
    expect(params.stateFor('tab-rec')?.rows[0].binding.value).toBe('')
    params.dispose()
  })

  it('SF5: handles MERGE ON/WHEN predicates and CTE/subquery outer WHERE predicates without false positives', async () => {
    const lookup = makeLookup({
      'proj.ds.events': {
        object: {
          name: 'events', kind: 'bqTable', detailed: true,
          partitioning: 'DAY on event_date', requirePartitionFilter: true, bytes: 200 * MiB
        },
        columns: ['event_date', 'id', 'val']
      },
      'proj.ds.src': {
        object: { name: 'src', kind: 'bqTable', detailed: true, bytes: 1 * MiB },
        columns: ['event_date', 'id', 'val']
      }
    })

    // 1. MERGE ... ON filtering partition column -> no unfiltered-partition hint!
    const mergeOn = "MERGE ds.events t USING ds.src s ON t.event_date = '2026-01-01' AND t.id = s.id WHEN MATCHED THEN DELETE"
    expect(await analyzeBigQueryCostHygiene(mergeOn, { project: 'proj', dataset: 'ds' }, lookup)).toEqual([])

    // 2. MERGE ... WHEN MATCHED AND t.event_date = ... -> also recognized!
    const mergeWhen = "MERGE ds.events t USING ds.src s ON t.id = s.id WHEN MATCHED AND t.event_date = '2026-01-01' THEN DELETE"
    expect(await analyzeBigQueryCostHygiene(mergeWhen, { project: 'proj', dataset: 'ds' }, lookup)).toEqual([])

    // 3. CTE with outer WHERE on event_date -> pushed down, no false positive!
    const cteOuter = "WITH e AS (SELECT * FROM ds.events) SELECT * FROM e WHERE event_date = '2026-01-01'"
    expect(await analyzeBigQueryCostHygiene(cteOuter, { project: 'proj', dataset: 'ds' }, lookup)).toEqual([])

    // 4. Derived subquery with outer WHERE on qualified alias -> pushed down, no false positive!
    const derivedOuter = "SELECT * FROM (SELECT * FROM ds.events) e WHERE e.event_date = '2026-01-01'"
    expect(await analyzeBigQueryCostHygiene(derivedOuter, { project: 'proj', dataset: 'ds' }, lookup)).toEqual([])

    // 5. CTE with outer WHERE on an aliased/different column -> softened advisory wording (not "BigQuery will reject")!
    const cteRenamed = "WITH e AS (SELECT event_date AS dt, id FROM ds.events) SELECT * FROM e WHERE dt = '2026-01-01'"
    const renamedHints = await analyzeBigQueryCostHygiene(cteRenamed, { project: 'proj', dataset: 'ds' }, lookup)
    expect(renamedHints).toHaveLength(1)
    expect(renamedHints[0].detail).not.toContain('BigQuery will reject')
    expect(renamedHints[0].detail).toContain('outer WHERE')
  })

  it('SF6 + SF7: BigQueryCostChip preserves role="status" live region alongside separate hints button; ParameterPopover exposes accessible error count and aria-invalid/describedby', () => {
    const estimateMap = new Map([['tab-1', { phase: 'estimate' as const, bytes: 100 * MiB }]])
    const hygieneMap = new Map([['tab-1', [{
      code: 'unfiltered-partition' as const, severity: 'info' as const,
      message: 'Unfiltered partition', detail: 'Add WHERE', span: { start: 0, end: 5 }, tableName: 'ds.events'
    }]]])
    const costHtml = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: {
        bigQueryCost: {
          subscribe: () => () => {},
          getSnapshot: () => estimateMap,
          asksAboveThreshold: () => true,
          thresholdFor: () => 1
        },
        bigQueryCostHygiene: {
          subscribe: () => () => {},
          getSnapshot: () => hygieneMap
        },
        settings: {
          subscribe: () => () => {},
          getSnapshot: () => ({ values: defaultSettings })
        }
      } as never,
      children: createElement(BigQueryCostChip, { tabId: 'tab-1' })
    }))
    // Estimate stays inside its own role="status" live region, and hints badge is a separate button!
    expect(costHtml).toContain('role="status"')
    expect(costHtml).toContain('aria-label="Estimate:')
    expect(costHtml).toContain('<button')
    expect(costHtml).toContain('aria-label="Cost hygiene: 1 hint"')

    // ParameterPopover accessible name includes issue count when unset/invalid!
    const model = { getValue: () => 'SELECT @a, @b', isDisposed: () => false, onDidChangeContent: () => ({ dispose: () => {} }) }
    const docs = {
      get: () => ({ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    const paramHtml = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: { bigQueryParameters: params } as never,
      children: createElement(ParameterPopover, { tabId: 'tab-1' })
    }))
    expect(paramHtml).toContain('aria-label="Parameters (2) (2 issues)"')
    params.dispose()
  })

  it('SF8: BigQueryCostService forwards parameters to bigQueryDryRun in beforeExecute and Ctrl+Shift previewStatement', async () => {
    const sql = 'SELECT @a;\nSELECT @b;'
    const model = {
      getValue: () => sql,
      getVersionId: () => 1,
      getLineCount: () => 2,
      getLineMaxColumn: () => 20,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'ds' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-1', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'ds' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    params.updateBinding('tab-1', 'named:a', { type: 'INT64', value: '10' })
    params.updateBinding('tab-1', 'named:b', { type: 'STRING', value: 'hi' })
    const dryRunSpy = vi.fn(async () => ({ ok: true as const, value: { bytesProcessed: 2048 } }))
    const conn = { id: 'conn-1', generation: 1, server: 'proj', providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj', authentication: 'gcloud' } }
    const cost = new BigQueryCostService({
      api: { bigQueryDryRun: dryRunSpy as never },
      documents: docs,
      connections: { get: () => conn as never, isLive: () => true, subscribe: () => () => {} },
      settings: { get: (k: keyof typeof defaultSettings) => k === 'queryExecution.bigQuery.costPrompt' ? false as never : defaultSettings[k], subscribe: () => () => {}, choose: async () => true } as never,
      events: { subscribe: () => ({ dispose: () => {} }) },
      monaco: { MarkerSeverity: { Error: 8 } as never, editor: { setModelMarkers: () => {} } as never },
      ask: async () => ({ run: true }),
      optOut: costOptOut({ loadConnectionLibrary: async () => ({ ok: true, value: [] }) as never, setBigQueryCostPrompt: async () => ({ ok: true, value: {} }) as never }),
      parameters: params
    })

    // Ctrl+Shift statement preview for statement 2 forwards only @b
    cost.previewStatement('tab-1', 'SELECT @b;', [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }], 1, 2)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(dryRunSpy).toHaveBeenCalledTimes(1)
    expect((dryRunSpy.mock.calls[0] as unknown as [{ parameters?: unknown }])[0].parameters).toEqual([
      { name: 'b', type: 'STRING', value: 'hi' }
    ])

    // Full execute forwards both @a and @b
    await cost.beforeExecute('tab-1', sql)
    expect(dryRunSpy).toHaveBeenCalledTimes(2)
    expect((dryRunSpy.mock.calls[1] as unknown as [{ parameters?: unknown }])[0].parameters).toEqual([
      { name: 'a', type: 'INT64', value: '10' },
      { name: 'b', type: 'STRING', value: 'hi' }
    ])
    cost.dispose()
    params.dispose()
  })

  it('Nit1: enforces JSON nesting depth cap of 64 matching C# MaxDepth = 64', () => {
    const depth64 = '['.repeat(MAX_JSON_PARAMETER_DEPTH) + ']'.repeat(MAX_JSON_PARAMETER_DEPTH)
    const depth65 = '['.repeat(MAX_JSON_PARAMETER_DEPTH + 1) + ']'.repeat(MAX_JSON_PARAMETER_DEPTH + 1)
    expect(validateBigQueryScalarValue('JSON', depth64)).toBeUndefined()
    expect(validateBigQueryScalarValue('JSON', depth65)).toContain('64')
  })

  it('Nit6: BigQueryCostHygieneService skips no-op republish and setModelMarkers when hints are unchanged', async () => {
    const setMarkers = vi.fn()
    const sql = 'SELECT id FROM analytics.events'
    const model = {
      uri: { toString: () => 'file:///tab-noop.sql' },
      getValue: () => sql,
      getVersionId: () => 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} }),
      getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 })
    }
    const conn = { id: 'conn-1', generation: 1, server: 'proj', providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj' } }
    const service = new BigQueryCostHygieneService({
      api: {
        languageLookup: async () => ({
          ok: true,
          value: {
            index: 'ready',
            answers: [{
              state: 'ready',
              path: ['proj', 'analytics', 'events'],
              object: { name: 'events', kind: 'bqTable', detailed: true, partitioning: 'DAY on event_date', requirePartitionFilter: true, bytes: 200 * MiB },
              items: [{ name: 'event_date', kind: 'bqColumn' }, { name: 'id', kind: 'bqColumn' }],
              truncated: false
            }]
          }
        })
      },
      documents: {
        get: () => ({ id: 'tab-noop', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }) as never,
        getModel: () => model as never,
        getSnapshot: () => ({ documents: [{ id: 'tab-noop', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }] }) as never,
        subscribe: () => () => {},
        revealLine: () => true,
        revision: () => 1
      },
      connections: { get: () => conn as never, isLive: () => true, subscribe: () => () => {} },
      settings: { get: k => defaultSettings[k], subscribe: () => () => {} },
      monaco: { MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 } as never, editor: { setModelMarkers: setMarkers, getEditors: () => [] } as never } as never
    })
    const publishes = vi.fn()
    service.subscribe(publishes)
    await service.refreshTab('tab-noop')
    expect(setMarkers).toHaveBeenCalledTimes(1)
    expect(publishes).toHaveBeenCalledTimes(1)

    // Re-running with identical hints triggers 0 extra setModelMarkers and 0 extra publishes!
    await service.refreshTab('tab-noop')
    expect(setMarkers).toHaveBeenCalledTimes(1)
    expect(publishes).toHaveBeenCalledTimes(1)
    service.dispose()
  })

  it('Perf1 & Perf2: debounces 50 rapid keystrokes to 1 extraction with 0 redundant publishes, caps live scan at 250K, and measures 250K & 1M char timings', () => {
    // 1. Debounced keystroke churn test (50 rapid edits, shape unchanged -> 1 scheduled timer, 0 store publishes!)
    let sql = 'SELECT @region FROM ds.t WHERE id = 1'
    let onContent: (() => void) | undefined
    const model = {
      getValue: () => sql,
      getValueLength: () => sql.length,
      isDisposed: () => false,
      onDidChangeContent: (cb: () => void) => { onContent = cb; return { dispose: () => { onContent = undefined } } }
    }
    const docs = {
      get: () => ({ id: 'tab-perf', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-perf', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    let scheduledCount = 0
    let lastCb: (() => void) | undefined
    const params = new BigQueryParameterService(docs, {
      debounceMs: 250,
      schedule: cb => { scheduledCount++; lastCb = cb; return scheduledCount as unknown as ReturnType<typeof setTimeout> }
    })
    const publishSpy = vi.fn()
    params.subscribe(publishSpy)

    for (let i = 0; i < 50; i++) {
      sql = `SELECT @region FROM ds.t WHERE id = ${i + 2}`
      onContent?.()
    }
    expect(publishSpy).toHaveBeenCalledTimes(0)
    lastCb?.()
    // Parameter shape (@region) did NOT change across 50 edits -> 0 redundant publishes!
    expect(publishSpy).toHaveBeenCalledTimes(0)

    // Adding a new parameter @tenant DOES change shape -> exactly 1 publish after debounce!
    sql = 'SELECT @region, @tenant FROM ds.t WHERE id = 99'
    onContent?.()
    lastCb?.()
    expect(publishSpy).toHaveBeenCalledTimes(1)
    expect(params.stateFor('tab-perf')?.count).toBe(2)

    // 2. Live background extraction skips >250K docs while buildForSql still works synchronously on demand!
    const over250k = 'SELECT @big_param, ' + '/* pad */ '.repeat(26_000) + '1'
    expect(over250k.length).toBeGreaterThan(250_000)
    sql = over250k
    onContent?.()
    lastCb?.()
    expect(params.stateFor('tab-perf')?.count).toBe(0)
    params.updateBinding('tab-perf', 'named:big_param', { type: 'STRING', value: 'ok' })
    const onDemand = params.buildForSql('tab-perf', over250k)
    expect(onDemand.ok).toBe(true)
    params.dispose()

    // 3. Benchmark timings at 250K and 1M chars
    const chunk = "SELECT a, b, 'str', /* cmt */ 123 FROM ds.tbl WHERE x = @p1 AND y = @p2;\n"
    const sql250k = chunk.repeat(Math.ceil(250_000 / chunk.length)).slice(0, 250_000)
    const sql1m = chunk.repeat(Math.ceil(1_000_000 / chunk.length)).slice(0, 1_000_000)
    // Warmup
    extractGoogleSqlParameters(sql250k.slice(0, 10_000))
    const t0 = performance.now()
    const r250 = extractGoogleSqlParameters(sql250k)
    const ms250 = performance.now() - t0
    const t1 = performance.now()
    const r1m = extractGoogleSqlParameters(sql1m)
    const ms1m = performance.now() - t1
    expect(r250.named.map(p => p.name)).toEqual(['p1', 'p2'])
    expect(r1m.named.map(p => p.name)).toEqual(['p1', 'p2'])
    console.info(`[BQ-Param-Bench] 250K chars: ${ms250.toFixed(2)} ms | 1M chars: ${ms1m.toFixed(2)} ms`)
    expect(ms250).toBeLessThan(500)
    expect(ms1m).toBeLessThan(2_000)
  })

  it('Adversarial follow-ups (M1, L4, L5): BOOL NULL/ARRAY toggle resets unset cleanly, Spend dedup is case-insensitive on project/location, and MERGE ignores CASE WHEN inside THEN UPDATE SET', async () => {
    // M1: BOOL + NULL on -> off resets unset cleanly (never displays "false" while rejecting "")
    const model = { getValue: () => 'SELECT @flag', getValueLength: () => 12, isDisposed: () => false, onDidChangeContent: () => ({ dispose: () => {} }) }
    const docs = {
      get: () => ({ id: 'tab-bool', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-bool', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    params.updateBinding('tab-bool', 'named:flag', { type: 'BOOL' })
    params.updateBinding('tab-bool', 'named:flag', { isNull: true })
    expect(params.stateFor('tab-bool')?.rows[0].unset).toBe(false)
    expect(params.buildForSql('tab-bool', 'SELECT @flag').ok).toBe(true)

    // Toggling NULL back off with empty scalar value resets `set` to false so the select shows unselected placeholder, not "false"
    params.updateBinding('tab-bool', 'named:flag', { isNull: false })
    expect(params.stateFor('tab-bool')?.rows[0].unset).toBe(true)
    expect(params.stateFor('tab-bool')?.rows[0].binding.set).toBe(false)
    expect(params.buildForSql('tab-bool', 'SELECT @flag')).toEqual({ ok: false, error: 'Parameter @flag has no value' })

    // Same for ARRAY on -> off on BOOL with empty scalar value
    params.updateBinding('tab-bool', 'named:flag', { isArray: true })
    params.updateBinding('tab-bool', 'named:flag', { isArray: false })
    expect(params.stateFor('tab-bool')?.rows[0].unset).toBe(true)
    expect(params.stateFor('tab-bool')?.rows[0].binding.set).toBe(false)
    params.dispose()

    // L4: Spend dedup key is case-insensitive on project and location (us vs US), case-sensitive on jobId
    const nowMs = new Date(2026, 11, 14, 17, 0, 0).getTime()
    const spend = new BigQuerySpendService({ now: () => nowMs, enableTimers: false })
    expect(spend.recordJob({ project: 'My-Proj', location: 'us', jobId: 'Job_Abc', bytesBilled: 2 * GiB, completedAt: nowMs })).toBe(true)
    expect(spend.recordJob({ project: 'my-proj', location: 'US', jobId: 'Job_Abc', bytesBilled: 2 * GiB, completedAt: nowMs })).toBe(false)
    expect(spend.recordJob({ project: 'my-proj', location: 'US', jobId: 'job_abc', bytesBilled: 1 * GiB, completedAt: nowMs })).toBe(true)
    expect(spend.getSnapshot().jobCount).toBe(2)
    expect(spend.getSnapshot().totalBytesBilled).toBe(3 * GiB)
    spend.dispose()

    // L5: CASE WHEN ... AND t.event_date ... THEN inside MERGE ... THEN UPDATE SET must NOT suppress unfiltered-partition hint!
    const lookup = makeLookup({
      'proj.ds.events': {
        object: { name: 'events', kind: 'bqTable', detailed: true, partitioning: 'DAY on event_date', requirePartitionFilter: true, bytes: 200 * MiB },
        columns: ['event_date', 'id', 'flag', 'val']
      },
      'proj.ds.src': {
        object: { name: 'src', kind: 'bqTable', detailed: true, bytes: 1 * MiB },
        columns: ['id', 'val']
      }
    })
    const mergeWithCaseSet = `
      MERGE ds.events t USING ds.src s ON t.id = s.id
      WHEN MATCHED THEN UPDATE SET val = CASE WHEN t.flag = 1 AND t.event_date = '2026-01-01' THEN s.val ELSE t.val END
    `
    const hints = await analyzeBigQueryCostHygiene(mergeWithCaseSet, { project: 'proj', dataset: 'ds' }, lookup)
    expect(hints.map(h => h.code)).toContain('unfiltered-partition')
  })
})
