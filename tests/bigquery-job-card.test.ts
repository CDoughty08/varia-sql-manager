// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { formatSlotTime } from '../src/shared/bigquery/cost'
import { consoleJobLink, consoleTableLink } from '../src/shared/bigquery/history'
import type { BigQueryJobSummary, MultiQueryTargetPhase } from '../src/shared/contracts'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { BigQueryPropertiesService } from '../src/renderer/src/explorer/BigQueryPropertiesService'
import {
  abbreviateSegment, crossEngineBigQueryInsertEdit, destinationQuerySql, destinationSqlRef, jobDetailFacts, shortDestinationDisplay, tempTableExpiry
} from '../src/renderer/src/results/bigquery-job-card'
import { parseCrossEngineSql, serializeCrossEngineSql } from '../src/shared/multi-query'
import BigQueryJobCard, { jobLinkConnection, type JobCardStatus } from '../src/renderer/src/results/BigQueryJobCard'
import MessagesView from '../src/renderer/src/results/MessagesView'
import { summaryOf } from './fixtures/results'
import { type TestModel } from './fixtures/documents'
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
    project: 'example-project',
    jobId: 'varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90',
    location: 'US',
    statementType: 'SELECT',
    bytesProcessed: 1_331_439_861,
    bytesBilled: 1_331_439_861,
    cacheHit: false,
    slotMs: 4820,
    user: 'analyst@example.com',
    createdAt: nowMs - 2_000,
    startedAt: nowMs - 1_500,
    endedAt: nowMs - 80,
    priority: 'INTERACTIVE',
    useLegacySql: false,
    maximumBytesBilled: 10_737_418_240,
    session: true,
    labels: [{ key: 'varia_client', value: 'varia' }],
    destination: {
      project: 'example-project',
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
    expect(formatSlotTime(1150)).toBe('1.2 s')
    expect(formatSlotTime(1250)).toBe('1.3 s')
    expect(formatSlotTime(184_000)).toBe('3 min 4 s')
    expect(formatSlotTime(7_500_000)).toBe('2 h 5 min')
    expect(consoleTableLink('example-project', 'example-project', '_anon_1', 'anon_t')).toBe(
      'https://console.cloud.google.com/bigquery?project=example-project&p=example-project&d=_anon_1&t=anon_t&page=table'
    )
  })

  it('quotes, abbreviates without splitting surrogate pairs, and generates sanitized SELECT SQL', () => {
    const job = sampleJob()
    const dest = job.destination!
    expect(destinationSqlRef(dest)).toBe('`example-project._7e4a9b2c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a.anon_f8b2c4d6_1234_4a9b_8c7d_9e0f1a2b3c4d`')
    expect(abbreviateSegment('orders', 18)).toBe('orders')
    // Non-BMP code points (surrogate pairs) must never be sliced into lone surrogates.
    const emojiName = '🔥'.repeat(24)
    const abbreviated = abbreviateSegment(emojiName, 12)
    expect([...abbreviated].length).toBe(12)
    expect(/[\uD800-\uDFFF]/.test(abbreviated.replace(/\p{Extended_Pictographic}/gu, ''))).toBe(false)
    expect(shortDestinationDisplay(dest)).toContain('example-project._7e4a')
    expect(shortDestinationDisplay(dest)).toContain('…')
    expect(destinationQuerySql(dest, job)).toBe(
      '-- Temporary result table from BigQuery job example-project:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90\n'
      + 'SELECT *\nFROM `example-project._7e4a9b2c1d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a.anon_f8b2c4d6_1234_4a9b_8c7d_9e0f1a2b3c4d`\nLIMIT 1000;\n'
    )
    // Newlines/control characters in label or jobId must never break out of the SQL comment header.
    const injected = destinationQuerySql(dest, { ...job, jobId: 'job_1\nDROP TABLE ds.t; --' }, 'Top\r\nDELETE FROM ds.t')
    const headerLine = injected.split('\n')[0]!
    expect(headerLine.startsWith('-- ')).toBe(true)
    expect(injected.split('\n')[1]).toBe('SELECT *')
  })

  it('computes ~24h expiry for real timestamps, marks cache hits explicitly, and ignores synthetic stubs', () => {
    const fresh = tempTableExpiry({ endedAt: nowMs - 60_000, cacheHit: false }, nowMs)
    expect(fresh).toMatchObject({ expired: false, label: 'Expires in ~23h 59m' })
    const cached = tempTableExpiry({ endedAt: nowMs - 2 * 60 * 60_000, cacheHit: true }, nowMs)
    expect(cached).toMatchObject({ expired: false, label: 'Cached · may expire sooner' })
    const expired = tempTableExpiry({ endedAt: nowMs - 30 * 60 * 60_000, cacheHit: false }, nowMs)
    expect(expired).toMatchObject({ expired: true, label: 'Expired 6h ago' })
    expect(tempTableExpiry({ endedAt: 2, createdAt: 1 }, nowMs)).toBeUndefined()
  })

  it('builds Console-parity job detail facts respecting Show cost as Bytes only and omits unknown useLegacySql', () => {
    const job = sampleJob()
    const priced = jobDetailFacts(job, true, 1420)
    expect(priced.find(f => f.label === 'Job ID')?.value).toBe('example-project:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90')
    expect(priced.find(f => f.label === 'Creation time')?.value).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
    expect(priced.find(f => f.label === 'User')?.value).toBe('analyst@example.com')
    expect(priced.find(f => f.label === 'Bytes billed')?.value).toContain('$')
    expect(priced.find(f => f.label === 'Use legacy SQL')?.value).toBe('false (GoogleSQL)')
    expect(priced.find(f => f.label === 'Job priority')?.value).toBe('INTERACTIVE')
    expect(priced.find(f => f.label === 'Session')?.value).toBe('Active tab session')
    // Monospace is for IDs and table names only; Job ID sits at the end spanning the full width so short facts show first.
    expect(priced.filter(f => f.mono).map(f => f.label)).toEqual(['Destination table', 'Job ID'])
    expect(priced.at(-1)).toMatchObject({ label: 'Job ID', mono: true, wide: true })
    expect(priced[0]?.label).toBe('User')
    expect(priced.find(f => f.label === 'Destination table')).toMatchObject({ lead: 'Temporary table · ', value: expect.stringMatching(/^`.+`$/) })
    const bytesOnly = jobDetailFacts(job, false, 1420)
    expect(bytesOnly.find(f => f.label === 'Bytes billed')?.value).not.toContain('$')
    const noLegacyFlag = jobDetailFacts(sampleJob({ useLegacySql: undefined }), true, 1420)
    expect(noLegacyFlag.find(f => f.label === 'Use legacy SQL')).toBeUndefined()
  })

  it('refuses lost or disconnecting connections in jobLinkConnection', () => {
    const live = {
      id: 'bq-1',
      providerId: 'bigquery' as const,
      server: 'example-project',
      database: 'analytics_prod',
      serverVersion: 'BigQuery',
      generation: 1,
      options: { provider: 'bigquery' as const, project: 'example-project', authentication: 'gcloud' as const }
    }
    expect(jobLinkConnection('example-project', 'bq-1', [live])).toBe('bq-1')
    expect(jobLinkConnection('example-project', 'bq-1', [{ ...live, lost: true }])).toBeUndefined()
    expect(jobLinkConnection('example-project', 'bq-1', [{ ...live, lifecycle: { state: 'disconnecting', handle: { id: 'bq-1', generation: 1 }, attemptId: 'a-1' } }])).toBeUndefined()
    expect(jobLinkConnection('other-project', 'bq-1', [live])).toBeUndefined()
  })
})

describe('BigQueryJobCard in MessagesView', () => {
  function setup(job: BigQueryJobSummary, options?: {
    compact?: boolean
    connected?: boolean
    finishStatus?: 'completed' | 'failed' | 'cancelled' | 'timedOut' | 'detached' | 'superseded' | 'completedWithErrors'
    closed?: boolean
  }) {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const writeClipboardText = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { varia: { writeClipboardText: typeof writeClipboardText } }).varia = { writeClipboardText }
    const bigQueryProperties = { openObject: vi.fn(() => 'props-doc-1') }
    const bqOptions = { provider: 'bigquery' as const, project: 'example-project', authentication: 'gcloud' as const, dataset: 'analytics_prod' }
    const bqConn = {
      id: 'bq-1',
      server: 'example-project',
      database: 'analytics_prod',
      serverVersion: 'BigQuery',
      login: 'analyst@example.com',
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
        ...summaryOf([], { status: options?.finishStatus ?? 'completed', messages: [{ text: '(42 rows affected)', kind: 'info' }] }),
        job
      }
    })
    if (options?.closed) {
      f.results.closeResults(doc.id)
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    const wb = { ...f, bigQueryProperties } as unknown as Workbench
    const render = (compact = options?.compact) => act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id], firstError: compact })
      }))
    })
    render()
    return { f, doc, host, writeClipboardText, bigQueryProperties, render, detach: () => act(() => root.render(null)) }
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

    // Copy SQL Ref writes the backticked path and announces to screen readers.
    const copyRefBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Copy SQL Ref'))!
    await act(async () => { copyRefBtn.click() })
    expect(writeClipboardText).toHaveBeenCalledWith(destinationSqlRef(job.destination!))
    expect(card.querySelector('[role="status"]')?.textContent).toContain('Copied table SQL reference')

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
    expect(details.textContent).toContain('analyst@example.com')
    expect(details.textContent).toContain('INTERACTIVE')
    expect(details.textContent).toContain('false (GoogleSQL)')
    expect(details.textContent).toContain('varia_client=varia')
    // Only the ID and the table's name are in the code font; the words before the name are not. Job ID spans full width at the end.
    const facts = [...details.querySelectorAll('.bq-job-fact')].map(fact => ({ label: fact.querySelector('dt')!.textContent, text: fact.querySelector('dd')!.textContent, mono: fact.querySelector('.bq-job-mono')?.textContent, wide: fact.hasAttribute('data-wide') }))
    expect(facts.filter(fact => fact.mono !== undefined)).toEqual([
      { label: 'Destination table', text: `Temporary table · ${destinationSqlRef(job.destination!)}`, mono: destinationSqlRef(job.destination!), wide: false },
      { label: 'Job ID', text: expect.any(String), mono: facts.find(fact => fact.label === 'Job ID')!.text, wide: true }
    ])
    expect(detailsBtn.textContent).toContain('Hide job details')
  })

  it.each([
    { pane: 'a tall pane, below the header that stays over them', height: 200, scrolls: false, detailsTop: 70 },
    { pane: 'a pane its wrapped header would fill, at the top as the header scrolls away', height: 70, scrolls: true, detailsTop: 0 },
    { pane: 'a narrow split with two output toolbar rows', height: 34, drawn: 33.6875, scrolls: true, detailsTop: 0, closedScroll: 38 }
  ])('opens Job details in $pane, scrolling only the jobs', ({ height, drawn = height, scrolls, detailsTop, closedScroll = 8 }) => {
    const { host } = setup(sampleJob())
    const body = host.querySelector<HTMLElement>('.messages')!, head = body.querySelector<HTMLElement>('.bq-job-card-head')!
    const box = (element: Element, top: () => number, size: number) => { element.getBoundingClientRect = () => new DOMRect(0, top(), 500, size) }
    // The dock's body starts 600 px down and is scrolled to its end; the card's header is 71 px tall, the details 300.
    Object.defineProperty(head, 'offsetHeight', { configurable: true, value: 71 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: height })
    box(body, () => 600, drawn)
    box(host.querySelector('.bq-job-card')!, () => 608 - body.scrollTop, 400)
    const into = vi.spyOn(Element.prototype, 'scrollIntoView'), rect = Element.prototype.getBoundingClientRect
    cleanups.add(() => { into.mockRestore(); Element.prototype.getBoundingClientRect = rect })
    Element.prototype.getBoundingClientRect = function () { return this.classList.contains('bq-job-details') ? new DOMRect(0, 780 - body.scrollTop, 500, 300) : rect.call(this) }
    const button = [...head.querySelectorAll('button')].find(button => button.textContent?.includes('Job details'))!
    box(button, () => (scrolls ? 608 - body.scrollTop : Math.max(600, 608 - body.scrollTop)) + 38, 24)
    const toggle = () => act(() => { button.click() })
    toggle()
    expect([head.hasAttribute('data-scrolls'), body.querySelector('.bq-job-details')!.getBoundingClientRect().top - 600, into.mock.calls.length]).toEqual([scrolls, detailsTop, 0])
    // Closed again, show the entire header when it fits and at least the disclosure when it doesn't.
    body.scrollTop = 180 // Further into a long card, the sticky button stays pinned above its details.
    toggle()
    expect([body.querySelector('.bq-job-details'), body.scrollTop]).toEqual([null, closedScroll])
    expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(600)
    expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(600 + drawn)
  })

  it('inserts into the secondary GoogleSQL model in Cross-Engine Split mode without mutating the primary T-SQL model', () => {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const sqlConn = { id: 'sql-1', server: 'sql-host', database: 'Sales', serverVersion: '16.0', login: 'sa', providerId: 'sqlserver' as const, generation: 1 }
    const bqConn = { id: 'bq-1', server: 'example-project', database: 'analytics_prod', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 1 }
    f.connections.add(sqlConn, { provider: 'sqlserver', server: 'sql-host', database: 'Sales', authentication: 'sql', trustServerCertificate: true })
    f.connections.add(bqConn, { provider: 'bigquery', project: 'example-project', authentication: 'gcloud', dataset: 'analytics_prod' })
    const doc = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1 -- tsql',
      bigQuerySql: 'SELECT 2 -- googlesql',
      targets: [
        { targetId: 't-sql', connectionId: sqlConn.id, database: 'Sales', enabled: true, provider: 'sqlserver' },
        { targetId: 't-bq', connectionId: bqConn.id, database: 'analytics_prod', enabled: true, provider: 'bigquery' }
      ]
    })
    const job = sampleJob({ endedAt: Date.now() - 60_000 })
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(BigQueryJobCard, { job, tabId: doc.id, connectionId: bqConn.id, status: 'completed' })
      }))
    })
    const insertBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Insert')!
    act(() => { insertBtn.click() })
    expect(f.documents.getModel(doc.id)?.getValue()).toBe('SELECT 1 -- tsql')
    expect(f.documents.getSecondaryModel(doc.id)?.getValue()).toContain(destinationSqlRef(job.destination!))
  })

  it('inserts strictly inside the BigQuery section in Cross-Engine File mode for both dialect orderings', () => {
    const ref = '`example-project._anon.t1`'
    const linesOf = (text: string) => {
      const split = text.split('\n')
      return { count: split.length, maxCol: (line: number) => (split[line - 1]?.length ?? 0) + 1 }
    }

    // 1. sqlserver first, bigquery second: caret in T-SQL (line 2) or on header (line 3) appends into BigQuery section (line 4).
    const sqlFirst = serializeCrossEngineSql('SELECT 1 -- tsql', 'SELECT 2 -- bq')
    const m1 = linesOf(sqlFirst)
    expect(crossEngineBigQueryInsertEdit(sqlFirst, m1.count, m1.maxCol, ref, { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 }))
      .toEqual({ range: { startLineNumber: 4, startColumn: 15, endLineNumber: 4, endColumn: 15 }, text: '\n' + ref })
    expect(crossEngineBigQueryInsertEdit(sqlFirst, m1.count, m1.maxCol, ref, { startLineNumber: 3, startColumn: 5, endLineNumber: 3, endColumn: 5 }))
      .toEqual({ range: { startLineNumber: 4, startColumn: 15, endLineNumber: 4, endColumn: 15 }, text: '\n' + ref })
    expect(crossEngineBigQueryInsertEdit(sqlFirst, m1.count, m1.maxCol, ref, { startLineNumber: 4, startColumn: 8, endLineNumber: 4, endColumn: 9 }))
      .toEqual({ range: { startLineNumber: 4, startColumn: 8, endLineNumber: 4, endColumn: 9 }, text: ref })

    // 2. bigquery first, sqlserver second: caret in T-SQL (line 4) appends at end of BigQuery section (line 2), never at EOF!
    const bqFirst = '-- #Dialect="bigquery"\nSELECT 2 -- bq\n-- #Dialect="sqlserver"\nSELECT 1 -- tsql'
    const m2 = linesOf(bqFirst)
    expect(crossEngineBigQueryInsertEdit(bqFirst, m2.count, m2.maxCol, ref, { startLineNumber: 4, startColumn: 1, endLineNumber: 4, endColumn: 1 }))
      .toEqual({ range: { startLineNumber: 2, startColumn: 15, endLineNumber: 2, endColumn: 15 }, text: '\n' + ref })

    // 3. Empty bigquery section immediately before sqlserver header: inserts new line strictly between headers.
    const emptyBqFirst = '-- #Dialect="bigquery"\n-- #Dialect="sqlserver"\nSELECT 1'
    const m3 = linesOf(emptyBqFirst)
    expect(crossEngineBigQueryInsertEdit(emptyBqFirst, m3.count, m3.maxCol, ref, { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 1 }))
      .toEqual({ range: { startLineNumber: 1, startColumn: 23, endLineNumber: 1, endColumn: 23 }, text: '\n' + ref })

    // 4. End-to-end click on Insert in Cross-Engine File mode keeps both dialect sections valid.
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const sqlConn = { id: 'sql-1', server: 'sql-host', database: 'Sales', serverVersion: '16.0', login: 'sa', providerId: 'sqlserver' as const, generation: 1 }
    const bqConn = { id: 'bq-1', server: 'example-project', database: 'analytics_prod', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 1 }
    f.connections.add(sqlConn, { provider: 'sqlserver', server: 'sql-host', database: 'Sales', authentication: 'sql', trustServerCertificate: true })
    f.connections.add(bqConn, { provider: 'bigquery', project: 'example-project', authentication: 'gcloud', dataset: 'analytics_prod' })
    const doc = f.documents.openMultiQuery({
      mode: 'cross',
      sql: 'SELECT 1 -- tsql',
      bigQuerySql: 'SELECT 2 -- bq',
      targets: [
        { targetId: 't-sql', connectionId: sqlConn.id, database: 'Sales', enabled: true, provider: 'sqlserver' },
        { targetId: 't-bq', connectionId: bqConn.id, database: 'analytics_prod', enabled: true, provider: 'bigquery' }
      ]
    })
    expect(f.documents.setCrossView(doc.id, 'file')).toEqual({ ok: true })
    ;(f.documents.getModel(doc.id) as unknown as TestModel).edit(bqFirst)
    const job = sampleJob({ endedAt: Date.now() - 60_000 })
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(BigQueryJobCard, { job, tabId: doc.id, connectionId: bqConn.id, status: 'completed' })
      }))
    })
    const insertBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Insert')!
    act(() => { insertBtn.click() })
    const parsed = parseCrossEngineSql(f.documents.getModel(doc.id)!.getValue())
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.sqlserver).toBe('SELECT 1 -- tsql')
      expect(parsed.bigquery).toContain(destinationSqlRef(job.destination!))
    }
  })

  it('updates job actions on reconnect and restores only the original tab details without replaying copy feedback', async () => {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const writeClipboardText = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { varia: { writeClipboardText: typeof writeClipboardText } }).varia = { writeClipboardText }
    const bigQueryProperties = { openObject: vi.fn(() => 'props-doc-1') }
    const bqOptions = { provider: 'bigquery' as const, project: 'example-project', authentication: 'gcloud' as const, dataset: 'analytics_prod' }
    const bqConn = { id: 'bq-1', server: 'example-project', database: 'analytics_prod', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 1 }
    f.connections.add(bqConn, bqOptions)

    // Start Tab 1 disconnected: Inspect Properties is disabled.
    const doc1 = f.documents.create('tab1.sql', 'SELECT 1', 'analytics_prod', undefined)
    const job1 = sampleJob({ jobId: 'job_tab_1', endedAt: Date.now() - 60_000 })
    f.results.begin(doc1.id, 'q1')
    void f.results.finish(doc1.id, 'q1', { summary: { ...summaryOf([]), job: job1 } })

    const doc2 = f.documents.create('tab2.sql', 'SELECT 2', 'analytics_prod', bqConn.id)
    const job2 = sampleJob({ jobId: 'job_tab_2', endedAt: Date.now() - 60_000 })
    f.results.begin(doc2.id, 'q2')
    void f.results.finish(doc2.id, 'q2', { summary: { ...summaryOf([]), job: job2 } })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    const wb = { ...f, bigQueryProperties } as unknown as Workbench

    const renderTab = (tabId: string) => {
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: wb,
          children: createElement(MessagesView, { tabId, tab: f.results.getSnapshot()[tabId] })
        }))
      })
    }

    renderTab(doc1.id)
    expect(host.querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(true)

    // Reconnecting / Change Connection updates the mounted MessagesView immediately without any SQL edit.
    act(() => { f.documents.update(doc1.id, { connectionId: bqConn.id, database: 'analytics_prod' }) })
    expect(host.querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(false)

    // Expand Job details and click Copy SQL Ref on Tab 1.
    const detailsBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Job details'))!
    act(() => { detailsBtn.click() })
    expect(host.querySelector('.bq-job-details')).not.toBeNull()
    const copyRefBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy SQL Ref'))!
    await act(async () => { copyRefBtn.click() })
    expect(copyRefBtn.textContent).toContain('Copied')

    // Another tab starts with its own details collapsed. Copy feedback is transient in both tabs.
    renderTab(doc2.id)
    expect(host.querySelector('.bq-job-details')).toBeNull()
    const copyRefTab2 = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy SQL Ref'))!
    expect(copyRefTab2.textContent).not.toContain('Copied')
    renderTab(doc1.id)
    expect(host.querySelector('.bq-job-details')).not.toBeNull()
    expect(host.textContent).toContain('Copy SQL Ref')
    expect(host.textContent).not.toContain('Copied')
  })

  it('retains script details and child-table choices through compact Messages, remount and Close Results only for this run', () => {
    const job = sampleJob({
      statementType: 'SCRIPT', destination: undefined, endedAt: Date.now() - 60_000,
      childTables: [{ resultIndex: 1, name: 'Slice 1', jobId: 'child_1',
        destination: { project: 'example-project', dataset: '_script_1', table: 'anon_1', temporary: true } }]
    })
    const { f, doc, host, render, detach } = setup(job)
    const children = () => host.querySelector<HTMLButtonElement>('.bq-job-children-toggle')!
    const details = () => host.querySelector<HTMLButtonElement>('.bq-job-card-actions [aria-expanded]')!
    const expectRestored = () => {
      expect(children().getAttribute('aria-expanded')).toBe('false')
      expect(host.querySelector('.bq-job-child-row')).toBeNull()
      expect(details().getAttribute('aria-expanded')).toBe('true')
      expect(host.querySelector('.bq-job-details')).not.toBeNull()
    }
    act(() => { children().click(); details().click() })
    expectRestored()
    detach()
    render(true)
    expect(host.querySelector('[data-bq-job-card]')).toBeNull()
    expect(host.textContent).toContain('Slice 1:')
    detach()
    render(false)
    expectRestored()
    detach()
    f.results.closeResults(doc.id)
    expect(f.results.getSnapshot()[doc.id].status).toBe('closed')
    render(false)
    expectRestored()

    // A new run may refer to the same backend job, but its Messages start fresh.
    detach()
    f.results.begin(doc.id, 'replacement')
    void f.results.finish(doc.id, 'replacement', { summary: { ...summaryOf([]), job } })
    render(false)
    expect(details().getAttribute('aria-expanded')).toBe('false')
    expect(children().getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.bq-job-child-row')).not.toBeNull()
  })

  it('reactively updates multi-server BigQuery target connectionId after reconnect in MessagesView', () => {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const bigQueryProperties = { openObject: vi.fn(() => 'props-doc-1') }
    const bqOptions = { provider: 'bigquery' as const, project: 'example-project', authentication: 'gcloud' as const, dataset: 'analytics_prod' }
    const bqConn1 = { id: 'bq-1', server: 'example-project', database: 'analytics_prod', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 1 }
    const bqConn2 = { id: 'bq-2', server: 'example-project', database: 'analytics_prod', serverVersion: 'BigQuery', login: 'analyst@example.com', providerId: 'bigquery' as const, generation: 2 }
    f.connections.add(bqConn1, bqOptions)

    const doc = f.documents.openMultiQuery({
      mode: 'same',
      provider: 'bigquery',
      sql: 'SELECT 1',
      targets: [{ targetId: 't-bq', connectionId: bqConn1.id, database: 'analytics_prod', enabled: true, provider: 'bigquery' }]
    })
    const job = sampleJob({ jobId: 'job_multi_1', endedAt: Date.now() - 60_000 })
    f.results.begin(doc.id, 'q-multi', undefined, {
      multi: {
        mode: 'fireAndForget',
        targets: [{ targetKey: 't-bq', label: 'BQ Alpha', connectionId: bqConn1.id, provider: 'bigquery' }]
      }
    })
    void f.results.finish(doc.id, 'q-multi', {
      multiSummary: {
        resultSets: [],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        elapsedMs: 120,
        status: 'completed',
        mode: 'fireAndForget',
        targets: [{
          targetKey: 't-bq',
          label: 'BQ Alpha',
          provider: 'bigquery',
          status: 'succeeded',
          batchesCompleted: 1,
          batchesTotal: 1,
          rowsAffected: 1,
          resultSetIds: [],
          elapsedMs: 120,
          job
        }],
        budget: { usedBytes: 0, globalBytes: 1, queryBytes: 1, seq: 1, generation: 1 },
        completedAt: '2026-12-02T21:10:00.0000000+00:00'
      }
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    const wb = { ...f, bigQueryProperties } as unknown as Workbench
    act(() => {
      root.render(createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(MessagesView, { tabId: doc.id, tab: f.results.getSnapshot()[doc.id] })
      }))
    })
    expect(host.querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(false)

    // Disconnect bq-1 and reconnect target to bq-2: MessagesView must rebind the card to bq-2 immediately.
    act(() => {
      f.connections.remove(bqConn1.id)
      f.connections.add(bqConn2, bqOptions)
      f.documents.setMultiTargets(doc.id, [{ targetId: 't-bq', connectionId: bqConn2.id, database: 'analytics_prod', enabled: true, provider: 'bigquery' }])
    })
    const link = host.querySelector<HTMLButtonElement>('.bq-job-table-link')!
    expect(link.disabled).toBe(false)
    act(() => { link.click() })
    expect(bigQueryProperties.openObject).toHaveBeenCalledWith('bq-2', {
      kind: 'bqTable',
      project: job.destination!.project,
      dataset: job.destination!.dataset,
      name: job.destination!.table
    })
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
          destination: { project: 'example-project', dataset: '_script_1', table: 'anon_1', temporary: true }
        },
        {
          resultIndex: 2,
          name: 'Unpaid Aging',
          jobId: 'child_2',
          location: 'US',
          rows: 6,
          bytesProcessed: 500_000,
          destination: { project: 'example-project', dataset: '_script_1', table: 'anon_2', temporary: true }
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
      kind: 'bqTable', project: 'example-project', dataset: '_script_1', name: 'anon_2'
    })
  })

  it('disables expired temporary tables while keeping named permanent tables enabled in mixed scripts', () => {
    const oldMs = Date.now() - 30 * 60 * 60_000
    const singleJob = sampleJob({ createdAt: oldMs, startedAt: oldMs, endedAt: oldMs })
    const { host: singleHost } = setup(singleJob)
    const card = singleHost.querySelector('[data-bq-job-card]')!
    expect(card.textContent).toContain('Expired')
    expect(card.querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(true)
    const inspectBtn = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('Inspect Properties')) as HTMLButtonElement
    expect(inspectBtn.disabled).toBe(true)
    const consoleTableBtn = card.querySelector<HTMLButtonElement>('button[aria-label="Copy BigQuery Console Table Link"]')!
    expect(consoleTableBtn.disabled).toBe(true)

    const mixedScript = sampleJob({
      statementType: 'SCRIPT',
      destination: undefined,
      createdAt: oldMs,
      startedAt: oldMs,
      endedAt: oldMs,
      childTables: [
        {
          resultIndex: 1,
          name: 'Temp Slice',
          jobId: 'child_1',
          destination: { project: 'example-project', dataset: '_script_1', table: 'anon_1', temporary: true }
        },
        {
          resultIndex: 2,
          name: 'Permanent Summary',
          jobId: 'child_2',
          destination: { project: 'example-project', dataset: 'analytics_prod', table: 'daily_summary', temporary: false }
        }
      ]
    })
    const { host: mixedHost } = setup(mixedScript)
    const childRows = mixedHost.querySelectorAll('.bq-job-child-row')
    expect(childRows[0].querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(true)
    expect(childRows[1].querySelector<HTMLButtonElement>('.bq-job-table-link')?.disabled).toBe(false)
  })

  it('maps every terminal job status and multi-server phase accurately including closed-from-failed', () => {
    const cases: readonly [JobCardStatus, string][] = [
      ['failed', 'Job failed'],
      ['timedOut', 'Job timed out'],
      ['commitInDoubt', 'Commit in doubt'],
      ['lost', 'Backend stopped'],
      ['cancelled', 'Job canceled'],
      ['rolledBack', 'Rolled back'],
      ['completedWithErrors', 'Completed with errors'],
      ['detached', 'Left running'],
      ['superseded', 'Re-attached elsewhere'],
      ['succeeded' as MultiQueryTargetPhase, 'Job completed']
    ]
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const job = sampleJob({ endedAt: Date.now() - 60_000 })
    const host = document.body.appendChild(document.createElement('div'))
    const root: Root = createRoot(host)
    cleanups.add(() => { act(() => root.unmount()); host.remove() })
    for (const [status, expectedLabel] of cases) {
      act(() => {
        root.render(createElement(WorkbenchProvider, {
          workbench: f as unknown as Workbench,
          children: createElement(BigQueryJobCard, { job, tabId: 'tab-1', status })
        }))
      })
      expect(host.querySelector('.bq-job-card-identity .bq-job-pill')?.textContent, status).toContain(expectedLabel)
      expect(host.querySelector('.bq-job-card-identity .bq-job-meta')?.textContent, status).toMatch(/^\S.* processed · Slot: /)
    }

    // Closing a failed tab in MessagesView must preserve 'Job failed' via closedFrom.
    const { host: closedFailedHost } = setup(job, { finishStatus: 'failed', closed: true })
    expect(closedFailedHost.querySelector('.bq-job-card-identity .bq-job-pill')?.textContent).toContain('Job failed')
  })

  it('degrades to compact inline rows inside the Results pane MessagesStrip for single queries and multi-statement scripts', () => {
    const job = sampleJob({ endedAt: Date.now() - 60_000 })
    const { host } = setup(job, { compact: true })
    expect(host.querySelector('[data-bq-job-card]')).toBeNull()
    expect(host.textContent).toContain('Job ID: example-project:US.varia_7f3c91a4b2d84e109c5a2b8e1f4d6a90')
    expect(host.textContent).toContain('Temporary table:')

    const scriptJob = sampleJob({
      statementType: 'SCRIPT',
      destination: undefined,
      endedAt: Date.now() - 60_000,
      childTables: Array.from({ length: 7 }, (_, i) => ({
        resultIndex: i + 1,
        name: `Slice ${i + 1}`,
        jobId: `child_${i + 1}`,
        destination: { project: 'example-project', dataset: '_script_1', table: `anon_${i + 1}`, temporary: true }
      }))
    })
    const { host: scriptHost } = setup(scriptJob, { compact: true })
    expect(scriptHost.textContent).toContain('Slice 1:')
    expect(scriptHost.textContent).toContain('Slice 5:')
    expect(scriptHost.textContent).not.toContain('Slice 6:')
    expect(scriptHost.textContent).toContain('+2 more')

    // Multi-server compact overflow includes [targetLabel] so multiple targets stay distinguishable.
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const multiCompactHost = document.body.appendChild(document.createElement('div'))
    const multiCompactRoot: Root = createRoot(multiCompactHost)
    cleanups.add(() => { act(() => multiCompactRoot.unmount()); multiCompactHost.remove() })
    act(() => {
      multiCompactRoot.render(createElement(WorkbenchProvider, {
        workbench: f as unknown as Workbench,
        children: createElement(BigQueryJobCard, { job: scriptJob, tabId: 'tab-multi', targetLabel: 'BQ Beta', compact: true })
      }))
    })
    const overflowLine = [...multiCompactHost.querySelectorAll('.message-job-line')].at(-1)!
    expect(overflowLine.textContent).toContain('[BQ Beta]')
    expect(overflowLine.textContent).toContain('+2 more')
  })

  it('opens and deduplicates an anonymous temporary table via BigQueryPropertiesService.openObject without leaking _-dataset or DDL, while preserving views in user _-datasets', async () => {
    const f = workbenchFixture()
    cleanups.add(f.dispose)
    const bigQueryProperties = vi.fn().mockResolvedValue({ ok: true, value: { name: 'anon_1', type: 'table', groups: [], elapsedMs: 5 } })
    const scriptObjects = vi.fn()
    const billedGate = vi.fn()
    const service = new BigQueryPropertiesService({
      targetIdOf: () => undefined,
      api: { bigQueryProperties, scriptObjects },
      billedGate,
      documents: f.documents
    })
    cleanups.add(() => service.dispose())
    const id1 = service.openObject('bq-1', { kind: 'bqTable', project: 'example-project', dataset: '_anon_1', name: 'anon_1' }, 'definition')
    const id2 = service.openObject('bq-1', { kind: 'bqTable', project: 'example-project', dataset: '_anon_1', name: 'anon_1' })
    expect(id1).toBeTruthy()
    expect(id2).toBe(id1)
    const doc = f.documents.get(id1!)!
    expect(doc.name).toBe('Temporary table · anon_1')
    expect(doc.database).toBe('')
    await Promise.resolve()
    const view = service.getSnapshot().views[id1!]!
    expect(view.activeTab).toBe('overview')
    expect(service.canLoadDdl(id1!)).toBe(false)
    service.selectTab(id1!, 'definition')
    expect(service.getSnapshot().views[id1!]!.activeTab).toBe('overview')
    await service.loadDdl(id1!)
    expect(scriptObjects).not.toHaveBeenCalled()
    expect(bigQueryProperties).toHaveBeenCalledTimes(1)

    // Non-table objects (e.g. a view) in a user-created `_staging` dataset keep their own title and Definition tab.
    bigQueryProperties.mockResolvedValueOnce({ ok: true, value: { name: 'daily_v', type: 'view', definition: 'SELECT 1', groups: [], elapsedMs: 5 } })
    const viewId = service.openObject('bq-1', { kind: 'bqView', project: 'example-project', dataset: '_staging', name: 'daily_v' }, 'definition')
    expect(viewId).toBeTruthy()
    expect(f.documents.get(viewId!)?.name).toBe('daily_v')
    expect(service.getSnapshot().views[viewId!]?.activeTab).toBe('definition')
  })
})
