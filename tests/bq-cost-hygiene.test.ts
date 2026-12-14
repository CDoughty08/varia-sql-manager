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
import { BigQueryParameterService } from '../src/renderer/src/bigquery/BigQueryParameterService'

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
})
