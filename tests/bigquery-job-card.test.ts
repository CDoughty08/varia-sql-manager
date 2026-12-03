// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { formatSlotTime } from '../src/shared/bigquery/cost'
import { consoleJobLink, consoleTableLink } from '../src/shared/bigquery/history'
import type { BigQueryJobSummary } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { BigQueryPropertiesService } from '../src/renderer/src/explorer/BigQueryPropertiesService'
import {
  abbreviateSegment, destinationQuerySql, destinationSqlRef, jobDetailFacts, shortDestinationDisplay, tempTableExpiry
} from '../src/renderer/src/results/bigquery-job-card'
import MessagesView from '../src/renderer/src/results/MessagesView'
import { summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups = new Set<() => void>()
afterEach(() => {
  for (const cleanup of [...cleanups].reverse()) cleanup()
  cleanups.clear()
  document.body.replaceChildren()
  delete (window as unknown as { varia?: unknown }).varia
})

const nowMs = Date.UTC(2026, 11, 2, 21, 10, 0)

function sampleJob(overrides: Partial<BigQueryJobSummary> = {}): BigQueryJobSummary {
  return {
    project: 'varia-289ed',
    jobId: 'varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90',
    location: 'US',
    statementType: 'SELECT',
    bytesProcessed: 1_331_439_861,
    bytesBilled: 1_331_439_861,
    cacheHit: false,
    slotMs: 4820,
    user: 'CDoughty08@gmail.com',
    createdAt: nowMs - 2_000,
    startedAt: nowMs - 1_500,
    endedAt: nowMs - 80,
    priority: 'INTERACTIVE',
    maximumBytesBilled: 10_737_418_240,
    session: true,
    labels: [{ key: 'varia_client', value: 'varia' }],
    destination: {
      project: 'varia-289ed',
      dataset: '_7e4a9b2c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a',
      table: 'anon_f8b2c4d6_1234_4a9b_8c7d_9e0f1a2b3c4d',
      temporary: true
    },
    ...overrides
  }
}

describe('BigQuery job card helpers', () => {
  it('formats slot time identically to BigQueryCost.SlotTime and builds console table links', () => {
    expect(formatSlotTime(0)).toBe('0 ms')
    expect(formatSlotTime(250)).toBe('250 ms')
    expect(formatSlotTime(1250)).toBe('1.3 s')
    expect(formatSlotTime(184_000)).toBe('3 min 4 s')
    expect(formatSlotTime(7_500_000)).toBe('2 h 5 min')
    expect(consoleTableLink('varia-289ed', 'varia-289ed', '_anon_1', 'anon_t')).toBe(
      'https://console.cloud.google.com/bigquery?project=varia-289ed&p=varia-289ed&d=_anon_1&t=anon_t&page=table'
    )
  })

  it('quotes, abbreviates, and generates ready-to-run SELECT SQL for destination tables', () => {
    const job = sampleJob()
    const dest = job.destination!
    expect(destinationSqlRef(dest)).toBe('`varia-289ed._7e4a9b2c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a.anon_f8b2c4d6_1234_4a9b_8c7d_9e0f1a2b3c4d`')
    expect(abbreviateSegment('orders', 18)).toBe('orders')
    expect(shortDestinationDisplay(dest)).toContain('varia-289ed._7e4a')
    expect(shortDestinationDisplay(dest)).toContain('…')
    expect(destinationQuerySql(dest, job)).toBe(
      '-- Temporary result table from BigQuery job varia-289ed:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90\n'
      + 'SELECT *\nFROM `varia-289ed._7e4a9b2c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a.anon_f8b2c4d6_1234_4a9b_8c7d_9e0f1a2b3c4d`\nLIMIT 1000;\n'
    )
  })

  it('computes ~24h expiry for real timestamps and ignores synthetic emulator stubs', () => {
    const fresh = tempTableExpiry({ endedAt: nowMs - 60_000, cacheHit: false }, nowMs)
    expect(fresh).toMatchObject({ expired: false, label: 'Expires in ~23h 59m' })
    const cached = tempTableExpiry({ endedAt: nowMs - 2 * 60 * 60_000, cacheHit: true }, nowMs)
    expect(cached).toMatchObject({ expired: false, label: '~22h 0m (cached)' })
    const expired = tempTableExpiry({ endedAt: nowMs - 30 * 60 * 60_000, cacheHit: false }, nowMs)
    expect(expired).toMatchObject({ expired: true, label: 'Expired 6h ago' })
    expect(tempTableExpiry({ endedAt: 2, createdAt: 1 }, nowMs)).toBeUndefined()
  })

  it('builds Console-parity job detail facts respecting Show cost as Bytes only', () => {
    const job = sampleJob()
    const priced = jobDetailFacts(job, true, 1420)
    expect(priced.find(f => f.label === 'Job ID')?.value).toBe('varia-289ed:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90')
    expect(priced.find(f => f.label === 'User')?.value).toBe('CDoughty08@gmail.com')
    expect(priced.find(f => f.label === 'Bytes billed')?.value).toContain('$')
    expect(priced.find(f => f.label === 'Use legacy SQL')?.value).toBe('false (GoogleSQL)')
    expect(priced.find(f => f.label === 'Job priority')?.value).toBe('INTERACTIVE')
    expect(priced.find(f => f.label === 'Session')?.value).toBe('Active tab session')
    const bytesOnly = jobDetailFacts(job, false, 1420)
    expect(bytesOnly.find(f => f.label === 'Bytes billed')?.value).not.toContain('$')
  })
})

describe('BigQueryJobCard in MessagesView', () => {
  function setup(job: BigQueryJobSummary, options?: { compact?: boolean; connected?: boolean }) {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const writeClipboardText = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { varia: { writeClipboardText: typeof writeClipboardText } }).varia = { writeClipboardText }
    const bigQueryProperties = { openObject: vi.fn(() => 'props-doc-1') }
    const bqOptions = { provider: 'bigquery' as const, project: 'varia-289ed', authentication: 'gcloud' as const, dataset: 'analytics_prod' }
    const bqConn = {
      id: 'bq-1',
      server: 'varia-289ed',
      database: 'analytics_prod',
      serverVersion: 'BigQuery',
      login: 'CDoughty08@gmail.com',
      providerId: 'bigquery' as const,
      generation: 1
    }
    if (options?.connected !== false) {
      f.connections.add(bqConn, bqOptions)
    }
    const doc = f.documents.create('query.sql', 'SELECT 1', 'analytics_prod', options?.connected !== false ? bqConn.id : undefined)
    f.results.begin(doc.id, 'q1')
    void f.results.finish(doc.id, 'q1', {
      summary: {
        ...summaryOf([], { messages: [{ text: '(42 rows affected)', kind: 'info' }] }),
        job
      }
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    const wb = { ...f, bigQueryProperties } as unknown as Workbench
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id], firstError: options?.compact })
      }))
    })
    return { f, doc, host, writeClipboardText, bigQueryProperties }
  }

  it('renders the Job Summary Card with clickable temp table, Copy, Query in New Tab, Insert, and expandable Job details', async () => {
    const job = sampleJob({ endedAt: Date.now() - 60_000, createdAt: Date.now() - 62_000, startedAt: Date.now() - 61_500 })
    const { f, doc, host, writeClipboardText, bigQueryProperties } = setup(job)
    const card = host.querySelector('[data-bq-job-card]')!
    expect(card).not.toBeNull()
    expect(card.textContent).toContain('Job completed')
    expect(card.textContent).toContain('Temporary table')
    expect(card.textContent).toContain('Expires in ~')

    // Clicking the table hyperlink opens BigQuery Properties directly for the temp table.
    const tableLink = card.querySelector<HTMLButtonElement>('.bq-job-table-link')!
    act(() => { tableLink.click() })
    expect(bigQueryProperties.openObject).toHaveBeenCalledWith('bq-1', {
      kind: 'bqTable',
      project: job.destination!.project,
      dataset: job.destination!.dataset,
      name: job.destination!.table
    })

    // Copy SQL Ref writes the backticked path.
    const copyRefBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Copy SQL Ref'))!
    await act(async () => { copyRefBtn.click() })
    expect(writeClipboardText).toHaveBeenCalledWith(destinationSqlRef(job.destination!))

    // Console Link writes the BigQuery console job URL.
    const consoleBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Console Link'))!
    await act(async () => { consoleBtn.click() })
    expect(writeClipboardText).toHaveBeenCalledWith(consoleJobLink(job.project, job.jobId, job.location))

    // Query in New Tab opens a new query document with SELECT * FROM `...` LIMIT 1000;.
    const beforeDocs = f.documents.getSnapshot().documents.length
    const queryBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Query in New Tab'))!
    act(() => { queryBtn.click() })
    const docsAfter = f.documents.getSnapshot().documents
    expect(docsAfter.length).toBe(beforeDocs + 1)
    const newDoc = docsAfter.at(-1)!
    expect(f.documents.getModel(newDoc.id)?.getValue()).toContain(`FROM ${destinationSqlRef(job.destination!)}`)

    // Insert appends/inserts the backticked table ref into the query tab's model.
    const insertBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Insert')!
    act(() => { insertBtn.click() })
    expect(f.documents.getModel(doc.id)?.getValue()).toContain(destinationSqlRef(job.destination!))

    // Job details toggle expands Console-parity metadata grid + labels.
    expect(card.querySelector('.bq-job-details')).toBeNull()
    const detailsBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Job details'))!
    act(() => { detailsBtn.click() })
    const details = card.querySelector('.bq-job-details')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain('CDoughty08@gmail.com')
    expect(details.textContent).toContain('INTERACTIVE')
    expect(details.textContent).toContain('false (GoogleSQL)')
    expect(details.textContent).toContain('varia_client=varia')
  })

  it('maps multi-statement script child temporary tables to their result index and #Name label', () => {
    const job = sampleJob({
      statementType: 'SCRIPT',
      destination: undefined,
      endedAt: Date.now() - 60_000,
      childTables: [
        {
          resultIndex: 1,
          name: 'Top Customers',
          jobId: 'child_1',
          location: 'US',
          rows: 50,
          bytesProcessed: 2_000_000,
          destination: { project: 'varia-289ed', dataset: '_script_1', table: 'anon_1', temporary: true }
        },
        {
          resultIndex: 2,
          name: 'Unpaid Aging',
          jobId: 'child_2',
          location: 'US',
          rows: 6,
          bytesProcessed: 500_000,
          destination: { project: 'varia-289ed', dataset: '_script_1', table: 'anon_2', temporary: true }
        }
      ]
    })
    const { host, bigQueryProperties } = setup(job)
    const rows = host.querySelectorAll('.bq-job-child-row')
    expect(rows.length).toBe(2)
    expect(rows[0].textContent).toContain('Top Customers')
    expect(rows[0].textContent).toContain('50 rows')
    expect(rows[1].textContent).toContain('Unpaid Aging')
    const secondLink = rows[1].querySelector<HTMLButtonElement>('.bq-job-table-link')!
    act(() => { secondLink.click() })
    expect(bigQueryProperties.openObject).toHaveBeenCalledWith('bq-1', {
      kind: 'bqTable', project: 'varia-289ed', dataset: '_script_1', name: 'anon_2'
    })
  })

  it('disables table actions when a temporary table has expired after 24 hours', () => {
    const oldMs = Date.now() - 30 * 60 * 60_000
    const job = sampleJob({ createdAt: oldMs, startedAt: oldMs, endedAt: oldMs })
    const { host } = setup(job)
    const card = host.querySelector('[data-bq-job-card]')!
    expect(card.textContent).toContain('Expired')
    expect(card.querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(true)
    const inspectBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Inspect Properties')) as HTMLButtonElement
    expect(inspectBtn.disabled).toBe(true)
  })

  it('degrades to compact inline rows inside the Results pane MessagesStrip', () => {
    const job = sampleJob({ endedAt: Date.now() - 60_000 })
    const { host } = setup(job, { compact: true })
    expect(host.querySelector('[data-bq-job-card]')).toBeNull()
    expect(host.textContent).toContain('Job ID: varia-289ed:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90')
    expect(host.textContent).toContain('Temporary table:')
  })

  it('opens and deduplicates an anonymous temporary table via BigQueryPropertiesService.openObject', () => {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const bigQueryProperties = vi.fn().mockResolvedValue({ ok: true, value: { name: 'anon_1', type: 'table', groups: [], elapsedMs: 5 } })
    const service = new BigQueryPropertiesService({
      api: { bigQueryProperties },
      documents: f.documents
    })
    cleanups.add(() => service.dispose())
    const id1 = service.openObject('bq-1', { kind: 'bqTable', project: 'varia-289ed', dataset: '_anon_1', name: 'anon_1' })
    const id2 = service.openObject('bq-1', { kind: 'bqTable', project: 'varia-289ed', dataset: '_anon_1', name: 'anon_1' })
    expect(id1).toBeTruthy()
    expect(id2).toBe(id1)
    expect(f.documents.get(id1!)?.name).toBe('Temporary table · anon_1')
    expect(bigQueryProperties).toHaveBeenCalledTimes(1)
  })
})
