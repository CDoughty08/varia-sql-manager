import { describe, expect, it } from 'vitest'
import { validateRequest } from '../src/main/validation'
import { queryResultSchema } from '../src/shared/ipc/port-messages'
import { methodAllows, optionsAllow } from '../src/shared/ipc/methods'

// query.execute for BigQuery handles (docs/bigquery.md, Execution): the request's dataset, the options main refuses, and
// the summary's job.
describe('BigQuery query.execute', () => {
  const base = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), sql: 'SELECT 1', maxRows: 1000, timeoutSeconds: 30 }

  it('takes a dataset, and no database, for a BigQuery query', () => {
    expect(validateRequest('query.execute', { ...base, dataset: 'sales_2026' })).toEqual({ ...base, dataset: 'sales_2026' })
    expect(validateRequest('query.execute', { ...base, noDefaultDataset: true })).toEqual({ ...base, noDefaultDataset: true })
    expect(validateRequest('query.execute', base)).toEqual(base)
    expect(validateRequest('query.execute', { ...base, dataset: 'd'.repeat(1024) })).toMatchObject({ dataset: 'd'.repeat(1024) })
    expect(() => validateRequest('query.execute', { ...base, dataset: 'sales_2026', noDefaultDataset: true })).toThrow('Invalid request')
    expect(() => validateRequest('query.execute', { ...base, noDefaultDataset: false })).toThrow('Invalid request')
    for (const dataset of ['', 'd'.repeat(1025), 'sales-2026', 'a.b', 7]) expect(() => validateRequest('query.execute', { ...base, dataset }), String(dataset)).toThrow('Invalid request')
  })

  it('serves both engines and refuses each engine the options of the other in main', () => {
    expect(methodAllows('query.execute', 'bigquery')).toBe(true)
    expect(optionsAllow('query.execute', 'bigquery', { ...base, dataset: 'd' })).toBe(true)
    expect(optionsAllow('query.execute', 'bigquery', { ...base, discardResults: true, stopOnError: false })).toBe(true)
    for (const option of ['stopOnError', 'includeActualPlan', 'includeLivePlan', 'includeClientStatistics'])
      expect(optionsAllow('query.execute', 'bigquery', { ...base, [option]: true }), option).toBe(false)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, database: 'master', includeActualPlan: true })).toBe(true)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, database: 'master', dataset: 'd' })).toBe(false)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, database: 'master', noDefaultDataset: true })).toBe(false)
    // An unknown handle is the backend's to answer; other methods are not checked.
    expect(optionsAllow('query.execute', undefined, { ...base, dataset: 'd', stopOnError: true })).toBe(true)
    expect(optionsAllow('results.read', 'bigquery', { stopOnError: true })).toBe(true)
  })

  it("accepts a summary's job, strictly", () => {
    const summary = {
      resultSets: [], discardedResultSets: 0, messages: [], recordsAffected: -1, elapsedMs: 5, status: 'completed', completedBatches: 1, totalBatches: 1,
      database: 'd'.repeat(1024), messagesTruncated: false, budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, seq: 1 }, completedAt: '2026-11-18T09:30:00.0000000+00:00'
    }
    const job = {
      project: 'example-project', jobId: 'varia_0123', location: 'US', statementType: 'SELECT', bytesProcessed: 1024, bytesBilled: 10485760, cacheHit: false, slotMs: 250,
      user: 'analyst@example.com', createdAt: 1_700_000_000_000, startedAt: 1_700_000_000_100, endedAt: 1_700_000_000_500, priority: 'INTERACTIVE', useLegacySql: false, maximumBytesBilled: 10_000_000, session: true,
      labels: [{ key: 'varia_client', value: 'varia' }],
      destination: { project: 'example-project', dataset: '_anon_ds', table: 'anon_tbl', temporary: true }
    }
    const scriptJob = {
      project: 'example-project', jobId: 'varia_script', statementType: 'SCRIPT',
      childTables: [{ resultIndex: 1, name: 'Orders', jobId: 'child_1', location: 'US', rows: 10, bytesProcessed: 512, destination: { project: 'example-project', dataset: '_script_1', table: 'anon_1', temporary: true } }]
    }
    expect(queryResultSchema.safeParse({ ...summary, job }).success).toBe(true)
    expect(queryResultSchema.safeParse({ ...summary, job: scriptJob }).success).toBe(true)
    expect(queryResultSchema.safeParse({ ...summary, job: { project: 'p', jobId: 'j' } }).success).toBe(true)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, extra: 1 } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, bytesProcessed: -1 } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, user: 'bad\u200B@example.com' } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, user: 'bad\u2028@example.com' } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, labels: [{ key: '', value: 'v' }] } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, labels: [{ key: 'k', value: 'bad\u2029v' }] } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, destination: { ...job.destination, extra: 1 } } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...job, destination: { ...job.destination, dataset: 'bad-dataset' } } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...scriptJob, childTables: [{ ...scriptJob.childTables[0], resultIndex: 0 }] } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...scriptJob, childTables: [{ ...scriptJob.childTables[0], jobId: 'bad/id' }] } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...scriptJob, childTables: [{ ...scriptJob.childTables[0], name: 'a'.repeat(129) }] } }).success).toBe(false)
    expect(queryResultSchema.safeParse({ ...summary, job: { ...scriptJob, childTables: [{ ...scriptJob.childTables[0], name: 'bad\u2028name' }] } }).success).toBe(false)
  })
})
