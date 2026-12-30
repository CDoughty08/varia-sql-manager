// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BigQueryProperties, BigQueryPropertyKind } from '../src/shared/bigquery/objects'
import type { ApiResult, QueryResult, VariaApi } from '../src/shared/contracts'
import type { ScriptingOptions } from '../src/shared/scripting/options'
import { defaultScriptingOptions } from '../src/shared/scripting/options'
import type { ScriptResult } from '../src/shared/scripting/schema'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import {
  activeLogicalBytes, allStructPaths, bigQueryCapabilities, bigQueryHeaderPills, bigQueryKpis,
  bigQueryStorageFacts, bigQueryVitalsStorageFacts, compressionRatio, countSchemaStats, flattenSchemaRows,
  formatBigQueryType, hasStorageOrLayout, isBigQueryTabAvailable, partitionColumnName, routineArgumentsToLocalTable, schemaRowsToLocalTable, shortPartitionLabel,
  storageRatioSegments
} from '../src/renderer/src/explorer/bigquery-properties-format'
import { BigQueryPropertiesService, bigQueryPreviewOutcome, bigQueryPreviewReadFailure } from '../src/renderer/src/explorer/BigQueryPropertiesService'
import BigQueryPropertiesTab, { BigQueryInspectorBody } from '../src/renderer/src/explorer/BigQueryPropertiesTab'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { deferred } from './fixtures/documents'
import { descriptor } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined, host: HTMLElement | undefined
afterEach(() => {
  act(() => { root?.unmount() })
  root = undefined
  host?.remove()
  host = undefined
  vi.restoreAllMocks()
})

function mount(element: ReturnType<typeof createElement>) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => { root!.render(element) })
  return host
}

const node = (kind: string, patch: Partial<ExplorerMenuNode> = {}): ExplorerMenuNode =>
  ({ id: 1, connectionId: 'bq-1', lost: false, kind, label: 'orders', ref: { type: 'object', object: { kind, project: 'varia-alpha', dataset: 'sales', name: 'orders' } }, ...patch }) as ExplorerMenuNode

const basicFacts = (rows: string): BigQueryProperties => ({ name: 'orders', type: 'table', elapsedMs: 1, groups: [{ title: 'Storage', facts: [{ label: 'Rows', value: rows }] }] })

const richTableProps: BigQueryProperties = {
  name: 'orders',
  type: 'table',
  elapsedMs: 18,
  fullName: 'analytics_prod.commerce.orders',
  location: 'US',
  description: 'Canonical order ledger synced hourly.',
  createdUtc: '2024-03-15 02:00:11 UTC',
  modifiedUtc: '2026-11-22 20:45:03 UTC',
  storage: {
    rows: 14_218_440,
    logicalBytes: 19_756_849_562,
    longTermLogicalBytes: 13_207_024_435,
    physicalBytes: 4_509_715_660
  },
  layout: {
    partitioning: 'DAY on order_date, partitions expire after 1095 days',
    requirePartitionFilter: true,
    clustering: ['region_code', 'customer_id']
  },
  schema: [
    { name: 'order_id', type: 'INT64', mode: 'REQUIRED', description: 'Unique order identifier' },
    { name: 'order_date', type: 'DATE', mode: 'REQUIRED', description: 'UTC calendar date' },
    { name: 'region_code', type: 'STRING', mode: 'REQUIRED', description: 'Sales region' },
    { name: 'customer_id', type: 'INT64', mode: 'REQUIRED', description: 'Customer reference' },
    {
      name: 'totals', type: 'STRUCT', mode: 'NULLABLE', description: 'Order monetary breakdown',
      fields: [
        { name: 'subtotal', type: 'NUMERIC', mode: 'REQUIRED', description: 'Pre-tax total' },
        { name: 'currency', type: 'STRING', mode: 'REQUIRED', description: 'ISO-4217 code' }
      ]
    },
    {
      name: 'line_items', type: 'STRUCT', mode: 'REPEATED', description: 'Nested order lines',
      fields: [
        { name: 'sku', type: 'STRING', mode: 'REQUIRED', description: 'Product SKU' },
        { name: 'qty', type: 'INT64', mode: 'REQUIRED', description: 'Units ordered' }
      ]
    }
  ],
  labels: [
    { key: 'domain', value: 'commerce' },
    { key: 'tier', value: 'gold' }
  ],
  groups: []
}

const richViewProps: BigQueryProperties = {
  name: 'active_orders',
  type: 'view',
  elapsedMs: 12,
  fullName: 'analytics_prod.commerce.active_orders',
  location: 'US',
  description: 'Open orders for the last 30 days.',
  createdUtc: '2025-01-10 10:00:00 UTC',
  definition: 'SELECT order_id, order_date\nFROM `analytics_prod.commerce.orders`\nWHERE order_date >= CURRENT_DATE() - 30;',
  schema: [
    { name: 'order_id', type: 'INT64', mode: 'REQUIRED' },
    { name: 'order_date', type: 'DATE', mode: 'REQUIRED' }
  ],
  groups: []
}

class ConnectionsStore extends SnapshotStore<readonly { readonly id: string; readonly server?: string; readonly lost?: true }[]> {
  set(next: readonly { readonly id: string; readonly server?: string; readonly lost?: true }[]) { this.publish(next) }
}

function setupService(options: { withBilledGate?: boolean; withPreview?: boolean; documents?: object; targetIdOf?: (id: string) => string | undefined } = {}) {
  const replies: ReturnType<typeof deferred<ApiResult<BigQueryProperties>>>[] = []
  const scriptReplies: ReturnType<typeof deferred<ApiResult<ScriptResult>>>[] = []
  const executeReplies: ReturnType<typeof deferred<ApiResult<QueryResult>>>[] = []
  const connections = new ConnectionsStore([{ id: 'bq-1' }])
  const scriptingOptions = new SnapshotStore<{ readonly options: ScriptingOptions }>({ options: defaultScriptingOptions })
  const results = {
    begin: vi.fn(),
    finish: vi.fn(() => Promise.resolve()),
    release: vi.fn()
  }
  const api = {
    bigQueryProperties: vi.fn<VariaApi['bigQueryProperties']>(() => { replies.push(deferred()); return replies.at(-1)!.promise }),
    scriptObjects: vi.fn<VariaApi['scriptObjects']>(() => { scriptReplies.push(deferred()); return scriptReplies.at(-1)!.promise }),
    cancelScripting: vi.fn<VariaApi['cancelScripting']>(() => Promise.resolve({ ok: true, value: { cancelled: 1 } })),
    execute: vi.fn<VariaApi['execute']>(() => { executeReplies.push(deferred()); return executeReplies.at(-1)!.promise }),
    cancel: vi.fn<VariaApi['cancel']>(() => Promise.resolve({ ok: true, value: { cancelled: true } }))
  }
  const billedGate = vi.fn(async () => ({ run: true as boolean, maximumBytesBilled: 10_485_760 as number | undefined }))
  let ids = 0
  const documents = { openCustom: vi.fn(() => ({ id: `doc-${++ids}` })), registerProvider: vi.fn(() => ({ dispose: vi.fn() })), ...options.documents }
  const service = new BigQueryPropertiesService({
    api,
    documents: documents as never,
    connections,
    scriptingOptions,
    targetIdOf: options.targetIdOf ?? (() => undefined),
    ...(options.withPreview === false ? {} : { results }),
    ...(options.withBilledGate === false ? {} : { billedGate })
  })
  return { service, api, documents, replies, scriptReplies, executeReplies, connections, results, billedGate }
}

describe('BigQuery Properties pure formatters & schema tree', () => {
  it('computes active/long-term ratios, compression ratio, KPIs, and header pills', () => {
    expect(activeLogicalBytes(richTableProps.storage)).toBe(19_756_849_562 - 13_207_024_435)
    expect(compressionRatio(richTableProps.storage)).toBe('4.4×')
    expect(compressionRatio({ logicalBytes: 100, physicalBytes: 0 })).toBeUndefined()
    expect(storageRatioSegments(richTableProps.storage)).toHaveLength(2)
    expect(storageRatioSegments(richViewProps.storage)).toEqual([])

    const kpis = bigQueryKpis(richTableProps)
    expect(kpis.map(k => k.id)).toEqual(['rows', 'logical', 'physical', 'columns', 'location'])
    expect(kpis.find(k => k.id === 'logical')?.ratio).toHaveLength(2)
    expect(kpis.find(k => k.id === 'physical')?.sub).toBe('4.4×')
    expect(kpis.find(k => k.id === 'columns')?.sub).toBe('2 STRUCT')

    // Views omit storage KPIs.
    const viewKpis = bigQueryKpis(richViewProps)
    expect(viewKpis.map(k => k.id)).toEqual(['columns', 'location'])

    const pills = bigQueryHeaderPills('bqTable', richTableProps)
    expect(pills.map(p => p.label)).toEqual(['Partitioned · DAY', 'Require partition filter', 'Clustered (2)'])

    const storageFacts = bigQueryStorageFacts(richTableProps)
    expect(storageFacts.map(f => f.label)).toEqual([
      'Rows', 'Logical size', 'Active logical size', 'Long-term logical size', 'Physical size',
      'Compression ratio', 'Partitioning', 'Require partition filter', 'Clustering'
    ])
    expect(bigQueryCapabilities('bqTable', richTableProps).filter(c => c.notable).length).toBeGreaterThanOrEqual(4)
  })

  it('extracts partition column, computes PART/CLUST/REP badges, and flattens/expands/filters nested STRUCT rows', () => {
    expect(partitionColumnName('DAY on order_date, partitions expire after 1095 days')).toBe('order_date')
    expect(partitionColumnName('DAY on _PARTITIONTIME')).toBeUndefined()
    expect(partitionColumnName('integer range on bucket_id')).toBe('bucket_id')
    expect(countSchemaStats(richTableProps.schema)).toEqual({ topLevel: 6, total: 10, structCount: 2 })
    expect(allStructPaths(richTableProps.schema)).toEqual(['totals', 'line_items'])

    const collapsed = flattenSchemaRows(richTableProps.schema!, {
      filter: '', expanded: new Set(), partitioning: richTableProps.layout?.partitioning, clustering: richTableProps.layout?.clustering
    })
    expect(collapsed).toHaveLength(6)
    expect(collapsed.find(r => r.path === 'order_date')?.badges).toEqual(['PART'])
    expect(collapsed.find(r => r.path === 'region_code')?.badges).toEqual(['CLUST #1'])
    expect(collapsed.find(r => r.path === 'customer_id')?.badges).toEqual(['CLUST #2'])
    expect(collapsed.find(r => r.path === 'line_items')?.badges).toEqual(['REP'])

    // Expanding `totals` reveals its 2 nested fields inline right beneath it.
    const expanded = flattenSchemaRows(richTableProps.schema!, {
      filter: '', expanded: new Set(['totals']), partitioning: richTableProps.layout?.partitioning, clustering: richTableProps.layout?.clustering
    })
    expect(expanded.map(r => r.path)).toEqual([
      'order_id', 'order_date', 'region_code', 'customer_id', 'totals', 'totals.subtotal', 'totals.currency', 'line_items'
    ])
    const table = schemaRowsToLocalTable(expanded, false)
    expect(table.rows[4][0]).toBe('▾ totals (2 fields)')
    expect(table.rows[5][0]).toBe('  subtotal')
    expect(table.rows[7][0]).toBe('▸ line_items (2 fields)')

    // Filtering by a nested child auto-expands its parent STRUCT and shows the full path.
    const filtered = flattenSchemaRows(richTableProps.schema!, {
      filter: 'sku', expanded: new Set(), partitioning: richTableProps.layout?.partitioning, clustering: richTableProps.layout?.clustering
    })
    expect(filtered.map(r => r.path)).toEqual(['line_items', 'line_items.sku'])
    expect(filtered[0].expanded).toBe(true)
    expect(schemaRowsToLocalTable(filtered, true).rows[1][0]).toBe('  line_items.sku')
  })

  it('handles empty/zero-byte tables, empty storage/layout objects, clamped percentages, and columns fallback', () => {
    const zeroTable: BigQueryProperties = {
      name: 'empty_tbl', type: '  custom  ', elapsedMs: 1,
      storage: { rows: 0, logicalBytes: 0, longTermLogicalBytes: 0 },
      columns: [{ name: 'id', type: 'INT64' }],
      schema: [],
      groups: []
    }
    expect(formatBigQueryType('bqTable', zeroTable.type)).toBe('Custom')
    expect(shortPartitionLabel('FOOBAR on col')).toBe('Partitioned')
    expect(shortPartitionLabel('MONTH on created_at')).toBe('Partitioned · MONTH')
    expect(storageRatioSegments(zeroTable.storage)).toEqual([])
    const vitals = bigQueryVitalsStorageFacts(zeroTable)
    expect(vitals.find(f => f.id === 'logical')?.value).toBe('0 B')
    expect(vitals.find(f => f.id === 'columns')?.value).toBe('1')

    const emptyObjects: BigQueryProperties = { name: 'sparse', type: 'table', elapsedMs: 1, storage: {}, layout: { clustering: [] }, groups: [] }
    expect(hasStorageOrLayout(emptyObjects)).toBe(false)

    const skewed: BigQueryProperties = {
      name: 'skewed', type: 'table', elapsedMs: 1,
      storage: { logicalBytes: 1000, longTermLogicalBytes: 1500 },
      groups: []
    }
    expect(bigQueryCapabilities('bqTable', skewed).find(c => c.id === 'longTermStorage')?.value).toBe('100% (1000 B)')
    expect(bigQueryStorageFacts(skewed).find(f => f.id === 'longTermLogical')?.value).toBe('1000 B (100%)')
  })
})

/** A Preview Rows answer: `status`, its one set's stored rows (none when `rows` is undefined) and its error. */
const previewAnswer = (status: QueryResult['status'], rows: number | undefined, error?: { readonly code: string; readonly message: string }): QueryResult => ({
  resultSets: rows === undefined ? [] : [{
    resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', generation: 1,
    columns: Array.from({ length: 60 }, (_, at) => ({ name: `c${at}`, dataType: 'STRING', nullable: true, wire: 'text' as const })),
    rowsRead: rows, rowsAvailable: rows, rowsStored: rows, bytesStored: rows * 16, truncatedCells: 0, state: 'complete', incomplete: status !== 'completed'
  }],
  discardedResultSets: 0, recordsAffected: 0, elapsedMs: 10, status, completedBatches: status === 'completed' ? 1 : 0, totalBatches: 1, database: 'sales', messagesTruncated: false,
  messages: error ? [{ kind: 'error', text: error.message }] : [],
  ...(error ? { error: { ...error, batchNumber: 1, iteration: 1 } } : {}),
  budget: { usedBytes: 0, globalBytes: 1024 * 1024, queryBytes: 1024 * 1024, generation: 1, seq: 1 },
  completedAt: '2026-04-01T00:00:00.0000000'
}) as QueryResult
const deniedPreview = { code: 'PERMISSION_DENIED', message: 'Preview Rows cannot read varia-alpha.sales.orders: the account lacks the bigquery.tables.getData permission on it. Ask for a role that grants it (BigQuery Data Viewer).' }

describe('BigQuery Preview Rows outcome', () => {
  it('shows a refused or timed-out read with no rows as its own error, never an empty incomplete grid', () => {
    // The backend opens the set from tables.get's schema before tabledata.list is refused: an empty, incomplete set beside the error.
    expect(bigQueryPreviewOutcome({ ok: true, value: previewAnswer('failed', 0, deniedPreview) }, 'k', 'unavailable'))
      .toEqual({ state: { status: 'error', message: deniedPreview.message, code: 'PERMISSION_DENIED' }, keep: false })
    expect(bigQueryPreviewOutcome({ ok: true, value: previewAnswer('timedOut', 0, { code: 'TIMEOUT', message: 'Timed out.' }) }, 'k', 'unavailable').state)
      .toEqual({ status: 'error', message: 'Timed out.', code: 'TIMEOUT' })
    expect(bigQueryPreviewOutcome({ ok: true, value: previewAnswer('failed', undefined, { code: 'NOT_FOUND', message: 'Gone.' }) }, 'k', 'unavailable').state)
      .toEqual({ status: 'error', message: 'Gone.', code: 'NOT_FOUND' })
    expect(bigQueryPreviewOutcome({ ok: false, error: 'Backend lost.', code: 'BACKEND_LOST' }, 'k', 'unavailable'))
      .toEqual({ state: { status: 'error', message: 'Backend lost.', code: 'BACKEND_LOST' }, keep: false })
  })

  it('keeps rows a failed read already stored, saying why it stopped, and keeps a completed read as it is', () => {
    expect(bigQueryPreviewOutcome({ ok: true, value: previewAnswer('failed', 40, deniedPreview) }, 'k', 'unavailable'))
      .toEqual({ state: { status: 'ready', key: 'k', rowsRead: 40, failure: `Stopped after 40 rows. ${deniedPreview.message}` }, keep: true })
    expect(bigQueryPreviewOutcome({ ok: true, value: previewAnswer('completed', 0) }, 'k', 'unavailable'))
      .toEqual({ state: { status: 'ready', key: 'k', rowsRead: 0 }, keep: true })
  })

  it('says why a completed read kept no rows when result memory stopped it, rather than showing an empty grid', () => {
    const note = 'Preview Rows stopped early because the result memory budget is full; close other query results to free memory.'
    const answer = previewAnswer('completed', 0)
    const stopped = { ...answer, resultSets: [{ ...answer.resultSets[0]!, rowsRead: 500, truncated: 'queryBudget' as const }], messages: [{ kind: 'info' as const, text: note }] } as QueryResult
    expect(bigQueryPreviewOutcome({ ok: true, value: stopped }, 'k', 'unavailable')).toEqual({ state: { status: 'error', message: note, code: 'RESULT_MEMORY' }, keep: false })
  })

  it('points at the Columns tab only for a failed read, not a cancel, a lost connection or an unavailable object', () => {
    expect(bigQueryPreviewReadFailure({ status: 'error', message: deniedPreview.message, code: 'PERMISSION_DENIED' })).toBe(true)
    expect(bigQueryPreviewReadFailure({ status: 'error', message: 'Timed out.', code: 'TIMEOUT' })).toBe(true)
    expect(bigQueryPreviewReadFailure({ status: 'error', message: 'Preview canceled.' })).toBe(false)
    expect(bigQueryPreviewReadFailure({ status: 'error', message: 'Canceled.', code: 'CANCELLED' })).toBe(false)
    expect(bigQueryPreviewReadFailure({ status: 'error', message: 'The connection is no longer open.', code: 'NOT_CONNECTED' })).toBe(false)
    expect(bigQueryPreviewReadFailure({ status: 'loading' })).toBe(false)
  })
})

describe('BigQueryPropertiesService', () => {
  it('opens for tables, views, routines and datasets, live, deduplicates open tabs, and preserves promoted tab', async () => {
    const { service, api, documents, replies } = setupService()
    const datasetNode: ExplorerMenuNode = {
      id: 2, connectionId: 'bq-1', lost: false, kind: 'bqDataset', label: 'sales',
      ref: { type: 'object', object: { kind: 'bqDataset', project: 'varia-alpha', name: 'sales' } }
    } as ExplorerMenuNode
    expect(service.canOpen(node('bqTable'))).toBe(true)
    expect(service.canOpen(node('bqExternalTable'))).toBe(true)
    expect(service.canOpen(node('bqRoutine'))).toBe(true)
    expect(service.canOpen(datasetNode)).toBe(true)
    expect(service.canOpen(node('bqModel'))).toBe(false)
    expect(service.canOpen(node('bqTable', { lost: true }))).toBe(false)
    expect(service.canOpen(node('table'))).toBe(false)
    expect(service.open(node('bqModel'))).toBeUndefined()
    const id = service.open(node('bqView'))!
    expect(documents.openCustom).toHaveBeenCalledWith('bigQueryProperties', 'orders', 'bq-1', 'sales')
    expect(api.bigQueryProperties).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'bq-1', kind: 'bqView', project: 'varia-alpha', dataset: 'sales', name: 'orders' }))
    expect(service.view(id)).toMatchObject({ loading: true, activeTab: 'overview' })
    // Re-opening the same object focuses/reuses the existing tab and switches to the requested canonical tab.
    expect(service.open(node('bqView'), 'definition')).toBe(id)
    expect(service.view(id)?.activeTab).toBe('definition')
    expect(documents.openCustom).toHaveBeenCalledTimes(1)

    // Opening a dataset calls bigquery.properties with dataset === name and refuses definition tab.
    const dsId = service.open(datasetNode, 'definition')!
    expect(api.bigQueryProperties).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'bqDataset', project: 'varia-alpha', dataset: 'sales', name: 'sales' }))
    expect(service.view(dsId)?.activeTab).toBe('overview')
    replies[1].resolve({ ok: true, value: { name: 'sales', type: 'dataset', elapsedMs: 2, groups: [], location: 'US', labels: [{ key: 'env', value: 'prod' }] } })
    await Promise.resolve(); await Promise.resolve()
    expect(service.canLoadDdl(dsId)).toBe(false)
    expect(service.open(datasetNode, 'labels')).toBe(dsId)
    expect(service.view(dsId)?.activeTab).toBe('labels')

    // Promoting onto an already-open failed tab switches only to a tab it draws.
    const failedNode = node('bqTable', { label: 'broken', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: 'sales', name: 'broken' } } })
    const failedId = service.open(failedNode)!
    replies[2].resolve({ ok: false, error: 'Not found' })
    await Promise.resolve(); await Promise.resolve()
    expect(service.open(failedNode, 'labels')).toBe(failedId)
    expect(service.view(failedId)?.activeTab).toBe('overview')
    expect(service.open(failedNode, 'columns')).toBe(failedId)
    expect(service.view(failedId)?.activeTab).toBe('columns')

    // Never runs billed DDL or Preview Rows automatically on open.
    expect(api.scriptObjects).not.toHaveBeenCalled()
    expect(api.execute).not.toHaveBeenCalled()
  })

  it('omits external-project and anonymous datasets from the Properties tab database while keeping billing-project datasets', () => {
    const { service, documents, connections } = setupService()
    connections.set([{ id: 'bq-1', server: 'varia-alpha' }])
    service.open(node('bqTable', { label: 'orders', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: 'sales', name: 'orders' } } }))
    expect(documents.openCustom).toHaveBeenLastCalledWith('bigQueryProperties', 'orders', 'bq-1', 'sales')

    service.open(node('bqTable', { label: 'events', ref: { type: 'object', object: { kind: 'bqTable', project: 'bigquery-public-data', dataset: 'samples', name: 'events' } } }))
    expect(documents.openCustom).toHaveBeenLastCalledWith('bigQueryProperties', 'events', 'bq-1', '')

    service.open(node('bqTable', { label: 'anon_res', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: '_anon123', name: 'anon_res' } } }))
    expect(documents.openCustom).toHaveBeenLastCalledWith('bigQueryProperties', 'Temporary table · anon_res', 'bq-1', '')

    service.open({ id: 10, connectionId: 'bq-1', lost: false, kind: 'bqDataset', label: 'analytics', ref: { type: 'object', object: { kind: 'bqDataset', project: 'varia-alpha', name: 'analytics' } } } as ExplorerMenuNode)
    expect(documents.openCustom).toHaveBeenLastCalledWith('bigQueryProperties', 'analytics', 'bq-1', 'analytics')

    service.open({ id: 11, connectionId: 'bq-1', lost: false, kind: 'bqDataset', label: 'samples', ref: { type: 'object', object: { kind: 'bqDataset', project: 'bigquery-public-data', name: 'samples' } } } as ExplorerMenuNode)
    expect(documents.openCustom).toHaveBeenLastCalledWith('bigQueryProperties', 'samples', 'bq-1', '')
    service.dispose()
  })

  it('keeps only the newest read, shows a failure, and forgets a closed tab', async () => {
    const { service, replies } = setupService()
    const id = service.open(node('bqTable'))!
    void service.refresh(id)
    replies[1].resolve({ ok: true, value: basicFacts('2') })
    await Promise.resolve(); await Promise.resolve()
    replies[0].resolve({ ok: true, value: basicFacts('1') })
    await new Promise(resolve => setImmediate(resolve))
    expect(service.view(id)).toMatchObject({ loading: false, value: basicFacts('2') })
    void service.refresh(id)
    replies[2].resolve({ ok: false, error: 'Access Denied', code: 'PERMISSION_DENIED' })
    await new Promise(resolve => setImmediate(resolve))
    expect(service.view(id)).toMatchObject({ loading: false, error: 'Access Denied', value: basicFacts('2') })
    void service.refresh(id)
    service.closed(id)
    replies[3].resolve({ ok: true, value: basicFacts('3') })
    await new Promise(resolve => setImmediate(resolve))
    expect(service.view(id)).toBeUndefined()
  })

  it('follows its project to a new connection and reads from it, but never to another project', async () => {
    const targets: Record<string, string> = { 'bq-1': 'target-1', 'bq-2': 'target-1', 'bq-3': 'target-2' }
    const moved = new SnapshotStore<string>('bq-1'), move = (id: string) => { (moved as unknown as { publish(value: string): void }).publish(id) }
    const { service, api, replies, connections } = setupService({ documents: { get: () => ({ connectionId: moved.getSnapshot() }), subscribe: (listener: () => void) => moved.subscribe(listener) }, targetIdOf: id => targets[id] })
    const id = service.openObject('bq-1', { kind: 'bqTable', project: 'analytics_prod', dataset: 'commerce', name: 'orders' })!
    expect([service.canFollowTarget(id, 'target-1'), service.canFollowTarget(id, 'target-2')]).toEqual([true, false])
    connections.set([{ id: 'bq-1', lost: true }, { id: 'bq-2' }, { id: 'bq-3' }])
    expect(service.view(id)?.error).toBe('The connection is no longer open.')
    move('bq-3')
    expect(service.view(id)?.connectionId).toBe('bq-1')
    move('bq-2')
    expect(service.view(id)).toMatchObject({ connectionId: 'bq-2', loading: true, error: undefined })
    expect(api.bigQueryProperties).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'bq-2', name: 'orders' }))
    replies.at(-1)!.resolve({ ok: true, value: richTableProps })
    await vi.waitFor(() => expect(service.view(id)?.value).toEqual(richTableProps))
    // Its project turned out to be one that is open already: the tab is that target's now.
    expect([service.coalesceTarget(id, 'target-2', 'target-3'), service.coalesceTarget(id, 'target-1', 'target-3')]).toEqual([false, true])
    expect([service.canFollowTarget(id, 'target-1'), service.canFollowTarget(id, 'target-3')]).toEqual([false, true])
    service.closed(id)
    expect(service.canFollowTarget(id, 'target-3')).toBe(false)
    service.dispose()
  })

  it('keeps a loaded CREATE statement through a reconnect until its table changes, but not through Refresh', async () => {
    const moved = new SnapshotStore<string>('bq-1'), move = (id: string) => { (moved as unknown as { publish(value: string): void }).publish(id) }
    const { service, api, replies, scriptReplies, connections } = setupService({ documents: { get: () => ({ connectionId: moved.getSnapshot() }), subscribe: (listener: () => void) => moved.subscribe(listener) }, targetIdOf: () => 'target-1' })
    const id = service.openObject('bq-1', { kind: 'bqTable', project: 'analytics_prod', dataset: 'commerce', name: 'orders' })!
    const answer = async (value: BigQueryProperties) => {
      replies.at(-1)!.resolve({ ok: true, value })
      await vi.waitFor(() => expect(service.view(id)?.loading).toBe(false))
    }
    const reconnect = (next: string) => {
      connections.set([{ id: moved.getSnapshot(), lost: true }])
      connections.set([{ id: next }])
      move(next)
      expect(service.view(id)).toMatchObject({ connectionId: next, loading: true })
    }
    const loadDdl = async () => {
      const loaded = service.loadDdl(id)
      scriptReplies.at(-1)!.resolve({ ok: true, value: { database: 'commerce', commands: 0, elapsedMs: 5, warnings: [] } })
      await vi.waitFor(() => expect(service.view(id)?.ddl).toEqual({ status: 'loading', phase: 'reading' }))
      scriptReplies.at(-1)!.resolve({ ok: true, value: { database: 'commerce', commands: 1, elapsedMs: 5, warnings: [], text: 'CREATE TABLE orders;' } })
      await loaded
    }
    const ddl = { status: 'ready', text: 'CREATE TABLE orders;', warnings: [] }
    await answer(richTableProps)
    await loadDdl()
    const billed = api.scriptObjects.mock.calls.length

    reconnect('bq-2')
    expect(service.view(id)?.ddl).toEqual(ddl)
    await answer({ ...richTableProps })
    expect(service.view(id)?.ddl).toEqual(ddl)

    // A read that fails says nothing about the table.
    reconnect('bq-3')
    replies.at(-1)!.resolve({ ok: false, error: 'Unavailable' })
    await vi.waitFor(() => expect(service.view(id)?.error).toBe('Unavailable'))
    expect(service.view(id)?.ddl).toEqual(ddl)

    reconnect('bq-4')
    await answer({ ...richTableProps, modifiedUtc: '2031-01-01 00:00:00 UTC' })
    expect(service.view(id)?.ddl).toBeUndefined()
    expect(api.scriptObjects).toHaveBeenCalledTimes(billed)

    await loadDdl()
    expect(service.view(id)?.ddl).toEqual(ddl)
    void service.refresh(id)
    expect(service.view(id)?.ddl).toBeUndefined()

    // A statement still loading belongs to the connection that went.
    await answer({ ...richTableProps, modifiedUtc: '2031-01-01 00:00:00 UTC' })
    void service.loadDdl(id)
    expect(service.view(id)?.ddl?.status).toBe('loading')
    connections.set([{ id: 'bq-4' }, { id: 'bq-5' }])
    move('bq-5')
    expect(service.view(id)?.ddl).toBeUndefined()
    service.dispose()
  })

  it('never runs billed DDL on selecting Definition, and runs estimate -> billedGate -> scriptObjects on explicit loadDdl', async () => {
    const { service, api, replies, scriptReplies, billedGate } = setupService()
    const id = service.open(node('bqTable'))!
    replies[0].resolve({ ok: true, value: richTableProps })
    await new Promise(resolve => setImmediate(resolve))

    // Selecting the Definition tab does NOT run billed SQL.
    service.selectTab(id, 'definition')
    expect(api.scriptObjects).not.toHaveBeenCalled()
    expect(service.view(id)?.ddl).toBeUndefined()

    // Declining the cost prompt returns DDL state back to idle without executing the billed query.
    billedGate.mockResolvedValueOnce({ run: false, maximumBytesBilled: undefined })
    const declined = service.loadDdl(id)
    expect(api.scriptObjects).toHaveBeenCalledTimes(1)
    expect(api.scriptObjects).toHaveBeenLastCalledWith(expect.objectContaining({ estimateOnly: true, verb: 'create' }))
    scriptReplies[0].resolve({ ok: true, value: { database: 'sales', commands: 0, elapsedMs: 5, warnings: [], estimate: { bytesProcessed: 10_485_760, statementType: 'SELECT' } } })
    await declined
    expect(api.scriptObjects).toHaveBeenCalledTimes(1)
    expect(service.view(id)?.ddl).toBeUndefined()

    // Approving the cost prompt runs the billed CREATE statement with maximumBytesBilled.
    const approved = service.loadDdl(id)
    scriptReplies[1].resolve({ ok: true, value: { database: 'sales', commands: 0, elapsedMs: 5, warnings: [], estimate: { bytesProcessed: 10_485_760, statementType: 'SELECT' } } })
    await new Promise(resolve => setImmediate(resolve))
    expect(api.scriptObjects).toHaveBeenCalledTimes(3)
    expect(api.scriptObjects).toHaveBeenLastCalledWith(expect.objectContaining({ verb: 'create', maximumBytesBilled: 10_485_760 }))
    scriptReplies[2].resolve({ ok: true, value: { database: 'sales', commands: 1, elapsedMs: 12, warnings: [], text: 'CREATE TABLE `analytics_prod.commerce.orders` (...);' } })
    await approved
    expect(service.view(id)?.ddl).toEqual({ status: 'ready', text: 'CREATE TABLE `analytics_prod.commerce.orders` (...);', warnings: [] })
  })

  it('lazy-loads free Preview Rows via tabledata.list only when selected and releases results on close', async () => {
    const { service, api, replies, executeReplies, results } = setupService()
    const id = service.open(node('bqTable'))!
    replies[0].resolve({ ok: true, value: richTableProps })
    await new Promise(resolve => setImmediate(resolve))

    expect(api.execute).not.toHaveBeenCalled()
    service.selectTab(id, 'columns')
    expect(api.execute).not.toHaveBeenCalled()

    service.selectTab(id, 'preview')
    expect(api.execute).toHaveBeenCalledTimes(1)
    expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'bq-1',
      preview: { project: 'varia-alpha', dataset: 'sales', table: 'orders' }
    }))
    expect(results.begin).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined, { bare: true, preview: true })
    expect(service.view(id)?.preview).toEqual({ status: 'loading' })

    executeReplies[0].resolve({
      ok: true,
      value: {
        resultSets: [{ resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', generation: 1, columns: [{ name: 'order_id', dataType: 'INT64', nullable: false, wire: 'text' }], rowsRead: 5, rowsAvailable: 5, rowsStored: 5, bytesStored: 128, truncatedCells: 0, state: 'complete', incomplete: false }],
        discardedResultSets: 0, recordsAffected: 0, messages: [], elapsedMs: 10, status: 'completed',
        completedBatches: 1, totalBatches: 1, database: 'sales', messagesTruncated: false,
        budget: { usedBytes: 128, globalBytes: 1024 * 1024, queryBytes: 1024 * 1024, generation: 1, seq: 1 },
        completedAt: '2026-04-01T00:00:00.0000000'
      }
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(service.view(id)?.preview).toMatchObject({ status: 'ready', rowsRead: 5 })
    const previewKey = (service.view(id)?.preview as { readonly key: string }).key

    // Switching away and back does not re-fetch ready preview rows.
    service.selectTab(id, 'overview')
    service.selectTab(id, 'preview')
    expect(api.execute).toHaveBeenCalledTimes(1)

    // Closing releases the bare ResultsService entry.
    service.closed(id)
    expect(results.release).toHaveBeenCalledWith(previewKey)
  })

  it('shows a refused Preview Rows read as its error with its code and releases the empty result', async () => {
    const { service, replies, executeReplies, results } = setupService()
    const id = service.open(node('bqTable'))!
    replies[0].resolve({ ok: true, value: richTableProps })
    await new Promise(resolve => setImmediate(resolve))
    service.selectTab(id, 'preview')
    executeReplies[0].resolve({ ok: true, value: previewAnswer('failed', 0, deniedPreview) })
    await new Promise(resolve => setImmediate(resolve))
    expect(service.view(id)?.preview).toEqual({ status: 'error', message: deniedPreview.message, code: 'PERMISSION_DENIED' })
    expect(results.release).toHaveBeenCalled()
    // The metadata, and so the full schema, stays: the Columns tab is still there.
    expect(service.view(id)?.value?.schema).toHaveLength(richTableProps.schema!.length)
  })

  it('blocks loadDdl while metadata is loading, cancels in-flight DDL/preview, handles finish failure, and cleans up on disconnect', async () => {
    const { service, api, replies, scriptReplies, executeReplies, connections, results } = setupService({ withBilledGate: true, withPreview: true })
    const id = service.open(node('bqTable'))!

    // While tables.get is still in flight, loadDdl is blocked (even for a table or view).
    expect(service.canLoadDdl(id)).toBe(false)
    await service.loadDdl(id)
    expect(api.scriptObjects).not.toHaveBeenCalled()

    // Disconnect while metadata is loading fails the pending request and blocks refresh().
    connections.set([])
    expect(service.view(id)?.loading).toBe(false)
    expect(service.view(id)?.error).toBe('The connection is no longer open.')
    const callsBeforeRefresh = api.bigQueryProperties.mock.calls.length
    await service.refresh(id)
    expect(api.bigQueryProperties.mock.calls.length).toBe(callsBeforeRefresh)

    // Reconnect, refresh to load richTableProps, switch to labels, then refresh to payload without labels -> normalizes to overview.
    connections.set([{ id: 'bq-1' }])
    const p1 = service.refresh(id)
    replies[replies.length - 1].resolve({ ok: true, value: richTableProps })
    await p1
    service.selectTab(id, 'labels')
    expect(service.view(id)?.activeTab).toBe('labels')

    const p2 = service.refresh(id)
    replies[replies.length - 1].resolve({ ok: true, value: { ...richTableProps, labels: [] } })
    await p2
    expect(service.view(id)?.activeTab).toBe('overview')

    // Start DDL and cancel it.
    const ddlRun = service.loadDdl(id)
    expect(service.view(id)?.ddl).toEqual({ status: 'loading', phase: 'estimating' })
    service.cancelDdl(id)
    expect(service.view(id)?.ddl).toBeUndefined()
    expect(api.cancelScripting).toHaveBeenCalledTimes(1)
    scriptReplies[0].resolve({ ok: false, error: 'cancelled' })
    await ddlRun

    // Start preview, cancel it, then test results.finish throwing without sticking in loading.
    service.selectTab(id, 'preview')
    expect(service.view(id)?.preview).toEqual({ status: 'loading' })
    service.cancelPreview(id)
    expect(service.view(id)?.preview).toEqual({ status: 'error', message: 'Preview canceled.' })
    executeReplies[0].resolve({ ok: false, error: 'cancelled' })
    await new Promise(resolve => setImmediate(resolve))

    vi.spyOn(console, 'error').mockImplementation(() => {})
    results.finish.mockRejectedValueOnce(new Error('worker disposed'))
    const reload = service.reloadPreview(id)
    executeReplies[1].resolve({ ok: false, error: 'boom' })
    await reload
    expect(service.view(id)?.preview).toEqual({ status: 'error', message: 'worker disposed' })

    // Disconnect updates preview once and does not republish on subsequent unrelated connection store ticks.
    const listener = vi.fn()
    const unsub = service.subscribe(listener)
    connections.set([])
    expect(listener).toHaveBeenCalledTimes(1)
    connections.set([{ id: 'other-conn' }])
    expect(listener).toHaveBeenCalledTimes(1)
    unsub()
  })
})

describe('BigQueryPropertiesTab UI', () => {
  function setupUi(kind: BigQueryPropertyKind, props: BigQueryProperties, execute: (request: { readonly queryId: string }, fixture: ReturnType<typeof workbenchFixture>) => Promise<ApiResult<QueryResult>> = async () => ({ ok: false as const, error: 'not called' })) {
    const fixture = workbenchFixture({ platform: 'win32', activeElement: () => document.activeElement })
    const writeClipboardText = vi.fn(async () => ({ ok: true as const, value: undefined }))
    ;(window as unknown as { varia?: unknown }).varia = { writeClipboardText }
    fixture.connections.add({ id: 'bq-1', server: 'analytics_prod', displayName: 'bq-analytics (ADC)', database: 'commerce', login: 'user@example.com', serverVersion: 'BigQuery', providerId: 'bigquery', generation: 1 }, { provider: 'bigquery', project: 'analytics_prod', authentication: 'gcloud' })
    const bigQueryProperties = new BigQueryPropertiesService({
      targetIdOf: () => undefined,
      api: {
        bigQueryProperties: vi.fn(async () => ({ ok: true as const, value: props })),
        scriptObjects: vi.fn(async () => ({ ok: true as const, value: { database: 'commerce', commands: 1, elapsedMs: 5, warnings: [], text: 'CREATE TABLE `analytics_prod.commerce.orders` (order_id INT64);' } })),
        cancelScripting: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })),
        execute: vi.fn((request: { readonly queryId: string }) => execute(request, fixture)),
        cancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: true } }))
      },
      documents: fixture.documents,
      connections: fixture.connections,
      results: fixture.results,
      billedGate: vi.fn(async () => ({ run: true }))
    })
    const createdModels: { text: string; language: string; disposed: boolean }[] = []
    const fakeMonaco = {
      Uri: { parse: (value: string) => ({ toString: () => value }) },
      editor: {
        createModel: vi.fn((text: string, language: string) => {
          const record = { text, language, disposed: false }
          createdModels.push(record)
          return { updateOptions: vi.fn(), dispose: vi.fn(() => { record.disposed = true }) }
        }),
        create: vi.fn(() => ({
          getId: () => 'fake-editor-1',
          getDomNode: () => document.createElement('div'),
          onDidChangeModel: () => ({ dispose: () => {} }),
          getModel: () => null,
          setModel: vi.fn(),
          updateOptions: vi.fn(),
          createContextKey: vi.fn(),
          getContribution: () => undefined,
          onMouseUp: () => ({ dispose: () => {} }),
          onMouseMove: () => ({ dispose: () => {} }),
          onMouseLeave: () => ({ dispose: () => {} }),
          dispose: vi.fn()
        }))
      }
    }
    const wb = Object.assign(Object.create(null), fixture, { bigQueryProperties, monaco: fakeMonaco }) as unknown as Workbench
    const objectRef = kind === 'bqDataset'
      ? { kind, project: 'analytics_prod', name: props.name }
      : { kind, project: 'analytics_prod', dataset: 'commerce', name: props.name }
    const docId = bigQueryProperties.open(node(kind, { label: props.name, ref: { type: 'object', object: objectRef } }))!
    const cleanup = () => { bigQueryProperties.dispose(); fixture.dispose() }
    return { wb, bigQueryProperties, docId, writeClipboardText, createdModels, cleanup }
  }

  it('renders unified ObjectInspectorFrame with KPIs, Vitals rail, canonical tabs, STRUCT expansion, on-demand table DDL, and lazy Preview Rows', async () => {
    const { wb, bigQueryProperties, docId, writeClipboardText, cleanup } = setupUi('bqTable', richTableProps)
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))

      // Shell & Chrome: breadcrumbs, engine badge, semantic pills, Hero KPIs, Vitals rail.
      expect(el.querySelector('[data-bigquery-properties]')?.getAttribute('data-inspector-surface')).toBe('full')
      expect(el.textContent).toContain('bq-analytics (ADC)')
      expect(el.textContent).toContain('analytics_prod')
      expect(el.textContent).toContain('commerce')
      expect(el.textContent).toContain('BigQuery')
      expect(el.textContent).toContain('Partitioned · DAY')
      expect(el.textContent).toContain('Require partition filter')
      expect(el.querySelector('.inspector-kpi-strip')?.textContent).toContain('14,218,440')
      expect(el.querySelector('.inspector-kpi-strip')?.textContent).toContain('4.4×')
      expect(el.querySelector('.inspector-vitals-rail')).not.toBeNull()
      expect(el.querySelector('.inspector-vitals-rail .ratio-bar.flat')).not.toBeNull()
      // Header verbs follow the unified inspector order: Vitals toggle before Refresh before object actions.
      const headerActions = [...el.querySelectorAll<HTMLButtonElement>('.document-actions button')].map(btn => btn.textContent?.trim())
      expect(headerActions).toEqual(['Vitals', 'Refresh', 'Script As…'])

      // Canonical tab order for a rich native table.
      const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      expect(tabs.map(t => t.dataset.inspectorTab)).toEqual(['overview', 'definition', 'storage', 'columns', 'preview', 'labels'])

      // Arrowing across tabs to Preview Rows moves focus without loading Preview Rows!
      act(() => { tabs[0].focus() })
      act(() => { tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
      expect(document.activeElement).toBe(tabs[5])
      expect(bigQueryProperties.view(docId)?.preview).toBeUndefined()

      // Overview shows Identity & lifecycle FactGrid + CapabilityChips + Description.
      expect(el.textContent).toContain('Canonical order ledger synced hourly.')
      expect(el.querySelector('.cap-chips')).not.toBeNull()

      // A billed read needs an explicit action, named as in Search Objects.
      act(() => { tabs[1].click() })
      expect(el.textContent).toContain('Load CREATE statement on demand')
      expect(el.querySelector('[data-bq-definition-editor]')).toBeNull()
      const showCreate = () => [...el.querySelectorAll('button')].find(btn => btn.textContent === 'Show CREATE Statement')
      expect(showCreate()?.classList.contains('primary')).toBe(true)

      // Storage & Layout tab renders card-mode RatioBar and storage facts.
      act(() => { tabs[2].click() })
      expect(el.querySelector('.inspector-pane-flow .ratio-bar:not(.flat)')).not.toBeNull()
      expect(el.textContent).toContain('Compression ratio')
      expect(el.textContent).toContain('4.4×')

      // Columns tab renders filterable full-bleed LocalGrid with Expand All / Collapse All for nested STRUCTs.
      act(() => { tabs[3].click() })
      expect(el.querySelector('[role="tabpanel"]')?.className).toBe('inspector-pane-fill')
      expect(el.querySelector('input[aria-label="Filter Columns"]')).not.toBeNull()
      const expandAllBtn = [...el.querySelectorAll('button')].find(btn => btn.textContent?.includes('Expand All'))!
      expect(expandAllBtn).toBeDefined()
      expect(el.textContent).toContain('6 columns')
      act(() => { expandAllBtn.click() })
      expect(expandAllBtn.textContent).toContain('Collapse All')
      expect(el.textContent).toContain('10 rows (6 top-level)')

      // Labels tab renders chips with copy support.
      act(() => { tabs[5].click() })
      expect(el.querySelectorAll('.bq-label-chip')).toHaveLength(2)
      expect([...el.querySelectorAll('button')].some(button => button.textContent === 'Copy All')).toBe(true)
      const copyDomain = el.querySelector<HTMLButtonElement>('button[aria-label="Copy Label domain"]')!
      await act(async () => { copyDomain.click(); await Promise.resolve() })
      expect(writeClipboardText).toHaveBeenCalledWith('domain=commerce')

      // Requesting the CREATE statement loads the Monaco GoogleSQL editor.
      act(() => { tabs[1].click() })
      await act(async () => { showCreate()!.click(); await new Promise(resolve => setImmediate(resolve)) })
      expect(el.querySelector('[data-bq-definition-editor]')).not.toBeNull()
      expect(el.textContent).toContain('Copy')
      expect(el.textContent).toContain('Open in New Query')
    } finally {
      cleanup()
    }
  })

  it('says why Preview Rows could not read a table and offers its full Columns list from metadata', async () => {
    const { wb, bigQueryProperties, docId, cleanup } = setupUi('bqTable', richTableProps, async () => ({ ok: true, value: previewAnswer('failed', 0, deniedPreview) }))
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      await act(async () => { bigQueryProperties.selectTab(docId, 'preview'); await new Promise(resolve => setImmediate(resolve)) })
      expect(el.textContent).toContain(deniedPreview.message)
      expect(el.textContent).not.toContain('This result is incomplete')
      expect(el.querySelector('[data-bq-preview-rows]')).toBeNull()
      expect(el.textContent).toContain("The table's 6 columns are listed on the Columns tab, from its metadata.")
      const showColumns = [...el.querySelectorAll('button')].find(btn => btn.textContent === 'Show Columns')!
      expect(showColumns).toBeDefined()
      act(() => { showColumns.click() })
      expect(bigQueryProperties.view(docId)?.activeTab).toBe('columns')
      expect(el.textContent).toContain('6 columns')
    } finally {
      cleanup()
    }
  })

  it('notes why Preview Rows stopped above the rows it read, and the grid does not say it again', async () => {
    const { wb, bigQueryProperties, docId, cleanup } = setupUi('bqTable', richTableProps, async (request, fixture) => {
      fixture.resultClient.emit(request.queryId, { type: 'resultSet.opened', descriptor: descriptor(1, { index: 0, rowsRead: 25, rowsStored: 25, rowsAvailable: 25, state: 'complete', incomplete: true }) })
      return { ok: true, value: previewAnswer('failed', 25, deniedPreview) }
    })
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      await act(async () => { bigQueryProperties.selectTab(docId, 'preview'); await new Promise(resolve => setImmediate(resolve)) })
      const rows = el.querySelector('[data-bq-preview-rows]')!
      expect(rows).not.toBeNull()
      const notice = rows.querySelector('[role="status"]')!
      expect(notice.textContent).toBe(`Stopped after 25 rows. ${deniedPreview.message}`)
      // The notice leads the pane, with the results stack under it.
      expect(rows.firstElementChild).toBe(notice)
      expect(notice.nextElementSibling).not.toBeNull()
      expect(el.textContent).not.toContain('This result is incomplete')
      expect([...el.querySelectorAll('button')].some(btn => btn.textContent === 'Show Columns')).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('keeps a loaded CREATE statement when Retry repeats a failed metadata read, but not through Refresh', async () => {
    const { wb, bigQueryProperties, docId, cleanup } = setupUi('bqTable', richTableProps)
    const turn = () => act(async () => { await new Promise(resolve => setImmediate(resolve)) })
    try {
      await turn()
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      const press = (label: string) => act(async () => { [...el.querySelectorAll('button')].find(button => button.textContent === label)!.click(); await new Promise(resolve => setImmediate(resolve)) })
      const read = vi.mocked((bigQueryProperties as unknown as { o: { api: Pick<VariaApi, 'bigQueryProperties'> } }).o.api.bigQueryProperties)
      await act(async () => { await bigQueryProperties.loadDdl(docId) })
      const ddl = bigQueryProperties.view(docId)!.ddl
      expect(ddl?.status).toBe('ready')
      // The read a reconnect makes fails twice, then answers.
      read.mockResolvedValueOnce({ ok: false, error: 'Unavailable' }).mockResolvedValueOnce({ ok: false, error: 'Still unavailable' })
      const page = () => [...el.querySelector('[role="tablist"]')!.closest('.document-frame')!.children].map(child => child.className), before = page()
      // A screen reader announces a region that was there before its text.
      const announced = [...el.querySelectorAll('.document-header [role="status"].visually-hidden')]
      expect(announced.map(status => status.textContent)).toContain('')
      await act(async () => { await bigQueryProperties.refresh(docId, { keepDdl: true }) })
      // The page read before keeps its place: the failure is a chip in the header, with its message and Retry behind it.
      expect(page()).toEqual(before)
      expect(el.querySelector('.document-banner')).toBeNull()
      expect(announced.map(status => status.isConnected && status.textContent)).toContain('Refresh failed. Unavailable')
      // The kind shares the chip's line, so that it can give way to the chip and the path does not have to.
      expect([...el.querySelector('.bq-props-state')!.children].map(child => child.className)).toEqual(['document-subtitle', 'bq-props-pills', 'bq-props-failed'])
      expect(el.querySelectorAll('.document-subtitle')).toHaveLength(1)
      const retry = async () => {
        await press('Refresh failed')
        const popover = document.querySelector('.state-chip-popover[aria-label="Refresh failed"]')!
        await act(async () => { [...popover.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click(); await new Promise(resolve => setImmediate(resolve)) })
        expect(document.querySelector('.state-chip-popover')).toBeNull()
      }
      await retry()
      expect(bigQueryProperties.view(docId)).toMatchObject({ error: 'Still unavailable', ddl })
      await retry()
      expect(el.querySelector('.document-kept-chip')).toBeNull()
      expect(bigQueryProperties.view(docId)).toMatchObject({ error: undefined, ddl })
      await press('Refresh')
      expect(bigQueryProperties.view(docId)!.ddl).toBeUndefined()
    } finally {
      cleanup()
    }
  })

  it('does not count a truncated schema\'s columns when pointing at the Columns tab', async () => {
    const { wb, bigQueryProperties, docId, cleanup } = setupUi('bqTable', { ...richTableProps, schemaTruncated: true }, async () => ({ ok: true, value: previewAnswer('failed', 0, deniedPreview) }))
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      await act(async () => { bigQueryProperties.selectTab(docId, 'preview'); await new Promise(resolve => setImmediate(resolve)) })
      expect(el.textContent).toContain("The table's columns are listed on the Columns tab, from its metadata.")
      expect([...el.querySelectorAll('button')].some(btn => btn.textContent === 'Show Columns')).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('does not point a cancelled Preview Rows read at the Columns tab', async () => {
    const { wb, bigQueryProperties, docId, cleanup } = setupUi('bqTable', richTableProps, () => new Promise<ApiResult<QueryResult>>(() => {}))
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      await act(async () => { bigQueryProperties.selectTab(docId, 'preview'); await Promise.resolve() })
      act(() => { bigQueryProperties.cancelPreview(docId) })
      expect(el.textContent).toContain('Preview canceled.')
      expect([...el.querySelectorAll('button')].some(btn => btn.textContent === 'Show Columns')).toBe(false)
      expect(el.textContent).not.toContain('listed on the Columns tab')
    } finally {
      cleanup()
    }
  })

  it('renders free GoogleSQL definition immediately for views and omits Storage & Layout, Labels, and Preview Rows when N/A', async () => {
    const { wb, docId, createdModels, cleanup } = setupUi('bqView', { ...richViewProps, definitionTruncated: true, schemaTruncated: true })
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))

      const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      expect(tabs.map(t => t.dataset.inspectorTab)).toEqual(['overview', 'definition', 'columns'])
      // Hero KPIs omit storage metrics on a view.
      expect(el.querySelector('.inspector-kpi-strip')?.textContent).not.toContain('Rows')
      expect(el.querySelector('.inspector-kpi-strip')?.textContent).toContain('US')

      // A free definition opens immediately with a truncation notice and no billed action.
      act(() => { tabs[1].click() })
      expect(el.querySelector('[data-bq-definition-editor]')).not.toBeNull()
      expect(createdModels.some(m => m.language === 'googlesql' && m.text.includes('SELECT order_id'))).toBe(true)
      expect(el.textContent).toContain('Free · tables.get')
      expect(el.textContent).toContain('truncated at 1,000,000 characters')
      expect(el.textContent).not.toContain('Show CREATE Statement')

      // Columns tab shows schema truncation notice.
      act(() => { tabs[2].click() })
      expect(el.textContent).toContain('past the display limit were omitted')
    } finally {
      cleanup()
    }
  })

  it('omits Preview Rows for external tables and renders External semantic pill', async () => {
    const extProps: BigQueryProperties = {
      ...richTableProps,
      type: 'external table',
      storage: undefined,
      layout: undefined
    }
    const { wb, docId, cleanup } = setupUi('bqExternalTable', extProps)
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      expect(el.textContent).toContain('External')
      const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      expect(tabs.map(t => t.dataset.inspectorTab)).not.toContain('preview')
    } finally {
      cleanup()
    }
  })

  it('withholds Show CREATE Statement while view metadata is pending, falls back to value.columns when schema is [], and scopes heading IDs', async () => {
    const fixture = workbenchFixture({ platform: 'win32', activeElement: () => document.activeElement })
    fixture.connections.add({ id: 'bq-1', server: 'analytics_prod', displayName: 'bq-analytics (ADC)', database: 'commerce', login: 'user@example.com', serverVersion: 'BigQuery', providerId: 'bigquery', generation: 1 }, { provider: 'bigquery', project: 'analytics_prod', authentication: 'gcloud' })
    const pendingView = deferred<ApiResult<BigQueryProperties>>()
    const bigQueryProperties = new BigQueryPropertiesService({
      targetIdOf: () => undefined,
      api: {
        bigQueryProperties: vi.fn((params: { name: string }) => params.name === 'pending_view'
          ? pendingView.promise
          : Promise.resolve({ ok: true as const, value: { ...richTableProps, name: params.name, schema: [], columns: [{ name: 'legacy_col', type: 'STRING' }] } })),
        scriptObjects: vi.fn(async () => ({ ok: true as const, value: { database: 'commerce', commands: 1, elapsedMs: 5, warnings: [], text: '' } })),
        cancelScripting: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })),
        execute: vi.fn(async () => ({ ok: false as const, error: 'not called' })),
        cancel: vi.fn(async () => ({ ok: true as const, value: { cancelled: true } }))
      },
      documents: fixture.documents,
      connections: fixture.connections,
      results: fixture.results,
      billedGate: vi.fn(async () => ({ run: true }))
    })
    const wb = {
      ...fixture,
      bigQueryProperties,
      menus: { open: vi.fn() }
    } as unknown as Workbench
    const viewId = bigQueryProperties.open(node('bqView', { label: 'pending_view', ref: { type: 'object', object: { kind: 'bqView', project: 'analytics_prod', dataset: 'commerce', name: 'pending_view' } } }))!
    const tbl1 = bigQueryProperties.open(node('bqTable', { label: 'tbl_a', ref: { type: 'object', object: { kind: 'bqTable', project: 'analytics_prod', dataset: 'commerce', name: 'tbl_a' } } }))!
    const tbl2 = bigQueryProperties.open(node('bqTable', { label: 'tbl_b', ref: { type: 'object', object: { kind: 'bqTable', project: 'analytics_prod', dataset: 'commerce', name: 'tbl_b' } } }))!
    try {
      await new Promise(resolve => setImmediate(resolve))
      const el = mount(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement('div', null,
          createElement(BigQueryPropertiesTab, { documentId: viewId }),
          createElement(BigQueryPropertiesTab, { documentId: tbl1 }),
          createElement(BigQueryPropertiesTab, { documentId: tbl2 })
        )
      }))
      // The tabs its kind always has, and the figures' row, are there before the read answers, so nothing moves as it does.
      const pendingRoot = el.querySelector(`[data-bigquery-properties="${viewId}"]`)!
      const shownTabs = (root: Element) => [...root.querySelectorAll<HTMLElement>('[role="tab"]')].map(item => item.dataset.inspectorTab)
      expect(shownTabs(pendingRoot)).toEqual(['overview', 'definition', 'columns'])
      expect([...pendingRoot.querySelectorAll('.inspector-kpi-strip dt')].map(item => item.textContent)).toEqual(['Columns', 'Location'])
      expect(pendingRoot.querySelectorAll('.inspector-kpi-wait')).toHaveLength(2)
      expect(pendingRoot.querySelector('[data-inspector-tab="columns"] .inspector-tab-count')?.hasAttribute('data-room')).toBe(true)
      act(() => { pendingRoot.querySelector<HTMLButtonElement>('[data-inspector-tab="columns"]')!.click() })
      expect(pendingRoot.querySelector('[role="tabpanel"] .skeleton')).not.toBeNull()
      for (const kind of ['bqTable', 'bqView', 'bqMaterializedView', 'bqExternalTable'] as const) {
        expect([kind, isBigQueryTabAvailable('storage', kind), isBigQueryTabAvailable('columns', kind), isBigQueryTabAvailable('labels', kind)]).toEqual([kind, kind === 'bqTable', true, false])
      }

      // What only the answer tells (storage, labels) comes after them, so none of them moves whatever arrives.
      const labels = [{ key: 'team', value: 'ops' }], stored = { ...richViewProps, storage: { rows: 5, logicalBytes: 2048 }, labels }
      for (const kind of ['bqTable', 'bqView', 'bqMaterializedView', 'bqExternalTable'] as const) {
        const tabsOf = (value?: BigQueryProperties) => {
          const view = { ...bigQueryProperties.view(viewId)!, kind, loading: !value, value }
          const root = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryInspectorBody, { controller: { view } as never, idPrefix: `order-${kind}-${!!value}`, surface: 'full' }) }))
          return [...root.querySelectorAll<HTMLElement>('[role="tab"]')].map(item => item.dataset.inspectorTab)
        }
        const before = tabsOf(), after = tabsOf(stored)
        expect([kind, after.slice(0, before.length)]).toEqual([kind, before])
        expect(after).toEqual(expect.arrayContaining(['storage', 'columns', 'labels']))
      }

      // A pending view shows metadata progress until the free definition is available.
      const viewRoot = el.querySelector(`[data-bigquery-properties="${viewId}"]`)!
      const viewDefTab = viewRoot.querySelector<HTMLButtonElement>('[data-inspector-tab="definition"]')!
      act(() => { viewDefTab.click() })
      expect(viewRoot.textContent).toContain('Loading object metadata')
      expect(viewRoot.textContent).not.toContain('Show CREATE Statement')

      // Fallback to value.columns when schema is [].
      const tbl1Root = el.querySelector(`[data-bigquery-properties="${tbl1}"]`)!
      act(() => { tbl1Root.querySelector<HTMLButtonElement>('[data-inspector-tab="columns"]')!.click() })
      expect(tbl1Root.textContent).toContain('1 column')
      expect(tbl1Root.textContent).not.toContain('This object has no columns')

      // No duplicate heading IDs across simultaneously mounted tabs.
      const ids = [...el.querySelectorAll('h2[id]')].map(h => h.id)
      expect(new Set(ids).size).toBe(ids.length)
    } finally {
      bigQueryProperties.dispose()
      pendingView.resolve({ ok: true, value: richViewProps })
      fixture.dispose()
    }
  })

  it('renders BigQuery Routine Properties with free routines.get definition, Parameters grid, pills and KPIs', async () => {
    const routineProps: BigQueryProperties = {
      name: 'to_cents',
      type: 'function',
      elapsedMs: 6,
      fullName: 'analytics_prod.commerce.to_cents',
      description: 'Convert dollars to integer cents.',
      createdUtc: '2025-02-01 09:00:00 UTC',
      modifiedUtc: '2026-06-01 14:30:00 UTC',
      definition: 'CAST(ROUND(amount * 100) AS INT64)',
      routine: {
        routineType: 'SCALAR_FUNCTION',
        language: 'SQL',
        determinism: 'DETERMINISTIC',
        returnType: 'INT64',
        signature: '(amount NUMERIC) RETURNS INT64',
        arguments: [
          { name: 'amount', type: 'NUMERIC', mode: 'IN', kind: 'FIXED_TYPE' },
          { name: 'currency', type: 'STRING', mode: 'IN', kind: 'FIXED_TYPE' }
        ]
      },
      groups: []
    }
    const { wb, docId, cleanup } = setupUi('bqRoutine', routineProps)
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      const tabIds = [...el.querySelectorAll('[role="tab"]')].map(t => t.getAttribute('data-inspector-tab'))
      expect(tabIds).toEqual(['overview', 'definition', 'parameters'])
      expect(el.textContent).toContain('BigQuery Function')
      expect(el.textContent).toContain('Deterministic')
      expect(el.textContent).toContain('INT64')

      // Definition displays free routines.get SQL immediately with zero billed queries.
      act(() => { el.querySelector<HTMLButtonElement>('[data-inspector-tab="definition"]')!.click() })
      expect(el.textContent).toContain('Free · routines.get')
      expect(el.querySelector('[data-bq-definition-editor]')).not.toBeNull()

      // Parameters tab renders filterable LocalGrid with count.
      act(() => { el.querySelector<HTMLButtonElement>('[data-inspector-tab="parameters"]')!.click() })
      expect(el.textContent).toContain('2 parameters')
      expect(el.querySelector('input[aria-label="Filter Parameters"]')).not.toBeNull()
    } finally {
      cleanup()
    }
  })

  it('renders BigQuery Dataset Properties without Definition or Script As, with 2-level crumbs, KMS, expiration and Labels', async () => {
    const datasetProps: BigQueryProperties = {
      name: 'commerce',
      type: 'dataset',
      elapsedMs: 5,
      fullName: 'analytics_prod.commerce',
      location: 'EU',
      description: 'Core commerce warehouse dataset.',
      createdUtc: '2024-01-05 00:00:00 UTC',
      modifiedUtc: '2026-11-20 12:00:00 UTC',
      labels: [{ key: 'domain', value: 'commerce' }, { key: 'pii', value: 'restricted' }],
      dataset: {
        friendlyName: 'Commerce Warehouse',
        defaultTableExpirationMs: 86_400_000 * 90,
        defaultPartitionExpirationMs: 86_400_000 * 30,
        kmsKeyName: 'projects/analytics_prod/locations/eu/keyRings/bq/cryptoKeys/main',
        defaultCollation: 'und:ci',
        isCaseInsensitive: true,
        maxTimeTravelHours: 168,
        storageBillingModel: 'PHYSICAL'
      },
      groups: []
    }
    const fixture = workbenchFixture({ platform: 'win32', activeElement: () => document.activeElement })
    const bigQueryProperties = new BigQueryPropertiesService({
      targetIdOf: () => undefined,
      api: { bigQueryProperties: vi.fn(async () => ({ ok: true as const, value: datasetProps })) },
      documents: fixture.documents,
      connections: new ConnectionsStore([{ id: 'bq-1' }])
    })
    const wb = Object.assign(Object.create(null), fixture, { bigQueryProperties }) as unknown as Workbench
    const dsNode: ExplorerMenuNode = {
      id: 9, connectionId: 'bq-1', lost: false, kind: 'bqDataset', label: 'commerce',
      ref: { type: 'object', object: { kind: 'bqDataset', project: 'analytics_prod', name: 'commerce' } }
    } as ExplorerMenuNode
    const docId = bigQueryProperties.open(dsNode)!
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const el = mount(createElement(WorkbenchProvider, { workbench: wb, children: createElement(BigQueryPropertiesTab, { documentId: docId }) }))
      const tabIds = [...el.querySelectorAll('[role="tab"]')].map(t => t.getAttribute('data-inspector-tab'))
      expect(tabIds).toEqual(['overview', 'labels'])
      expect(el.textContent).toContain('BigQuery Dataset')
      expect(el.textContent).toContain('CMEK')
      expect(el.textContent).toContain('90 days')
      expect(el.textContent).toContain('projects/analytics_prod/locations/eu/keyRings/bq/cryptoKeys/main')
      // Dataset has no Script As button and 2-level crumbs (connection › project, not repeating dataset).
      expect(el.textContent).not.toContain('Script As')
      expect(el.querySelectorAll('.document-crumb')).toHaveLength(2)

      act(() => { el.querySelector<HTMLButtonElement>('[data-inspector-tab="labels"]')!.click() })
      expect(el.textContent).toContain('domain')
      expect(el.textContent).toContain('restricted')
    } finally {
      bigQueryProperties.dispose()
      fixture.dispose()
    }
  })

  it('matches implicit IN mode and (unnamed) parameters when filtering routine arguments', () => {
    const args = [
      { name: 'amount', type: 'NUMERIC' },
      { name: 'total', type: 'FLOAT64', mode: 'OUT' },
      { name: '', type: 'STRING' }
    ]
    expect(routineArgumentsToLocalTable(args, 'in').rows).toEqual([
      ['amount', 'NUMERIC', 'IN', ''],
      ['(unnamed)', 'STRING', 'IN', '']
    ])
    expect(routineArgumentsToLocalTable(args, 'unnamed').rows).toEqual([
      ['(unnamed)', 'STRING', 'IN', '']
    ])
    expect(routineArgumentsToLocalTable(args, 'out').rows).toEqual([
      ['total', 'FLOAT64', 'OUT', '']
    ])
  })

  it('cancels in-flight bigquery.properties requests via explorerCancel on refresh, disconnect, close, and dispose', () => {
    const fixture = workbenchFixture({ platform: 'win32', activeElement: () => document.activeElement })
    const connections = new ConnectionsStore([{ id: 'bq-1' }])
    const explorerCancel = vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } }))
    const bigQueryPropertiesApi = vi.fn(() => new Promise<ApiResult<BigQueryProperties>>(() => {}))
    let ids = 0
    const service = new BigQueryPropertiesService({
      targetIdOf: () => undefined,
      api: { bigQueryProperties: bigQueryPropertiesApi, explorerCancel },
      documents: fixture.documents,
      connections,
      newId: () => `bq-prop-${++ids}`
    })
    try {
      const firstDoc = service.open(node('bqTable'))!
      const req1 = (bigQueryPropertiesApi.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId
      void service.refresh(firstDoc)
      expect(explorerCancel).toHaveBeenCalledWith([req1])
      const req2 = (bigQueryPropertiesApi.mock.calls[1] as unknown as [{ requestId: string }])[0].requestId
      service.closed(firstDoc)
      expect(explorerCancel).toHaveBeenCalledWith([req2])

      const secondDoc = service.open(node('bqTable', { label: 'customers', ref: { type: 'object', object: { kind: 'bqTable', project: 'varia-alpha', dataset: 'sales', name: 'customers' } } }))!
      const req3 = (bigQueryPropertiesApi.mock.calls[2] as unknown as [{ requestId: string }])[0].requestId
      connections.set([])
      expect(explorerCancel).toHaveBeenCalledWith([req3])

      connections.set([{ id: 'bq-1' }])
      void service.refresh(secondDoc)
      const req4 = (bigQueryPropertiesApi.mock.calls[3] as unknown as [{ requestId: string }])[0].requestId
      service.dispose()
      expect(explorerCancel).toHaveBeenCalledWith([req4])
    } finally {
      service.dispose()
      fixture.dispose()
    }
  })
})
