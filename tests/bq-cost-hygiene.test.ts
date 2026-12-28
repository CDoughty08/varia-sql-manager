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
  analyzeBigQueryCostHygieneResult,
  COST_HYGIENE_MAX_HINTS,
  parseClusteringColumns,
  parsePartitionColumn
} from '../src/shared/googlesql/cost-hygiene'
import { optionsAllow } from '../src/shared/ipc/methods'
import { bigQueryJobSettledEventSchema, queryResultSchema } from '../src/shared/ipc/port-messages'
import { forwardBigQueryJobSettled } from '../src/main/bigquery-job-settled'
import { requestSchemas } from '../src/main/validation'
import type { IndexLookup } from '../src/shared/completion/model'
import type { LanguageLookupAnswer, LanguageLookupObject, LanguageLookupPath } from '../src/shared/language-lookup'
import type { CommandHandler } from '../src/renderer/src/core/commands'
import { EventBus } from '../src/renderer/src/core/events'
import { queryContribution } from '../src/renderer/src/contributions/query'
import { workbenchFixture } from './fixtures/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import BigQueryCostChip, { costChip } from '../src/renderer/src/BigQueryCostChip'
import { mayChangeSessionNames } from '../src/shared/googlesql/session-names'
import ParameterPopover from '../src/renderer/src/bigquery/ParameterPopover'
import { BigQuerySpendService, formatTodaySpendLabel } from '../src/renderer/src/bigquery/BigQuerySpendService'
import {
  BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY,
  BigQueryParameterService,
  positionalOffsetBefore,
  wireBigQueryParameterBlockHandler
} from '../src/renderer/src/bigquery/BigQueryParameterService'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { BigQueryCostHygieneService, type BigQueryCostHygieneDeps } from '../src/renderer/src/bigquery/BigQueryCostHygieneService'
import { SqlQuickFixService } from '../src/renderer/src/editor/sql-quick-fixes'
import { BigQueryCostService, costOptOut } from '../src/renderer/src/services/bigquery-cost'
import { QueryService, type QueryState } from '../src/renderer/src/services/queries'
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
    expect(validateBigQueryParameter({ type: 'STRING', isArray: true, arrayValues: [''] })).toBeUndefined()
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
    // Quick Fix is the editor's; the badge's list has a button instead.
    expect([starHint.detail.includes('Quick Fix'), starHint.editorDetail]).toEqual([false, 'Use Quick Fix to expand.'])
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

  it('keeps wide-table warnings but only offers edits for supported star shapes', async () => {
    const catalog = makeLookup({
      'proj.ds.a': { object: { name: 'a', kind: 'bqTable', detailed: true, bytes: 100 * MiB }, columns: wideColumns },
      'proj.ds.b': { object: { name: 'b', kind: 'bqTable', detailed: true }, columns: ['event_date', 'k'] },
      'proj.ds.c': { object: { name: 'c', kind: 'bqTable', detailed: true }, columns: ['k'] },
      'proj.other.a': { object: { name: 'a', kind: 'bqTable', detailed: true }, columns: ['other_id'] }
    })
    const nested = ' FROM proj.ds.a CROSS JOIN (proj.ds.b JOIN proj.ds.c USING (k))'
    for (const [sql, editable] of [
      ['SELECT *' + nested, false],
      ['SELECT a.*' + nested, true],
      ['SELECT * FROM proj.ds.a JOIN proj.ds.b USING (event_date)', true],
      ['SELECT * REPLACE () FROM proj.ds.a', false],
      ['SELECT * REPLACE (1 AS tenant_id) FROM proj.ds.a', true],
      ['SELECT * FROM proj.ds.a CROSS JOIN proj.other.a', false],
      ['SELECT * FROM proj.ds.a AS x CROSS JOIN proj.other.a AS y', true]
    ] as const) {
      const hints = await analyzeBigQueryCostHygiene(sql, {}, catalog)
      expect(hints.map(h => [h.code, !!h.starSite]), sql).toEqual([['select-star-wide', editable]])
    }
  })

  it('distinguishes implicit UNNEST from a same-named wide catalog table', async () => {
    const catalog = makeLookup({
      'proj.ds.sales': { object: { name: 'sales', kind: 'bqTable', detailed: true }, columns: ['items', 'items.id', 'items.price'] },
      'proj.sales.items': { object: { name: 'items', kind: 'bqTable', detailed: true, bytes: 100 * MiB }, columns: wideColumns }
    })
    for (const [source, editable] of [
      ['proj.ds.sales', false], ['proj.ds.sales AS SaLeS', false],
      ['proj.ds.sales AS `sal\\x65s`', false], ['proj.ds.sales AS orders', true]
    ] as const) {
      for (const sql of [
        `SELECT i.* FROM ${source}, sales.items AS i`,
        `SELECT ARRAY(SELECT AS STRUCT i.* FROM sales.items AS i) FROM ${source}`
      ]) {
        const hints = await analyzeBigQueryCostHygiene(sql, { project: 'proj' }, catalog)
        expect(hints.map(h => [h.code, !!h.starSite]), sql).toEqual(editable ? [['select-star-wide', true]] : [])
      }
    }
  })

  it('limits the wide advisory to the unambiguous statement after an escaped identifier', async () => {
    const catalog = makeLookup({
      'proj.ds.orx64ers': { object: { name: 'orx64ers', kind: 'bqTable', detailed: true, bytes: 100 * MiB }, columns: wideColumns }
    })
    const sql = 'SELECT * FROM `proj.ds.or\\x64ers`; SELECT * FROM `proj.ds.orx64ers`'
    const hints = await analyzeBigQueryCostHygiene(sql, { project: 'proj' }, catalog)
    expect(hints.map(h => [h.code, !!h.starSite])).toEqual([['select-star-wide', true]])
    expect(hints[0].span.start).toBe(sql.lastIndexOf('*'))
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

describe('Today\'s BigQuery Spend Counter', () => {
  it('offers the palette\'s Reset Today\'s Spend only when something was counted, so it is never the first row a fresh palette runs', () => {
    const fixture = workbenchFixture()
    const spend = new BigQuerySpendService({ now: () => new Date(2026, 11, 14, 10).getTime() })
    const handlers = new Map<string, CommandHandler>()
    const disposable = queryContribution({ ...fixture, bigQuerySpend: spend, commands: { register: (id: string, handler: CommandHandler) => { handlers.set(id, handler); return { dispose: () => {} } } } } as never, fixture.api)
    const reset = handlers.get('bigquery.resetTodaySpend')!
    expect(reset.when?.()).toBe(false)
    expect(reset.unavailable?.()).toBe('No BigQuery spend has been counted today.')
    spend.recordJob({ connectionId: 'conn-1', project: 'proj-a', jobId: 'varia_1', bytesBilled: 1024, completedAt: new Date(2026, 11, 14, 10).getTime() })
    expect(reset.when?.()).toBe(true)
    void reset.run()
    expect(spend.getSnapshot().totalBytesBilled).toBe(0)
    expect(reset.when?.()).toBe(false)
    disposable.dispose()
    fixture.dispose()
  })
  it('accumulates only top-level jobs (parentJobId == null), deduplicates by (project, jobId), honors Bytes only, and supports Reset Today', () => {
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

  it('ignores detached, superseded, and incomplete stub events so terminal completion records real spend without falling back to bytesProcessed', () => {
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

  it('caps recentJobs at 25 while preserving O(1) running totals across more than 25 jobs', () => {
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

describe('BigQuery parameter validation, statement mapping, and cost-hygiene edge cases', () => {
  it('validates DATE years 0001-0099 accurately and rejects hex literals in FLOAT64', () => {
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

  it('maps Statement 2 positional ? to pos:1 via lineMap and selection, preserves bindings on disconnect/reconnect to the same project, clears on project switch, and enforces renderer bounds', () => {
    const fullSql = 'SELECT ? AS first_val;\nSELECT ? AS second_val;'
    expect(positionalOffsetBefore(fullSql, 2, 1)).toBe(1)

    let currentConn: string | undefined = 'conn-dev-1'
    const connMap = new Map<string, { id: string; targetId: string; server: string; options: { provider: 'bigquery'; project: string } }>([
      ['conn-dev-1', { id: 'conn-dev-1', targetId: 'target-dev', server: 'proj-dev', options: { provider: 'bigquery', project: 'proj-dev' } }],
      ['conn-dev-2', { id: 'conn-dev-2', targetId: 'target-dev', server: 'proj-dev', options: { provider: 'bigquery', project: 'proj-dev' } }],
      ['conn-prod', { id: 'conn-prod', targetId: 'target-prod', server: 'proj-prod', options: { provider: 'bigquery', project: 'proj-prod' } }]
    ])
    const docListeners = new Set<() => void>()
    const connListeners = new Set<() => void>()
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
    const connections = {
      get: (id: string) => connMap.get(id) as never,
      subscribe: (cb: () => void) => { connListeners.add(cb); return () => { connListeners.delete(cb) } }
    }
    const params = new BigQueryParameterService(docs, { connections })
    expect(params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2 })).toMatchObject({ ok: false, reason: 'unset', parameterKey: 'pos:1' })
    params.updateBinding('tab-1', 'pos:1', { type: 'INT64', value: 'oops' })
    expect(params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2 })).toMatchObject({ ok: false, reason: 'invalid', parameterKey: 'pos:1' })
    params.updateBinding('tab-1', 'pos:0', { type: 'STRING', value: 'secret-first' })
    params.updateBinding('tab-1', 'pos:1', { type: 'INT64', value: '777' })

    // Statement 2 via lineMap maps its `?` to pos:1 ('777'), not pos:0 ('secret-first').
    const stmt2ByLineMap = params.buildForSql('tab-1', 'SELECT ? AS second_val;', {
      startLine: 2,
      startColumn: 1,
      lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }]
    })
    expect(stmt2ByLineMap.ok).toBe(true)
    if (stmt2ByLineMap.ok) {
      expect(stmt2ByLineMap.parameters).toEqual([{ type: 'INT64', value: '777' }])
    }

    // Selection Execute starting at line 2 col 1 also maps `?` to pos:1 ('777').
    const stmt2BySelection = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(stmt2BySelection.ok).toBe(true)
    if (stmt2BySelection.ok) {
      expect(stmt2BySelection.parameters).toEqual([{ type: 'INT64', value: '777' }])
    }

    // Enforce maxCount (128) and maxNameChars (128) in buildForSql.
    const tooManySql = `SELECT ${Array.from({ length: 129 }, (_, i) => `@p${i}`).join(', ')}`
    const tooMany = params.buildForSql('tab-1', tooManySql)
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.error).toContain('128')

    const overlongName = 'a'.repeat(129)
    const badName = params.buildForSql('tab-1', `SELECT @${overlongName}`)
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.error).toContain('128')

    // Disconnect and reconnect to the same project preserves bindings through the wired connections path.
    currentConn = undefined
    for (const cb of docListeners) cb()
    const whileDisconnected = params.buildForSql('tab-1', 'SELECT ? AS first_val;', { startLine: 1, startColumn: 1 })
    expect(whileDisconnected.ok).toBe(true)

    currentConn = 'conn-dev-2'
    for (const cb of docListeners) cb()
    const afterSameProjectReconnect = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(afterSameProjectReconnect.ok).toBe(true)
    if (afterSameProjectReconnect.ok) {
      expect(afterSameProjectReconnect.parameters).toEqual([{ type: 'INT64', value: '777' }])
    }

    // Switching to a different project/target clears session-only bindings back to unset.
    currentConn = 'conn-prod'
    for (const cb of docListeners) cb()
    const afterSwitch = params.buildForSql('tab-1', 'SELECT ? AS second_val;', { startLine: 2, startColumn: 1 })
    expect(afterSwitch.ok).toBe(false)
    if (!afterSwitch.ok) {
      expect(afterSwitch.error).toBe('Positional parameter #2 has no value')
    }
    params.dispose()
  })

  it('handles CASE WHEN in WHERE/ON, excludes HAVING/QUALIFY from partition pruning, and supports 3/4-part column qualifiers', async () => {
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

    // CASE WHEN inside JOIN ON must not truncate ON before `event_date`.
    const caseInOn = 'SELECT e.tenant_id FROM analytics.events e JOIN analytics.other o ON CASE WHEN e.amount > 0 THEN 1 ELSE 0 END = 1 AND e.event_date = o.d'
    expect(await analyzeBigQueryCostHygiene(caseInOn, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])

    // HAVING and QUALIFY do not satisfy partition filter (must still flag unfiltered-partition).
    const havingOnly = 'SELECT event_date, COUNT(*) FROM analytics.events GROUP BY event_date HAVING event_date >= "2026-01-01"'
    expect((await analyzeBigQueryCostHygiene(havingOnly, { project: 'proj', dataset: 'analytics' }, lookup)).map(h => h.code)).toContain('unfiltered-partition')

    const qualifyOnly = 'SELECT event_date FROM analytics.events QUALIFY event_date = "2026-01-01"'
    expect((await analyzeBigQueryCostHygiene(qualifyOnly, { project: 'proj', dataset: 'analytics' }, lookup)).map(h => h.code)).toContain('unfiltered-partition')

    // 3-part (`analytics.events.event_date`) and 4-part (`proj.analytics.events.event_date`) qualifiers satisfy partition filter.
    const threePart = 'SELECT amount FROM analytics.events WHERE analytics.events.event_date = "2026-01-01"'
    expect(await analyzeBigQueryCostHygiene(threePart, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])

    const fourPart = 'SELECT amount FROM proj.analytics.events WHERE proj.analytics.events.event_date = "2026-01-01"'
    expect(await analyzeBigQueryCostHygiene(fourPart, { project: 'proj', dataset: 'analytics' }, lookup)).toEqual([])
  })

  function wideTableAdvisory(sql: string) {
    const wide210 = Array.from({ length: 210 }, (_, i) => ({ name: `col_${i}`, kind: 'bqColumn' as const, type: 'STRING', nullable: true }))
    let modelText = sql, execution = 0, namesChanged = false, state: QueryState = {}
    let changed!: () => void
    let approve: (() => void) | undefined
    const notify = vi.fn()
    const applyEdits = vi.fn()
    const revealLine = vi.fn(() => true)
    let waiting: string | undefined
    const model = {
      uri: { toString: () => 'file:///tab-1.sql' },
      getValue: () => modelText,
      getLanguageId: () => 'googlesql',
      getValueLength: () => modelText.length,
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
    const editor = { getModel: () => model, pushUndoStop: vi.fn(), executeEdits: applyEdits }
    const deps: BigQueryCostHygieneDeps = {
      queries: { getSnapshot: () => ({ 'tab-1': state }), executionVersion: () => execution, sessionLocation: () => undefined, sessionNamesChanged: () => namesChanged,
        subscribe: fn => { changed = fn; return () => {} } },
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
        revealLine,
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
          getEditors: () => [editor]
        } as never
      } as never,
      notify,
      holds: tabId => waiting === tabId
    }
    const quick = new SqlQuickFixService({
      api: deps.api, documents: deps.documents, connections: deps.connections, monaco: deps.monaco,
      notify: toast => { approve = toast.actions?.[0].run }
    })
    const confirmExpandStar = vi.fn((args: object) => quick.runExpandStarConfirm(args))
    const service = new BigQueryCostHygieneService({ ...deps, confirmExpandStar })
    return {
      service, confirmExpandStar, notify, applyEdits, revealLine,
      setWaiting(tabId?: string) { waiting = tabId },
      replace(text: string) { modelText = text },
      approve() { expect(approve).toBeDefined(); approve!() },
      execute(next: QueryState, changesNames = mayChangeSessionNames(modelText)) { execution++; namesChanged ||= changesNames; state = next; changed() },
      dispose() { service.dispose(); quick.dispose() }
    }
  }

  it('routes Expand SELECT * on >200-column tables through confirmation and notifies on failure', async () => {
    const { service, confirmExpandStar, notify, applyEdits, replace, revealLine, setWaiting, approve, dispose } = wideTableAdvisory('SELECT * FROM analytics.huge_table')
    const first = await service.refreshTab('tab-1')
    const hints = await service.refreshTab('tab-1')
    const starHint = hints.find(h => h.code === 'select-star-wide')!
    expect(starHint).toBeDefined()
    expect(starHint).toBe(first.find(h => h.code === 'select-star-wide'))

    // Its query waits at its cost prompt: the Query Bar's Show in editor and Expand SELECT * leave its text and caret be.
    setWaiting('tab-1')
    service.revealHint('tab-1', starHint)
    expect(revealLine).not.toHaveBeenCalled()
    expect(await service.expandStarHint('tab-1', starHint)).toBe(false)
    expect(confirmExpandStar).not.toHaveBeenCalled()
    // A prompt that opens while the columns are looked up holds it too.
    setWaiting()
    const racing = service.expandStarHint('tab-1', starHint)
    setWaiting('tab-1')
    expect(await racing).toBe(false)
    expect(confirmExpandStar).not.toHaveBeenCalled()
    expect(applyEdits).not.toHaveBeenCalled()
    setWaiting()
    service.revealHint('tab-1', starHint)
    expect(revealLine).toHaveBeenCalledOnce()

    // >200 columns MUST go through confirmExpandStar, NOT blindly splice!
    const expanded = await service.expandStarHint('tab-1', starHint)
    expect(expanded).toBe(false)
    expect(confirmExpandStar).toHaveBeenCalledTimes(1)
    expect(applyEdits).not.toHaveBeenCalled()

    // A confirmation offered before the prompt opened cannot edit behind it either.
    setWaiting('tab-1')
    approve()
    expect(applyEdits).not.toHaveBeenCalled()
    setWaiting()

    // Changed SQL with no star notifies user instead of failing silently
    replace('SELECT 1')
    const failed = await service.expandStarHint('tab-1', starHint)
    expect(failed).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    dispose()
  })

  it.each(['huge_table', 'analytics.huge_table'])('retires the wide-table action and pending toast after a session change for %s', async table => {
    const fx = wideTableAdvisory(`SELECT * FROM ${table}; SET @@dataset_id = 'other'`)
    const first = await fx.service.refreshTab('tab-1')
    const hint = first.find(h => h.code === 'select-star-wide')!
    expect(hint).toBeDefined()
    await fx.service.expandStarHint('tab-1', hint)
    fx.execute({ bigQuerySession: { connectionId: 'conn-1',
      info: { defaultDataset: 'other', tempTableCount: 0, tempTables: [], transaction: 'none' } } })
    fx.approve()
    expect(fx.applyEdits).not.toHaveBeenCalled()
    expect(fx.service.getSnapshot().get('tab-1')?.hints ?? []).toEqual([])
    expect(await fx.service.expandStarHint('tab-1', hint)).toBe(false)
    expect(await fx.service.refreshTab('tab-1')).toEqual([])
    expect(fx.confirmExpandStar).toHaveBeenCalledOnce()
    fx.dispose()
  })

  it('keeps its hints across runs that leave the session alone, and says so when a run may have changed what a name means', async () => {
    const fx = wideTableAdvisory('SELECT * FROM analytics.huge_table')
    const session = { connectionId: 'conn-1', info: { tempTables: [], tempTableCount: 0, transaction: 'none' as const } }
    const [hint] = await fx.service.refreshTab('tab-1')
    expect(hint.code).toBe('select-star-wide')
    const before = fx.service.getSnapshot()
    // Running, then done in a session of its own: nothing is taken away or checked again, so nothing blinks.
    fx.execute({ running: { queryId: 'run-1', connectionId: 'conn-1', startedAt: 1 } })
    expect(fx.service.getSnapshot()).toBe(before)
    fx.execute({ bigQuerySession: session })
    expect(fx.service.getSnapshot()).toBe(before)
    expect(await fx.service.refreshTab('tab-1')).toEqual([hint])
    // A run that set another default: the short name is not checked, and the state says so instead of going quiet.
    fx.execute({ bigQuerySession: session }, true)
    expect(await fx.service.refreshTab('tab-1')).toEqual([])
    expect(fx.service.getSnapshot().get('tab-1')).toEqual({ hints: [], totalHints: 0, truncated: false, limited: true })
    // A full name needs no default.
    fx.replace('SELECT * FROM proj.analytics.huge_table')
    expect((await fx.service.refreshTab('tab-1')).map(h => h.code)).toEqual(['select-star-wide'])
    expect(fx.service.getSnapshot().get('tab-1')?.limited).toBeUndefined()
    // Later runs change nothing more, so what is shown stays through them, with hints and without.
    for (const text of ['SELECT * FROM proj.analytics.huge_table, orders', 'SELECT * FROM orders']) {
      fx.replace(text)
      await fx.service.refreshTab('tab-1')
      const shown = fx.service.getSnapshot()
      expect(shown.get('tab-1')?.limited).toBe(true)
      fx.execute({ bigQuerySession: session, running: { queryId: 'run-2', connectionId: 'conn-1', startedAt: 2 } })
      expect(fx.service.getSnapshot()).toBe(shown)
      fx.execute({ bigQuerySession: { ...session } })
      expect(fx.service.getSnapshot()).toBe(shown)
    }
    fx.dispose()
  })

  it.each([
    ['SELECT * FROM `p.d.t` t, t.items', false],
    ['SELECT * FROM p.d.t, t.items, items.parts', false],
    ['SELECT * FROM `p.d.t` AS T CROSS JOIN t.items AS i LEFT JOIN i.parts', false],
    ['SELECT * FROM `p.d.t` t, UNNEST(t.items) AS i, i.parts', false],
    ['SELECT * FROM (SELECT * FROM `p.d.t`) x, x.items', false],
    ['WITH c AS (SELECT * FROM `p.d.t`) SELECT * FROM c, c.items', false],
    ['SELECT (SELECT COUNT(*) FROM t.items) FROM `p.d.t` t', false],
    ['SELECT ARRAY(SELECT AS STRUCT * FROM t.items) FROM `p.d.t` t', false],
    ['SELECT a FROM `p.d.t` t WHERE EXISTS (SELECT 1 FROM t.items WHERE (SELECT COUNT(*) FROM t.parts) > 1)', false],
    ['SELECT a IS DISTINCT FROM b FROM `p.d.t` t', false],
    ['SELECT *, a IS NOT DISTINCT FROM b FROM `p.d.t` t', false],
    ['SELECT * FROM `p.d.t` t JOIN `p.d.u` u ON t.a IS NOT DISTINCT FROM u.a', false],
    // Words that follow an array or a table, and the stages of a pipe, name no table.
    ['SELECT * FROM p.d.t t, UNNEST(t.items) AS i WITH OFFSET pos', false],
    ['SELECT * FROM p.d.t t, UNNEST(t.items) AS i WITH OFFSET AS pos, i.parts', false],
    ['SELECT * FROM p.d.t t, UNNEST(t.items) WITH OFFSET', false],
    ['SELECT * FROM p.d.t t, t.items AS i WITH OFFSET pos', false],
    ['SELECT * FROM p.d.t t, t.items WITH OFFSET', false],
    ['SELECT ARRAY(SELECT x FROM UNNEST(t.items) AS x WITH OFFSET off ORDER BY off) FROM p.d.t t', false],
    ['SELECT * FROM p.d.t t LEFT JOIN UNNEST(t.items) AS i WITH OFFSET AS off ON TRUE', false],
    ['SELECT * FROM p.d.t AS t PIVOT(SUM(a) FOR b IN (1, 2)) AS x', false],
    ['SELECT * FROM (SELECT * FROM p.d.t) AS x TABLESAMPLE SYSTEM (10 PERCENT)', false],
    // The alias after PIVOT or UNPIVOT names its rows.
    ['SELECT t.y FROM p.d.t t UNPIVOT INCLUDE NULLS (x FOR y IN (q, r)) v, v.items', false],
    ['SELECT * FROM p.d.t t PIVOT(SUM(a) FOR b IN (1, 2)) AS v, v.items', false],
    ['SELECT 1 FROM p.d.t t PIVOT(SUM(a) FOR b IN (1, 2)) UNPIVOT(x FOR y IN (q, r)) v JOIN v.items', false],
    ['SELECT 1 FROM (SELECT a FROM p.d.t) x PIVOT(SUM(a) FOR b IN (1, 2)) v, v.items', false],
    ['SELECT 1 FROM (p.d.t t JOIN p.d.u u ON t.a = u.a) PIVOT(SUM(a) FOR b IN (1, 2)) v, v.items', false],
    ['FROM p.d.t |> PIVOT(SUM(a) FOR b IN (1, 2)) AS v |> CROSS JOIN v.items', false],
    ['SELECT 1 FROM p.d.t t PIVOT(SUM(a) FOR b IN (1, 2)) v JOIN u ON TRUE', true],
    // LEFT(...) and RIGHT(...) in a join's condition start no join.
    ["SELECT * FROM p.d.t t JOIN p.d.u u ON LEFT(t.a, 1) = 'x' AND t.b = u.b", false],
    ['SELECT * FROM p.d.t t JOIN p.d.u u ON t.b = u.b AND RIGHT(t.a, 4) = u.code AND u.z = 1', false],
    ["SELECT * FROM p.d.t t JOIN p.d.u u ON LEFT(t.a, 1) = 'x' AND t.b = u.b LEFT JOIN u ON TRUE", true],
    ['SELECT * FROM (p.d.t t JOIN p.d.u u ON t.a = u.a), t.items', false],
    ['FROM p.d.t |> AGGREGATE COUNT(*) GROUP BY a', false],
    ['FROM p.d.t |> EXTEND a + 1 AS b, c AS d |> WHERE b > 1 |> ORDER BY b', false],
    ['FROM p.d.t |> DROP a, b |> RENAME c AS e, f AS g |> SET e = 1', false],
    ['FROM p.d.t |> DISTINCT |> LIMIT 5', false],
    ['FROM p.d.t |> AS x |> CROSS JOIN x.items AS i WITH OFFSET pos |> EXTEND pos AS n', false],
    ['FROM p.d.t t |> JOIN p.d.u u ON t.a = u.a |> AGGREGATE COUNT(*) AS n GROUP BY b', false],
    ['SELECT * FROM p.d.t t, UNNEST(t.items) AS i WITH OFFSET AS pos JOIN u ON TRUE', true],
    ['SELECT * FROM (p.d.t t JOIN u ON t.a = u.a)', true],
    ['SELECT * FROM p.d.t FOR SYSTEM_TIME AS OF CURRENT_TIMESTAMP(), t.items', false],
    ['SELECT * FROM p.d.t AS o FOR SYSTEM_TIME AS OF CURRENT_TIMESTAMP(), o.items', false],
    ['FROM p.d.t FOR SYSTEM_TIME AS OF CURRENT_TIMESTAMP() |> EXTEND a AS b, c', false],
    ['SELECT * FROM ((p.d.t t JOIN p.d.u u USING (a)) JOIN t.items ON TRUE)', false],
    ['SELECT a FROM ((t JOIN u USING (a)) JOIN p.d.u USING (b))', true],
    ['SELECT a FROM ((SELECT a FROM t))', true],
    ['FROM p.d.t |> WHERE a > 1 |> EXTEND a AS b, c |> LEFT JOIN u USING (a)', true],
    ['FROM t |> AGGREGATE COUNT(*)', true],
    // A temporary table named as one, and views that never get hints.
    ['SELECT q FROM _SESSION.tmp', false],
    ['SELECT q FROM `_session.tmp` JOIN _SESSION.other USING (q)', false],
    ['SELECT q FROM INFORMATION_SCHEMA.SCHEMATA', false],
    ['SELECT * FROM information_schema.`TABLES`', false],
    ['SELECT q FROM _SESSION.tmp JOIN d.u USING (q)', true],
    ['SELECT q FROM INFORMATION_SCHEMA', true],
    ['SELECT * FROM p.d.t t, UNNEST(t.items) AS i WITH OFFSET offset', false],
    ['SELECT * FROM p.d.t t, UNNEST(t.items) AS i WITH OFFSET offset JOIN u ON TRUE', true],
    // A table after all: another query's name, one declared later, a path quoted as one, and names around a derived table.
    ['SELECT 1 FROM `p.d.t` t; SELECT * FROM t.items', true],
    ['SELECT * FROM t.items, `p.d.t` t', true],
    ['SELECT * FROM `p.d.t` t, `t.items`', true],
    ['SELECT * FROM `p.d.t` t, (SELECT * FROM t.items)', true],
    ['SELECT a IS DISTINCT FROM b FROM t', true],
    ['SELECT * FROM `p.d.t` t JOIN u ON t.a IS DISTINCT FROM u.a', true]
  ])('says that tables are left out only for a table, not for an array or a comparison: %s', async (sql, limited) => {
    const seen: string[] = []
    const result = await analyzeBigQueryCostHygieneResult(sql, {}, async requests => { seen.push(...requests.map(r => r.path.join('.'))); return undefined }, { project: 'p', dataset: 'd' })
    expect(!!result.limited).toBe(limited)
    expect(seen.filter(path => !/^p\.d\.[tu]$/.test(path))).toEqual([])
  })

  it('gives the wide-table hints, with their Expand action, for a join on LEFT(...) or RIGHT(...)', async () => {
    const lookup = async (requests: readonly LanguageLookupPath[]): Promise<LanguageLookupAnswer[]> => requests.map(r => ({
      state: 'ready', path: [...r.path], truncated: false,
      object: { path: [...r.path], name: r.path[2], kind: 'bqTable', detailed: true, columnsCut: false, bytes: 200 * 1024 * 1024 },
      items: Array.from({ length: 20 }, (_, i) => ({ name: 'c' + i, kind: 'bqColumn' }))
    }))
    for (const on of ["LEFT(a.x, 1) = 'x' AND a.y = b.y", 'a.y = b.y AND RIGHT(a.x, 4) = b.code AND b.z = 1', 'a.y = LEFT(b.y, 2)']) {
      const { hints } = await analyzeBigQueryCostHygieneResult(`SELECT * FROM p.d.a a JOIN p.d.b b ON ${on}`, { project: 'p', dataset: 'd' }, lookup)
      expect(hints.map(h => [h.code, h.tableName, !!h.starSite]), on).toEqual([['select-star-wide', 'd.a', true], ['select-star-wide', 'd.b', true]])
    }
  })

  it('takes a filter through the alias after PIVOT as one on the table', async () => {
    const lookup = async (requests: readonly LanguageLookupPath[]): Promise<LanguageLookupAnswer[]> => requests.map(r => ({
      state: 'ready', path: [...r.path], truncated: false,
      object: { path: [...r.path], name: r.path[2], kind: 'bqTable', detailed: true, columnsCut: false, partitioning: 'DAY on day', requirePartitionFilter: true },
      items: [{ name: 'day', kind: 'bqColumn' }]
    }))
    for (const [where, codes] of [["v.day = '2026-01-01'", []], ['v.n = 1', ['unfiltered-partition']]] as const) {
      const { hints } = await analyzeBigQueryCostHygieneResult(`SELECT 1 FROM p.d.a a PIVOT(SUM(n) FOR b IN (1, 2)) v WHERE ${where}`, { project: 'p', dataset: 'd' }, lookup)
      expect(hints.map(h => h.code), where).toEqual(codes)
    }
  })

  it('checks the table joined after a null-safe comparison', async () => {
    const seen: string[] = []
    await analyzeBigQueryCostHygieneResult('SELECT 1 FROM a JOIN b ON a.x IS DISTINCT FROM b.x JOIN c ON TRUE', { project: 'p', dataset: 'd' },
      async requests => { seen.push(...requests.map(r => r.path.join('.'))); return undefined })
    expect(seen).toEqual(['p.d.a', 'p.d.b', 'p.d.c'])
  })

  it.each([
    ['SELECT 1 FROM a, UNNEST(a.x) AS i WITH OFFSET AS pos, b JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM a, UNNEST(a.x) AS i WITH OFFSET offset JOIN b ON b.x = offset JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM a, a.x WITH OFFSET offset, b JOIN c ON b.limit = c.order JOIN d ON TRUE LIMIT 5 OFFSET 2', ['p.d.a', 'p.d.b', 'p.d.c', 'p.d.d']],
    // Words that are names unless their clause follows.
    ['SELECT 1 FROM a, UNNEST(a.options) AS options JOIN b ON b.id = options.id JOIN c ON c.id = b.id', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM a, UNNEST(a.options) options, b, a.options options JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM a pivot JOIN b unpivot ON pivot.x = unpivot.x JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM options, pivot AS p JOIN unpivot ON TRUE', ['p.d.options', 'p.d.pivot', 'p.d.unpivot']],
    ['SELECT 1 FROM a PIVOT(SUM(x) FOR y IN (1, 2)) pivot JOIN b unpivot UNPIVOT EXCLUDE NULLS (x FOR y IN (q, r)) ON TRUE JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM a FOR SYSTEM_TIME AS OF CURRENT_TIMESTAMP() PIVOT(SUM(x) FOR y IN (1, 2)) AS q, q.items JOIN b ON TRUE', ['p.d.a', 'p.d.b']],
    ['SELECT 1 FROM a JOIN b ON LEFT(a.x, 3) = RIGHT(b.x, 3) LEFT JOIN (SELECT x FROM c) ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['FROM a |> WHERE x > 1 |> JOIN b USING (x) |> EXTEND y, z |> CROSS JOIN c', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (a JOIN b ON a.x = b.x) JOIN c ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM ((a JOIN b USING (x)) JOIN c USING (y))', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (((a JOIN b USING (x))) JOIN c USING (y))', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM ((a)) JOIN (b JOIN (c)) ON TRUE', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM ((SELECT x FROM a) AS i JOIN b USING (x)) JOIN c USING (x)', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (((SELECT x FROM a)) i JOIN ((SELECT x FROM b) UNION ALL (SELECT x FROM c)) USING (x))', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (FROM a |> WHERE x > 1) JOIN ((SELECT x FROM b) LIMIT 5) USING (x) JOIN c USING (x)', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (SELECT * FROM a) PIVOT(SUM(x) FOR y IN (1, 2)) AS q JOIN b USING (z) JOIN c USING (z)', ['p.d.a', 'p.d.b', 'p.d.c']],
    ['SELECT 1 FROM (SELECT * FROM a) UNPIVOT INCLUDE NULLS (x FOR y IN (q, r)) JOIN b USING (z) JOIN c USING (z)', ['p.d.a', 'p.d.b', 'p.d.c']]
  ])('goes on to the tables joined after an offset, a pipe stage or what is in parentheses: %s', async (sql, tables) => {
    const seen: string[] = []
    await analyzeBigQueryCostHygieneResult(sql, { project: 'p', dataset: 'd' }, async requests => { seen.push(...requests.map(r => r.path.join('.'))); return undefined })
    expect(seen.toSorted()).toEqual(tables)
  })

  it('counts the filter around a query in doubled parentheses, and reads thousands of them at once', async () => {
    const codes = async (sql: string) => (await analyzeBigQueryCostHygiene(sql, { project: 'proj', dataset: 'analytics' }, async requests => requests.map(({ path }): LanguageLookupAnswer => ({
      state: 'ready', path, object: { name: 'events', kind: 'bqTable', detailed: true, bytes: 200 * MiB, partitioning: 'DAY on event_date', requirePartitionFilter: true } as LanguageLookupObject,
      items: [{ name: 'event_date', kind: 'bqColumn', type: 'DATE', nullable: true }], truncated: false
    } as LanguageLookupAnswer)))).map(hint => hint.code)
    expect(await codes('SELECT id FROM ((SELECT id, event_date FROM events)) AS e')).toEqual(['unfiltered-partition'])
    for (const filtered of ["SELECT id FROM ((SELECT id, event_date FROM events)) AS e WHERE e.event_date = '2026-01-01'", "SELECT id FROM ((SELECT id, event_date FROM events) UNION ALL (SELECT 1, DATE '2026-01-01')) WHERE event_date = '2026-01-01'",
      "(SELECT id, event_date FROM events) |> WHERE event_date = '2026-01-01'"]) expect(await codes(filtered), filtered).toEqual([])
    const deep = 100_000, started = performance.now()
    await codes('SELECT 1 FROM ' + '('.repeat(deep) + 'events' + ')'.repeat(deep))
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('reads a filter past a name that looks like the start of a clause, and stops at the clause', async () => {
    const codes = async (sql: string) => (await analyzeBigQueryCostHygiene(sql, { project: 'proj', dataset: 'analytics' }, async requests => requests.map(({ path }): LanguageLookupAnswer => ({
      state: 'ready', path, object: { name: 'events', kind: 'bqTable', detailed: true, bytes: 200 * MiB, partitioning: 'DAY on event_date', requirePartitionFilter: true } as LanguageLookupObject,
      items: [{ name: 'event_date', kind: 'bqColumn', type: 'DATE', nullable: true }], truncated: false
    } as LanguageLookupAnswer)))).map(hint => hint.code)
    for (const filter of ['offset < 3', 'e.offset < 3', 'e.order = 1', 'e.limit > e.group', 'values > 3', 'options IS NULL', 'pivot = 1'])
      expect(await codes(`SELECT id FROM events e, UNNEST(e.items) i WITH OFFSET offset WHERE ${filter} AND e.event_date = '2026-01-01'`), filter).toEqual([])
    expect(await codes("SELECT id FROM events e JOIN proj.other.u ON u.offset = e.offset AND e.event_date = '2026-01-01' AND u.event_date = e.event_date")).toEqual([])
    for (const condition of ['u.id = options.id', 'pivot = unpivot', "LEFT(u.id, 3) = 'abc'", "'abc' = RIGHT(e.id, 3)"])
      expect(await codes(`SELECT id FROM events e JOIN proj.other.u ON ${condition} AND e.event_date = '2026-01-01' AND u.event_date = '2026-01-01'`), condition).toEqual([])
    expect(await codes('SELECT id FROM events e WHERE id > 1 ORDER BY event_date LIMIT 5 OFFSET 2')).toEqual(['unfiltered-partition'])
  })

  it('takes only the WHERE of a pipe for a filter, not the stages after it', async () => {
    const codes = async (sql: string) => (await analyzeBigQueryCostHygiene(sql, { project: 'proj', dataset: 'analytics' }, async requests => requests.map(({ path }): LanguageLookupAnswer => ({
      state: 'ready', path, object: { name: 'events', kind: 'bqTable', detailed: true, bytes: 200 * MiB, partitioning: 'DAY on event_date', requirePartitionFilter: true } as LanguageLookupObject,
      items: [{ name: 'event_date', kind: 'bqColumn', type: 'DATE', nullable: true }], truncated: false
    } as LanguageLookupAnswer)))).map(hint => hint.code)
    expect(await codes("FROM events |> WHERE event_date = '2026-01-01' |> AGGREGATE COUNT(*)")).toEqual([])
    expect(await codes('FROM events |> WHERE id > 1 |> AGGREGATE COUNT(*) AS n, MAX(event_date) AS last')).toEqual(['unfiltered-partition'])
    expect(await codes('FROM events |> WHERE id > 1 |> EXTEND event_date AS day')).toEqual(['unfiltered-partition'])
  })

  it.each([
    ['SELECT * FROM t', false],
    ['SELECT 1; SELECT 2', false],
    ['SELECT @@dataset_id', false],
    ["UPDATE t SET dataset_id = 'x' WHERE TRUE", false],
    ["-- CREATE TEMP TABLE t\nSELECT 'CALL p()', temp FROM t", false],
    ['CREATE TEMP FUNCTION f(x INT64) AS (x)', false],
    ["SET @@dataset_id = 'other'", true],
    ["set (@@dataset_project_id, x) = ('other', 1)", true],
    ["SET @@ dataset_id = 'other'", true],
    ['CREATE OR REPLACE TEMP /* it */ TABLE t AS SELECT 1', true],
    ['CREATE TEMPORARY TABLE t (a INT64)', true],
    ['CREATE TABLE _SESSION.t (a INT64)', true],
    ['CREATE TABLE `_SESSION.t` (a INT64)', true],
    ['SELECT 1; CALL sales.refresh()', true],
    ["EXECUTE IMMEDIATE 'SELECT 1'", true]
  ])('knows whether a run can change what a name means in its session: %s', (sql, changes) => {
    expect(mayChangeSessionNames(sql)).toBe(changes)
  })

  it('invalidates cached dry-run estimate bytes when parameter values change', async () => {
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

  it('preserves offline parameter bindings on initial connect, exposes globalError >128, clears preview on invalid params, and ignores CASE THEN declare ELSE', async () => {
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

describe('BigQuery parameters, spend, accessibility, and performance integration', () => {
  it('validates parentJobId on queryResultSchema and settled jobs on bigQueryJobSettledEventSchema', () => {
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

  it('blocks Execute on unset @email before queryExecute, forwards bound parameters once, and redacts parameterized errors in Query History', async () => {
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

    // 1. Unset @email returns ok: false from buildForSql, and is no error before it stops a run.
    expect(params.stateFor('tab-u')).toMatchObject({ hasErrors: false, unsetCount: 1, rows: [{ unset: true }] })
    expect(params.stateFor('tab-u')?.rows[0].error).toBeUndefined()
    expect(params.buildForSql('tab-u', sqlText)).toEqual({ ok: false, error: 'Parameter @email has no value', reason: 'unset', parameterKey: 'named:email' })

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
    expect(blockedMock).toHaveBeenCalledWith('tab-u', 'Parameter @email has no value', 'named:email')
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

  it('counts cancelled settled jobs, multi-target jobs, and remoteQuery reruns; dedups across connection handles; skips Job History Open Results', async () => {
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

    // 4. Same job under connection handle A then handle B counts once.
    expect(spend.recordJob({ connectionId: 'conn-A', project: 'proj-a', location: 'US', jobId: 'dedup_job', bytesBilled: 512 * MiB, completedAt: nowMs })).toBe(true)
    expect(spend.recordJob({ connectionId: 'conn-B', project: 'proj-a', location: 'US', jobId: 'dedup_job', bytesBilled: 512 * MiB, completedAt: nowMs })).toBe(false)
    expect(spend.getSnapshot().jobCount).toBe(5)

    // 5. Non-adopting query.attach (Job History > Open Results) does not increment Today's Spend.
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

  it('preserves typed parameter bindings across reconnect to the same project and clears only on target/project change', () => {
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

  it('handles MERGE ON/WHEN predicates and CTE/subquery outer WHERE predicates without false positives', async () => {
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

  it('preserves role="status" live region alongside separate hints button and exposes accessible error counts on ParameterPopover', () => {
    const estimateMap = new Map([['tab-1', { phase: 'estimate' as const, bytes: 100 * MiB }]])
    const hygieneMap = new Map([['tab-1', {
      hints: [{
        code: 'unfiltered-partition' as const, severity: 'info' as const,
        message: 'Unfiltered partition', detail: 'Add WHERE', span: { start: 0, end: 5 }, tableName: 'ds.events'
      }],
      totalHints: 1,
      truncated: false
    }]])
    const chip = () => renderToStaticMarkup(createElement(WorkbenchProvider, {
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
    const costHtml = chip()
    // Estimate stays inside its own role="status" live region, and hints badge is a separate button!
    expect(costHtml).toContain('role="status"')
    expect(costHtml).toContain('aria-label="Estimate:')
    expect(costHtml).toContain('<button')
    expect(costHtml).toContain('aria-label="Cost hygiene: 1 hint"')
    expect(costHtml).not.toContain('not checked')

    // With nothing it could check, the badge stays and says why.
    hygieneMap.set('tab-1', { hints: [], totalHints: 0, truncated: false, limited: true } as never)
    const limited = chip()
    expect(limited).toContain('aria-label="Cost hygiene: some tables not checked"')
    expect(limited).toMatch(/title="Tables written without their project are not checked: [^"]*project\.dataset\.table/)

    // ParameterPopover accessible name says how many have no value, which is no issue yet.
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
    expect(paramHtml).toContain('aria-label="Parameters (2) (2 unset)"')
    expect(paramHtml).not.toContain('data-has-errors')
    params.dispose()
  })

  it('forwards parameters to bigQueryDryRun in beforeExecute and Ctrl+Shift previewStatement', async () => {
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

  it('enforces JSON nesting depth cap of 64 matching backend MaxDepth = 64', () => {
    const depth64 = '['.repeat(MAX_JSON_PARAMETER_DEPTH) + ']'.repeat(MAX_JSON_PARAMETER_DEPTH)
    const depth65 = '['.repeat(MAX_JSON_PARAMETER_DEPTH + 1) + ']'.repeat(MAX_JSON_PARAMETER_DEPTH + 1)
    expect(validateBigQueryScalarValue('JSON', depth64)).toBeUndefined()
    expect(validateBigQueryScalarValue('JSON', depth65)).toContain('64')
  })

  it('skips no-op republish and setModelMarkers when cost-hygiene hints are unchanged', async () => {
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

  it('tells of the Quick Fix in the marker of a wide SELECT *, where the editor offers it', async () => {
    const setMarkers = vi.fn(), sql = 'SELECT * FROM analytics.events'
    const document = { id: 'tab-star', kind: 'sql', provider: 'bigquery', connectionId: 'conn-1', database: 'analytics' }
    const model = {
      uri: { toString: () => 'file:///tab-star.sql' }, getValue: () => sql, getVersionId: () => 1, isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} }), getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 })
    }
    const service = new BigQueryCostHygieneService({
      api: {
        languageLookup: async () => ({ ok: true, value: { index: 'ready', answers: [{
          state: 'ready', path: ['proj', 'analytics', 'events'], object: { name: 'events', kind: 'bqTable', detailed: true, bytes: 200 * MiB },
          items: Array.from({ length: 40 }, (_, index) => ({ name: `c${index}`, kind: 'bqColumn' as const })), truncated: false
        }] } })
      },
      documents: {
        get: () => document as never, getModel: () => model as never, getSnapshot: () => ({ documents: [document] }) as never,
        subscribe: () => () => {}, revealLine: () => true, revision: () => 1
      },
      connections: { get: () => ({ id: 'conn-1', generation: 1, server: 'proj', providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj' } }) as never, isLive: () => true, subscribe: () => () => {} },
      settings: { get: k => defaultSettings[k], subscribe: () => () => {} },
      monaco: { MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 } as never, editor: { setModelMarkers: setMarkers, getEditors: () => [] } as never } as never
    })
    await service.refreshTab('tab-star')
    const markers = setMarkers.mock.calls.at(-1)![2] as { code: string; message: string }[]
    expect(markers.find(marker => marker.code === 'select-star-wide')?.message).toMatch(/ Use Quick Fix to expand\.$/)
    service.dispose()
  })

  it('debounces rapid keystrokes to one extraction with zero redundant publishes when shape is unchanged and extracts on demand above 250K chars', () => {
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

    // 2. Live background extraction pauses above 250K chars (preserving prior rows as stale) while buildForSql works on demand.
    const over250k = 'SELECT @big_param, ' + '/* pad */ '.repeat(26_000) + '1'
    expect(over250k.length).toBeGreaterThan(250_000)
    sql = over250k
    onContent?.()
    lastCb?.()
    expect(params.stateFor('tab-perf')?.count).toBe(2)
    params.updateBinding('tab-perf', 'named:big_param', { type: 'STRING', value: 'ok' })
    const onDemand = params.buildForSql('tab-perf', over250k)
    expect(onDemand.ok).toBe(true)
    params.dispose()
  })

  it('keeps previous extracted rows intact across keystrokes above 250K chars after requestOpen', () => {
    let bigSql = '/* ' + 'p'.repeat(300_000) + ' */\nSELECT * FROM ds.t WHERE id = @id'
    let onContent: (() => void) | undefined
    const model = {
      getValue: () => bigSql,
      getValueLength: () => bigSql.length,
      isDisposed: () => false,
      onDidChangeContent: (cb: () => void) => { onContent = cb; return { dispose: () => { onContent = undefined } } }
    }
    const docs = {
      get: () => ({ id: 'tab-300k', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-300k', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    expect(params.requestOpen('tab-300k')).toBe(true)
    expect(params.stateFor('tab-300k')?.extracted.mode).toBe('named')
    expect(params.stateFor('tab-300k')?.rows.map(r => r.label)).toEqual(['@id'])

    // Editing a 300K document pauses background extraction, keeps existing rows, and marks the snapshot stale.
    bigSql += ' AND 1 = 1'
    onContent?.()
    expect(params.stateFor('tab-300k')?.extracted.mode).toBe('named')
    expect(params.stateFor('tab-300k')?.rows.map(r => r.label)).toEqual(['@id'])
    expect(params.stateFor('tab-300k')?.stale).toBe(true)

    // On-demand extraction clears the stale flag and refreshes rows.
    params.extractOnDemand('tab-300k')
    expect(params.stateFor('tab-300k')?.stale).toBeUndefined()
    params.dispose()
  })

  it('returns scalar edits cleared back to empty string to unset unless explicitly confirmed via set: true', () => {
    const model = {
      getValue: () => 'UPDATE ds.people SET email = @email WHERE id = 7',
      getValueLength: () => 48,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-clear', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-clear', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })

    // Typing 'a' binds the scalar; clearing back to '' returns the row to unset.
    params.updateBinding('tab-clear', 'named:email', { value: 'a' })
    expect(params.stateFor('tab-clear')?.rows[0].unset).toBe(false)
    expect(params.buildForSql('tab-clear', 'SELECT @email').ok).toBe(true)

    params.updateBinding('tab-clear', 'named:email', { value: '' })
    const afterClear = params.stateFor('tab-clear')?.rows[0]
    expect(afterClear?.unset).toBe(true)
    expect(afterClear?.binding.set).toBe(false)
    expect(params.buildForSql('tab-clear', 'SELECT @email')).toEqual({ ok: false, error: 'Parameter @email has no value', reason: 'unset', parameterKey: 'named:email' })

    // Explicit '' button passes set: true and binds empty string intentionally.
    params.updateBinding('tab-clear', 'named:email', { value: '', set: true })
    expect(params.stateFor('tab-clear')?.rows[0].unset).toBe(false)
    const explicitEmpty = params.buildForSql('tab-clear', 'SELECT @email')
    expect(explicitEmpty.ok).toBe(true)
    if (explicitEmpty.ok) expect(explicitEmpty.parameters).toEqual([{ name: 'email', type: 'STRING', value: '' }])
    params.dispose()
  })

  it('leaves no stale error toast after blocked Execute when parameter value is set, SQL removes the parameter, or execution proceeds', () => {
    let sql = 'SELECT @region FROM ds.t'
    let onContent: (() => void) | undefined
    const model = {
      getValue: () => sql,
      getValueLength: () => sql.length,
      isDisposed: () => false,
      onDidChangeContent: (cb: () => void) => { onContent = cb; return { dispose: () => { onContent = undefined } } }
    }
    const docs = {
      get: () => ({ id: 'tab-toast', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-toast', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const events = new EventBus()
    const notifications = new NotificationService()
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    const fakeQueries: { onBigQueryParametersBlocked?: (tabId: string, error: string) => void } = {}
    const sub = wireBigQueryParameterBlockHandler({ queries: fakeQueries, parameters: params, notifications, events })

    // Blocked Execute opens the popover without leaving a sticky error toast.
    fakeQueries.onBigQueryParametersBlocked?.('tab-toast', 'Parameter @region has no value')
    expect(params.stateFor('tab-toast')?.openRequestSeq).toBe(1)
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(false)

    // Fallback toast (e.g. when popover cannot open) is scoped strictly to fallbackTabId:
    // edits or query.started on a DIFFERENT tab do NOT dismiss fallbackTabId's toast.
    fakeQueries.onBigQueryParametersBlocked?.('missing-tab', 'Parameter @region has no value')
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(true)
    params.updateBinding('tab-toast', 'named:region', { value: 'us-east1' })
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(true)
    events.emit({ type: 'query.started', tabId: 'tab-toast', queryId: 'q1' })
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(true)
    // Starting execution on the SAME fallbackTabId dismisses its toast.
    events.emit({ type: 'query.started', tabId: 'missing-tab', queryId: 'q2' })
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(false)

    // Same-tab parameter fix dismisses that tab's fallback toast.
    params.clearTab('tab-toast')
    const requestOpenSpy1 = vi.spyOn(params, 'requestOpen').mockReturnValueOnce(false)
    fakeQueries.onBigQueryParametersBlocked?.('tab-toast', 'Parameter @region has no value')
    requestOpenSpy1.mockRestore()
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(true)
    params.updateBinding('tab-toast', 'named:region', { value: 'us-east1' })
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(false)

    // Fallback toast is also dismissed when the user edits SQL on the SAME tab to remove the parameter.
    params.clearTab('tab-toast')
    const requestOpenSpy2 = vi.spyOn(params, 'requestOpen').mockReturnValueOnce(false)
    fakeQueries.onBigQueryParametersBlocked?.('tab-toast', 'Parameter @region has no value')
    requestOpenSpy2.mockRestore()
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(true)
    sql = 'SELECT 1 FROM ds.t'
    onContent?.()
    expect(notifications.getSnapshot().visible.some(t => t.key === BIGQUERY_PARAMETERS_BLOCKED_TOAST_KEY)).toBe(false)

    sub.dispose()
    params.dispose()
    notifications.dispose()
    events.dispose()
  })

  it('bounds the source scans of repeated qualified wildcards without dropping other statements', async () => {
    const lookup = makeLookup({
      'proj.ds.t0': {
        object: { name: 't0', kind: 'bqTable', detailed: true, bytes: 200 * MiB },
        columns: Array.from({ length: 16 }, (_, i) => 'c' + i)
      }
    })
    const stars = Array.from({ length: 300 }, () => 'a0.*').join(', ')
    const sources = Array.from({ length: 300 }, (_, i) => 'ds.t0 a' + i).join(', ')
    const script = 'SELECT ' + stars + ' FROM ' + sources + '; SELECT * FROM ds.t0'
    const result = await analyzeBigQueryCostHygieneResult(script, { project: 'proj', dataset: 'ds' }, lookup)
    expect(result.hints.filter(h => h.code === 'select-star-wide').map(h => h.span.start)).toEqual([script.lastIndexOf('*')])
  })

  it('caps cost-hygiene hints at 200 on a 4,000-statement script and preserves exact totalHints', async () => {
    const lookup = makeLookup({
      'proj.ds.t0': {
        object: { name: 't0', kind: 'bqTable', detailed: true, partitioning: 'DAY on event_date', requirePartitionFilter: true, bytes: 200 * MiB },
        columns: Array.from({ length: 16 }, (_, i) => i === 0 ? 'event_date' : `c${i}`)
      }
    })
    const script = Array.from({ length: 4_000 }, () => 'SELECT * FROM ds.t0 WHERE a = 1;').join('\n')
    const result = await analyzeBigQueryCostHygieneResult(script, { project: 'proj', dataset: 'ds' }, lookup)
    expect(result.hints).toHaveLength(COST_HYGIENE_MAX_HINTS)
    expect(result.totalHints).toBe(8_000)
    expect(result.truncated).toBe(true)
  })

  it('resets BOOL NULL/ARRAY toggles cleanly, deduplicates Spend case-insensitively on project without splitting on location, and ignores CASE WHEN inside MERGE UPDATE SET', async () => {
    // BOOL + NULL on -> off resets unset cleanly (never displays "false" while rejecting "").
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
    expect(params.buildForSql('tab-bool', 'SELECT @flag')).toEqual({ ok: false, error: 'Parameter @flag has no value', reason: 'unset', parameterKey: 'named:flag' })

    // Same for ARRAY on -> off on BOOL with empty scalar value
    params.updateBinding('tab-bool', 'named:flag', { isArray: true })
    params.updateBinding('tab-bool', 'named:flag', { isArray: false })
    expect(params.stateFor('tab-bool')?.rows[0].unset).toBe(true)
    expect(params.stateFor('tab-bool')?.rows[0].binding.set).toBe(false)
    params.dispose()

    // Spend dedup key is case-insensitive on project and ignores location, case-sensitive on jobId.
    const nowMs = new Date(2026, 11, 14, 17, 0, 0).getTime()
    const spend = new BigQuerySpendService({ now: () => nowMs, enableTimers: false })
    expect(spend.recordJob({ project: 'My-Proj', location: 'us', jobId: 'Job_Abc', bytesBilled: 2 * GiB, completedAt: nowMs })).toBe(true)
    expect(spend.recordJob({ project: 'my-proj', location: 'US', jobId: 'Job_Abc', bytesBilled: 2 * GiB, completedAt: nowMs })).toBe(false)
    expect(spend.recordJob({ project: 'my-proj', location: 'US', jobId: 'job_abc', bytesBilled: 1 * GiB, completedAt: nowMs })).toBe(true)
    expect(spend.getSnapshot().jobCount).toBe(2)
    expect(spend.getSnapshot().totalBytesBilled).toBe(3 * GiB)
    spend.dispose()

    // CASE WHEN ... AND t.event_date ... THEN inside MERGE ... THEN UPDATE SET must not suppress unfiltered-partition hint.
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

  it('keeps never-valued STRING and BYTES parameters unset after NULL or ARRAY toggles and treats zero-item ARRAY as unset until explicitly confirmed', () => {
    const model = {
      getValue: () => 'UPDATE ds.people SET email = @email, raw = @raw WHERE id NOT IN UNNEST(@keep_ids)',
      getValueLength: () => 82,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-toggles', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-toggles', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })

    // (a) NULL on then off on never-valued STRING and BYTES returns to set: false and blocks execution.
    params.updateBinding('tab-toggles', 'named:email', { isNull: true })
    expect(params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:email')?.unset).toBe(false)
    expect(params.buildForSql('tab-toggles', 'SELECT @email').ok).toBe(true)
    params.updateBinding('tab-toggles', 'named:email', { isNull: false })
    const emailAfterNull = params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:email')
    expect(emailAfterNull?.binding.set).toBe(false)
    expect(emailAfterNull?.unset).toBe(true)
    expect(params.buildForSql('tab-toggles', 'SELECT @email')).toEqual({ ok: false, error: 'Parameter @email has no value', reason: 'unset', parameterKey: 'named:email' })

    params.updateBinding('tab-toggles', 'named:raw', { type: 'BYTES' })
    params.updateBinding('tab-toggles', 'named:raw', { isNull: true })
    params.updateBinding('tab-toggles', 'named:raw', { isNull: false })
    expect(params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:raw')?.binding.set).toBe(false)
    expect(params.buildForSql('tab-toggles', 'SELECT @raw').ok).toBe(false)

    // Previously typed value IS restored when unchecking NULL.
    params.updateBinding('tab-toggles', 'named:email', { value: 'alice@example.com' })
    params.updateBinding('tab-toggles', 'named:email', { isNull: true })
    params.updateBinding('tab-toggles', 'named:email', { isNull: false })
    const restoredEmail = params.buildForSql('tab-toggles', 'SELECT @email')
    expect(restoredEmail.ok).toBe(true)
    if (restoredEmail.ok) expect(restoredEmail.parameters).toEqual([{ name: 'email', type: 'STRING', value: 'alice@example.com' }])

    // (b) ARRAY on then off on never-valued STRING and BYTES returns to set: false and blocks execution.
    params.updateBinding('tab-toggles', 'named:keep_ids', { isArray: true })
    // (c) ARRAY ticked with 0 items (without explicit empty-array confirmation) MUST be unset and fail buildForSql.
    const arrRow = params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:keep_ids')
    expect(arrRow?.unset).toBe(true)
    expect(arrRow?.binding.set).toBe(false)
    expect(params.buildForSql('tab-toggles', 'SELECT @keep_ids')).toEqual({ ok: false, error: 'Parameter @keep_ids has no value', reason: 'unset', parameterKey: 'named:keep_ids' })

    // Explicit empty-array confirmation allows sending arrayValues: [].
    params.updateBinding('tab-toggles', 'named:keep_ids', { allowEmptyArray: true })
    const confirmedEmpty = params.buildForSql('tab-toggles', 'SELECT @keep_ids')
    expect(confirmedEmpty.ok).toBe(true)
    if (confirmedEmpty.ok) expect(confirmedEmpty.parameters).toEqual([{ name: 'keep_ids', type: 'STRING', isArray: true, arrayValues: [] }])

    // Unchecking ARRAY returns never-valued parameter to set: false, ok: false.
    params.updateBinding('tab-toggles', 'named:keep_ids', { isArray: false })
    expect(params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:keep_ids')?.binding.set).toBe(false)
    expect(params.buildForSql('tab-toggles', 'SELECT @keep_ids').ok).toBe(false)

    // ARRAY on then off on BYTES also returns to set: false, ok: false.
    params.updateBinding('tab-toggles', 'named:raw', { isArray: true })
    params.updateBinding('tab-toggles', 'named:raw', { isArray: false })
    expect(params.stateFor('tab-toggles')?.rows.find(r => r.key === 'named:raw')?.binding.set).toBe(false)
    expect(params.buildForSql('tab-toggles', 'SELECT @raw').ok).toBe(false)
    params.dispose()
  })

  it('never substitutes fabricated default values when switching parameter type on invalid text', () => {
    const model = {
      getValue: () => 'DELETE FROM ds.events WHERE event_date = @d AND id = @id',
      getValueLength: () => 56,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-type', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-type', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })

    // '2026-1-5' as STRING -> DATE keeps raw text and fails validation (never produces '2026-01-01').
    params.updateBinding('tab-type', 'named:d', { type: 'STRING', value: '2026-1-5' })
    params.updateBinding('tab-type', 'named:d', { type: 'DATE' })
    const dateRow = params.stateFor('tab-type')?.rows.find(r => r.key === 'named:d')
    expect(dateRow?.binding.value).toBe('2026-1-5')
    expect(dateRow?.error).toContain('YYYY-MM-DD')
    const builtDate = params.buildForSql('tab-type', 'SELECT @d')
    expect(builtDate.ok).toBe(false)

    // 'A-1009' as STRING -> INT64 keeps raw text and fails validation (never produces '0').
    params.updateBinding('tab-type', 'named:id', { type: 'STRING', value: 'A-1009' })
    params.updateBinding('tab-type', 'named:id', { type: 'INT64' })
    const intRow = params.stateFor('tab-type')?.rows.find(r => r.key === 'named:id')
    expect(intRow?.binding.value).toBe('A-1009')
    expect(intRow?.error).toContain('64-bit integer')
    const builtInt = params.buildForSql('tab-type', 'SELECT @id')
    expect(builtInt.ok).toBe(false)
    params.dispose()
  })

  it('extracts parameters on demand via requestOpen on documents over 250K characters in a single pass and caps rendered rows at 128', () => {
    const bigSql = '/* ' + 'x'.repeat(260_000) + ' */\nSELECT * FROM ds.t WHERE id = @id'
    expect(bigSql.length).toBeGreaterThan(250_000)
    let getValueCalls = 0
    const model = {
      getValue: () => { getValueCalls++; return bigSql },
      getValueLength: () => bigSql.length,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-260k', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-260k', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    // Live extraction skipped above 250K characters -> mode starts as none without reading getValue().
    expect(getValueCalls).toBe(0)
    expect(params.stateFor('tab-260k')?.extracted.mode).toBe('none')
    expect(params.buildForSql('tab-260k', bigSql).ok).toBe(false)

    // requestOpen runs ONE on-demand extraction, returns true, and publishes the @id row (without calling updateBinding).
    expect(params.requestOpen('tab-260k')).toBe(true)
    expect(getValueCalls).toBe(1)
    const state = params.stateFor('tab-260k')
    expect(state?.extracted.mode).toBe('named')
    expect(state?.rows.map(r => r.label)).toEqual(['@id'])
    params.dispose()

    // requestOpen on a >250K document with no parameters runs once, returns false, and does not bump openRequestSeq.
    const noParamBigSql = '/* ' + 'y'.repeat(260_000) + ' */\nSELECT 1'
    let noParamReads = 0
    const noParamModel = { getValue: () => { noParamReads++; return noParamBigSql }, getValueLength: () => noParamBigSql.length, isDisposed: () => false, onDidChangeContent: () => ({ dispose: () => {} }) }
    const noParamDocs = {
      get: () => ({ id: 'tab-260k-none', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => noParamModel as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-260k-none', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const noParamService = new BigQueryParameterService(noParamDocs, { debounceMs: 0 })
    expect(noParamService.requestOpen('tab-260k-none')).toBe(false)
    expect(noParamReads).toBe(1)
    expect(noParamService.stateFor('tab-260k-none')?.openRequestSeq).toBe(0)
    noParamService.dispose()

    // Row cap: 200 parameters keep true count = 200 while capping rows at 128.
    const manySql = `SELECT ${Array.from({ length: 200 }, (_, i) => `@p${i}`).join(', ')}`
    const manyModel = { getValue: () => manySql, getValueLength: () => manySql.length, isDisposed: () => false, onDidChangeContent: () => ({ dispose: () => {} }) }
    const manyDocs = {
      get: () => ({ id: 'tab-200', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => manyModel as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-200', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const manyParams = new BigQueryParameterService(manyDocs, { debounceMs: 0 })
    const manyState = manyParams.stateFor('tab-200')
    expect(manyState?.count).toBe(200)
    expect(manyState?.rows).toHaveLength(bigQueryParameterLimits.maxCount)
    expect(manyState?.globalError).toContain('128')
    manyParams.dispose()
  })

  it('shows a neutral cost-chip state instead of a red dry-run error when parameters are unset', async () => {
    const sql = 'SELECT * FROM ds.t WHERE id = @id'
    const model = {
      getValue: () => sql,
      getVersionId: () => 1,
      getLineCount: () => 1,
      getLineMaxColumn: () => sql.length + 1,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-unset-cost', kind: 'sql', provider: 'bigquery', connectionId: 'c-bq', database: 'ds' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-unset-cost', kind: 'sql', provider: 'bigquery', connectionId: 'c-bq', database: 'ds' }] }) as never,
      subscribe: () => () => {}
    }
    const dryRunSpy = vi.fn()
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })
    const cost = new BigQueryCostService({
      api: { bigQueryDryRun: dryRunSpy } as never,
      documents: docs as never,
      connections: {
        isLive: () => true,
        get: () => ({ id: 'c-bq', providerId: 'bigquery', options: { provider: 'bigquery', project: 'proj' } }) as never,
        subscribe: () => () => {}
      } as never,
      settings: {
        get: (k: string) => (defaultSettings as Record<string, unknown>)[k],
        getSnapshot: () => ({ values: defaultSettings }),
        subscribe: () => () => {}
      } as never,
      events: new EventBus(),
      monaco: { editor: { setModelMarkers: vi.fn() }, MarkerSeverity: { Error: 8 } } as never,
      ask: vi.fn(),
      optOut: costOptOut({} as never, () => {}),
      parameters: params
    })

    const allowed = await cost.beforeExecute('tab-unset-cost', sql)
    expect(allowed).toBe(false)
    expect(dryRunSpy).not.toHaveBeenCalled()
    const estState = cost.getSnapshot().get('tab-unset-cost')
    expect(estState).toEqual({ phase: 'parameters', unset: true, message: 'Set the query parameters to estimate.' })
    const chip = costChip(estState!, defaultSettings)
    expect(chip.tone).toBe('neutral')
    expect(chip.label).toBe('Set parameters')
    expect(chip.title).not.toContain('from a free dry run')
    const unsetStatus = cost.status('tab-unset-cost')
    expect(unsetStatus).toEqual({ label: 'BigQuery: parameters needed', detail: 'Set the query parameters to estimate.' })

    // Invalid parameter value also reports a parameter-specific status instead of "no issues · From a free dry run".
    params.updateBinding('tab-unset-cost', 'named:id', { type: 'DATE', value: '2026-1-5' })
    const allowedInvalid = await cost.beforeExecute('tab-unset-cost', sql)
    expect(allowedInvalid).toBe(false)
    const invalidState = cost.getSnapshot().get('tab-unset-cost')
    expect(invalidState?.phase).toBe('parameters')
    const invalidChip = costChip(invalidState!, defaultSettings)
    expect(invalidChip.tone).toBe('neutral')
    expect(invalidChip.label).toBe('Check parameters')
    const invalidStatus = cost.status('tab-unset-cost')
    expect(invalidStatus?.label).toBe('BigQuery: invalid parameters')
    expect(invalidStatus?.detail).not.toContain('free dry run')
    cost.dispose()
    params.dispose()
  })

  it('excludes Job History re-attaches and Hot Exit restores from Today Spend, handles midnight forward clock skew, and deduplicates without location', () => {
    const events = new EventBus()
    let clock = new Date(2026, 11, 14, 23, 59, 58).getTime()
    const spend = new BigQuerySpendService({
      events,
      now: () => clock,
      enableTimers: false
    })

    const finishSummary = (jobId: string, bytesBilled: number, location?: string) => ({
      resultSets: [], discardedResultSets: 0, messages: [], recordsAffected: 0, elapsedMs: 10,
      status: 'completed' as const, completedBatches: 1, totalBatches: 1, database: '', messagesTruncated: false,
      budget: { usedBytes: 0, globalBytes: 1024, queryBytes: 1024, seq: 1, generation: 1 }, completedAt: '2026-12-14T23:59:58Z',
      job: { project: 'proj-a', jobId, ...location ? { location } : {}, bytesBilled, endedAt: clock, cacheHit: false }
    })

    // Job History Re-attach (adopt: true, origin: 'jobHistory') MUST be skipped.
    events.emit({ type: 'query.finished', tabId: 't1', queryId: 'q1', attach: { adopt: true, origin: 'jobHistory' }, summary: finishSummary('console_job_1', 20 * GiB, 'US') })
    // Hot Exit restore (adopt: true, origin: 'restore') MUST be skipped.
    events.emit({ type: 'query.finished', tabId: 't2', queryId: 'q2', attach: { adopt: true, origin: 'restore' }, summary: finishSummary('restored_job_1', 30 * GiB, 'US') })
    expect(spend.getSnapshot().jobCount).toBe(0)
    expect(spend.getSnapshot().totalBytesBilled).toBe(0)

    // In-session recovery (adopt: true, origin: 'recover') of a job started by this session MUST be counted once.
    events.emit({ type: 'query.finished', tabId: 't3', queryId: 'q3', attach: { adopt: true, origin: 'recover' }, summary: finishSummary('recovered_job_1', 10 * GiB, 'US') })
    events.emit({ type: 'query.finished', tabId: 't3', queryId: 'q4', attach: { adopt: true, origin: 'recover' }, summary: finishSummary('recovered_job_1', 10 * GiB, 'US') })
    expect(spend.getSnapshot().jobCount).toBe(1)
    expect(spend.getSnapshot().totalBytesBilled).toBe(10 * GiB)

    // Small forward clock skew (+5 s across local midnight) IS recorded into today.
    expect(spend.recordJob({ project: 'proj-a', location: 'US', jobId: 'midnight_skew_job', bytesBilled: 5 * GiB, completedAt: clock + 5_000 })).toBe(true)
    // Large forward clock skew (+10 min into tomorrow) is rejected.
    expect(spend.recordJob({ project: 'proj-a', location: 'US', jobId: 'far_future_job', bytesBilled: 5 * GiB, completedAt: clock + 10 * 60_000 })).toBe(false)

    // Deduplication drops location so 'US' and undefined never double-count the same project:jobId.
    expect(spend.recordJob({ project: 'proj-a', location: 'US', jobId: 'loc_dedup_job', bytesBilled: 2 * GiB, completedAt: clock })).toBe(true)
    expect(spend.recordJob({ project: 'proj-a', location: undefined, jobId: 'loc_dedup_job', bytesBilled: 2 * GiB, completedAt: clock })).toBe(false)
    expect(spend.getSnapshot().jobCount).toBe(3)
    expect(spend.getSnapshot().totalBytesBilled).toBe(17 * GiB)
    spend.dispose()
  })

  it('forwards valid bigquery.jobSettled events in main, drops invalid payloads, ignores destroyed windows, and passes unrelated events through', () => {
    const sent: unknown[] = []
    const liveTarget = { isDestroyed: () => false, send: (ch: string, job: unknown) => { sent.push([ch, job]) } }
    const validEvent = {
      type: 'bigquery.jobSettled',
      job: { project: 'proj-a', jobId: 'job_settled_1', location: 'US', bytesBilled: 10 * MiB, endedAt: 1_700_000_000_000, cacheHit: false }
    }
    expect(forwardBigQueryJobSettled(validEvent, liveTarget)).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual(['varia:bigquery-job-settled', validEvent.job])

    // Invalid schema payload is consumed (returns true) without forwarding.
    expect(forwardBigQueryJobSettled({ type: 'bigquery.jobSettled', job: { project: '' } }, liveTarget)).toBe(true)
    expect(sent).toHaveLength(1)

    // Destroyed window does not throw or forward.
    const destroyedSend = vi.fn()
    expect(forwardBigQueryJobSettled(validEvent, { isDestroyed: () => true, send: destroyedSend })).toBe(true)
    expect(destroyedSend).not.toHaveBeenCalled()

    // Unrelated event returns false so caller continues to other global handlers.
    expect(forwardBigQueryJobSettled({ type: 'memory', bytes: 123 }, liveTarget)).toBe(false)
  })

  it('rejects cleared empty ARRAY items instead of binding [""] in BigQueryParameterService', () => {
    const sql = 'DELETE FROM ds.t WHERE id NOT IN UNNEST(@keep_ids)'
    const model = {
      getValue: () => sql,
      getValueLength: () => sql.length,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-arr-clear', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-arr-clear', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const params = new BigQueryParameterService(docs, { debounceMs: 0 })

    // Tick ARRAY, add 'abc', then clear item 1 to ''.
    params.updateBinding('tab-arr-clear', 'named:keep_ids', { isArray: true })
    params.updateBinding('tab-arr-clear', 'named:keep_ids', { arrayValues: ['abc'] })
    expect(params.stateFor('tab-arr-clear')?.hasErrors).toBe(false)
    expect(params.buildForSql('tab-arr-clear', sql).ok).toBe(true)

    params.updateBinding('tab-arr-clear', 'named:keep_ids', { arrayValues: [''] })
    const st = params.stateFor('tab-arr-clear')
    expect(st?.hasErrors).toBe(true)
    expect(st?.rows[0].error).toContain('Item 1 is empty')
    const built = params.buildForSql('tab-arr-clear', sql)
    expect(built.ok).toBe(false)
    if (!built.ok) {
      expect(built.reason).toBe('invalid')
      expect(built.error).toContain('Item 1 is empty')
    }
    params.dispose()
  })

  it('extracts positional SQL only once in buildForSql when no lineMap is provided (even above 250K chars)', () => {
    const bigPosSql = '/* ' + 'p'.repeat(260_000) + ' */\nSELECT ?, ? FROM ds.t'
    const model = {
      getValue: () => bigPosSql,
      getValueLength: () => bigPosSql.length,
      isDisposed: () => false,
      onDidChangeContent: () => ({ dispose: () => {} })
    }
    const docs = {
      get: () => ({ id: 'tab-pos-once', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }) as never,
      getModel: () => model as never,
      getSnapshot: () => ({ documents: [{ id: 'tab-pos-once', kind: 'sql', provider: 'bigquery', connectionId: 'c1' }] }) as never,
      subscribe: () => () => {}
    }
    const extractSpy = vi.fn(extractGoogleSqlParameters)
    const params = new BigQueryParameterService(docs, { debounceMs: 0, extract: extractSpy })
    params.updateBinding('tab-pos-once', 'pos:0', { type: 'STRING', value: 'a' })
    params.updateBinding('tab-pos-once', 'pos:1', { type: 'STRING', value: 'b' })
    extractSpy.mockClear()

    const built = params.buildForSql('tab-pos-once', bigPosSql)
    expect(built.ok).toBe(true)
    expect(extractSpy).toHaveBeenCalledTimes(1)

    extractSpy.mockClear()
    const builtSliceNoLineMap = params.buildForSql('tab-pos-once', bigPosSql, { startLine: 1, startColumn: 1 })
    expect(builtSliceNoLineMap.ok).toBe(true)
    expect(extractSpy).toHaveBeenCalledTimes(1)
    params.dispose()
  })

  it('propagates >64 outer CTE predicates, intersects predicates across multiple CTE references, and caps nesting depth at 256 without throwing', async () => {
    const lookup = makeLookup({
      'proj.ds.events': {
        object: { name: 'events', kind: 'bqTable', detailed: true, partitioning: 'DAY on event_date', requirePartitionFilter: true, bytes: 200 * MiB },
        columns: ['event_date', ...Array.from({ length: 70 }, (_, i) => `c${i}`)]
      }
    })

    // 70 predicates before event_date must not silently drop event_date.
    const preds70 = Array.from({ length: 70 }, (_, i) => `c${i} = 1`).join(' AND ')
    const sql70 = `WITH c AS (SELECT * FROM ds.events) SELECT * FROM c WHERE ${preds70} AND event_date = '2026-01-01'`
    const res70 = await analyzeBigQueryCostHygieneResult(sql70, { project: 'proj', dataset: 'ds' }, lookup)
    expect(res70.hints.filter(h => h.code === 'unfiltered-partition')).toHaveLength(0)

    // CTE referenced twice where only one branch filters event_date MUST flag unfiltered-partition.
    const sqlUnionUnfiltered = `WITH c AS (SELECT * FROM ds.events) SELECT * FROM c WHERE event_date = '2026-01-01' UNION ALL SELECT * FROM c`
    const resUnionUnfiltered = await analyzeBigQueryCostHygieneResult(sqlUnionUnfiltered, { project: 'proj', dataset: 'ds' }, lookup)
    expect(resUnionUnfiltered.hints.some(h => h.code === 'unfiltered-partition')).toBe(true)

    // CTE referenced twice where BOTH branches filter event_date produces no unfiltered-partition hint.
    const sqlUnionBothFiltered = `WITH c AS (SELECT * FROM ds.events) SELECT * FROM c WHERE event_date = '2026-01-01' UNION ALL SELECT * FROM c WHERE event_date = '2026-01-02'`
    const resUnionBothFiltered = await analyzeBigQueryCostHygieneResult(sqlUnionBothFiltered, { project: 'proj', dataset: 'ds' }, lookup)
    expect(resUnionBothFiltered.hints.filter(h => h.code === 'unfiltered-partition')).toHaveLength(0)

    // 1,100-deep nested subquery must NOT throw RangeError.
    const depth = 1_100
    const nestedSubqueries = 'SELECT * FROM ('.repeat(depth) + 'SELECT * FROM ds.events' + ')'.repeat(depth)
    const deepRes = await analyzeBigQueryCostHygieneResult(nestedSubqueries, { project: 'proj', dataset: 'ds' }, lookup)
    expect(deepRes).toBeDefined()
  })
})
