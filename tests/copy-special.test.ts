import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodePage, decodePage, type PageCell, type PageView } from '../src/shared/ipc/wire/pages'
import { resultsCopyRequestSchema } from '../src/main/validation'
import { copyText, type TextColumn } from '../src/shared/results/text-writer'
import { localCopyText, type LocalTableData } from '../src/shared/results/local-table'
import { isSingleColumnSelection, isTransposedSingleColumnSelection, selectAll, type GridSelection, type SelectionBlock } from '../src/renderer/src/grid/selection'
import type { LiveOutput } from '../src/renderer/src/menus/targets'
import { DataViewerSource, isDataViewerSingleColumnSelection, runDataViewerCopy, type DataViewerCopyNotice } from '../src/renderer/src/ssis-studio/DataViewerGrid'
import type { CopyGeneration } from '../src/renderer/src/grid/copy-generation'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'
import { fakeDocument, FakeElement } from './fixtures/elements'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

function makePages(columns: TextColumn[], rows: PageCell[][]): (row: number) => PageView {
  const pages: PageView[] = []
  for (let first = 0; first < rows.length; first += 200) {
    pages.push(decodePage(encodePage({ resultId: 1, firstRow: first, columns, rows: rows.slice(first, first + 200) }), columns))
  }
  return row => pages.find(p => row >= p.firstRow && row < p.firstRow + p.rowCount)!
}

describe('Copy Special validation', () => {
  const validBase = {
    jobId: '00000000-0000-4000-8000-000000000001',
    generation: 1,
    resultId: 1,
    headers: false,
    parts: [{ rows: [[0, 0]], columns: [[0, 0]] }]
  }

  it('accepts sqlIn, sqlInsert, markdown and bounded dialect/tableName/distinct options', () => {
    for (const format of ['tsv', 'raw', 'quotedTsv', 'csv', 'json', 'sqlIn', 'sqlInsert', 'markdown'] as const) {
      expect(resultsCopyRequestSchema.safeParse({ ...validBase, format }).success, format).toBe(true)
    }
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlIn', dialect: 'bigquery', distinct: true }).success).toBe(true)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', dialect: 'sqlserver', tableName: 'dbo.Orders' }).success).toBe(true)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', tableName: 'a'.repeat(256) }).success).toBe(true)
  })

  it('rejects invalid dialects, oversized/empty/NUL tableName, and unknown fields', () => {
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlIn', dialect: 'postgres' }).success).toBe(false)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', tableName: 'a'.repeat(257) }).success).toBe(false)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', tableName: '' }).success).toBe(false)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', tableName: '   ' }).success).toBe(false)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlInsert', tableName: 'dbo\0Orders' }).success).toBe(false)
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'sqlIn', extra: 1 }).success).toBe(false)
  })
})

describe('single-column selection helpers', () => {
  const base = (blocks: SelectionBlock[]): GridSelection => ({ entry: 'e1', active: { row: 0, column: 0 }, blocks })
  const rect = (top: number, left: number, bottom = top, right = left): SelectionBlock => ({
    kind: 'cells', anchor: { row: top, column: left }, focus: { row: bottom, column: right }
  })

  it('allows single-column and disjoint same-column blocks, and rejects multi-column blocks', () => {
    expect(isSingleColumnSelection(base([rect(0, 1, 5, 1)]), 10, 4)).toBe(true)
    expect(isSingleColumnSelection(base([rect(0, 1, 1, 1), rect(4, 1, 7, 1)]), 10, 4)).toBe(true)
    expect(isSingleColumnSelection(base([rect(0, 1, 5, 2)]), 10, 4)).toBe(false)
    expect(isSingleColumnSelection(base([rect(0, 1), rect(0, 2)]), 10, 4)).toBe(false)
    expect(isSingleColumnSelection(selectAll('e1'), 10, 1)).toBe(true)
    expect(isSingleColumnSelection(selectAll('e1'), 10, 2)).toBe(false)
    expect(isSingleColumnSelection(undefined, 10, 1)).toBe(false)
    expect(isTransposedSingleColumnSelection(base([rect(0, 0, 2, 0)]), 10, 4)).toBe(true)
    expect(isTransposedSingleColumnSelection(base([rect(0, 0, 2, 1)]), 10, 4)).toBe(false)
    expect(isTransposedSingleColumnSelection(base([rect(0, 0), rect(5000, 1)]), 5005, 4)).toBe(true)
  })
})

describe('Copy Special formatting & bounds', () => {
  it('chunks SQL Server INSERT INTO at 1,000 rows per statement while BigQuery stays single-statement', async () => {
    const columns: TextColumn[] = [{ name: 'id', dataType: 'int', wire: 'text' }]
    const rows: PageCell[][] = Array.from({ length: 1001 }, (_, i) => [String(i + 1)])
    const pageAt = makePages(columns, rows)
    const parts = [{ rows: [[0, 1000]], columns: [[0, 0]] }]

    const tsql = new TextDecoder().decode((await copyText({ columns, pageAt, available: rows.length, parts, headers: true, crlf: false, format: 'sqlInsert', dialect: 'sqlserver', tableName: 'dbo.Items' })).text)
    expect(tsql.split('INSERT INTO [dbo].[Items] ([id])\nVALUES\n')).toHaveLength(3)
    expect(tsql).toContain('(1000);\nINSERT INTO [dbo].[Items] ([id])\nVALUES\n(1001);')

    const bq = new TextDecoder().decode((await copyText({ columns, pageAt, available: rows.length, parts, headers: true, crlf: false, format: 'sqlInsert', dialect: 'bigquery', tableName: 'ds.items' })).text)
    expect(bq.split('INSERT INTO `ds.items` (`id`)\nVALUES\n')).toHaveLength(2)
    expect(bq.endsWith('(1001);')).toBe(true)
  })

  it('rejects multi-column sqlIn selection and returns empty output for all-NULL selections', async () => {
    const columns: TextColumn[] = [
      { name: 'a', dataType: 'int', wire: 'text' },
      { name: 'b', dataType: 'nvarchar(50)', wire: 'text' }
    ]
    const pageAt = makePages(columns, [[null, 'x'], [null, 'y']])
    await expect(copyText({ columns, pageAt, available: 2, parts: [{ rows: [[0, 1]], columns: [[0, 1]] }], headers: false, crlf: false, format: 'sqlIn' })).rejects.toThrow(RangeError)

    const allNull = await copyText({ columns, pageAt, available: 2, parts: [{ rows: [[0, 1]], columns: [[0, 0]] }], headers: false, crlf: false, format: 'sqlIn' })
    expect(allNull.bytes).toBe(0)
    expect(new TextDecoder().decode(allNull.text)).toBe('')
    expect(allNull.nullsOmitted).toBe(2)
  })

  it('keeps localCopyText consistent for sqlIn, sqlInsert, and markdown', async () => {
    const table: LocalTableData = {
      columns: [
        { name: 'id', kind: 'number' },
        { name: 'name', kind: 'text' }
      ],
      rows: [
        ['1', 'Alice|A'],
        ['2', null],
        ['1', 'Bob\nLine2']
      ]
    }
    const inDistinct = await localCopyText(table, [{ rows: [[0, 2]], columns: [[0, 0]] }], { headers: false, crlf: false, format: 'sqlIn', distinct: true })
    expect(inDistinct).toEqual({ text: 'IN (1, 2)', rows: 3, nullsOmitted: 0 })

    const inOnlyNull = await localCopyText(table, [{ rows: [[1, 1]], columns: [[1, 1]] }], { headers: false, crlf: false, format: 'sqlIn' })
    expect(inOnlyNull).toEqual({ text: '', rows: 1, nullsOmitted: 1 })

    const md = await localCopyText(table, [{ rows: [[0, 2]], columns: [[0, 1]] }], { headers: true, crlf: false, format: 'markdown' })
    expect(md.text).toBe('| id | name |\n| ---: | --- |\n| 1 | Alice\\|A |\n| 2 | NULL |\n| 1 | Bob<br>Line2 |')
  })

  it('handles 200,000-byte cells in SortKind.Boolean without stack overflow and keeps 77-digit BIGNUMERIC unquoted', async () => {
    const huge = 'x'.repeat(200_000)
    const boolCols: TextColumn[] = [{ name: 'flag', dataType: 'BOOL', wire: 'text', sortKind: 'boolean' }]
    const boolPages = makePages(boolCols, [[huge]])
    const boolResult = await copyText({ columns: boolCols, pageAt: boolPages, available: 1, parts: [{ rows: [[0, 0]], columns: [[0, 0]] }], headers: false, crlf: false, format: 'sqlIn', dialect: 'bigquery' })
    expect(new TextDecoder().decode(boolResult.text)).toBe(`IN ('${huge}')`)

    const bigNum = '1'.repeat(38) + '.' + '9'.repeat(38)
    expect(bigNum.length).toBe(77)
    const numCols: TextColumn[] = [{ name: 'amt', dataType: 'BIGNUMERIC', wire: 'text', sortKind: 'decimal' }]
    const numPages = makePages(numCols, [[bigNum]])
    const numResult = await copyText({ columns: numCols, pageAt: numPages, available: 1, parts: [{ rows: [[0, 0]], columns: [[0, 0]] }], headers: false, crlf: false, format: 'sqlIn', dialect: 'bigquery' })
    expect(new TextDecoder().decode(numResult.text)).toBe(`IN (${bigNum})`)
  })
})

describe('Copy Special workbench integration', () => {
  it('propagates dialect, #Name tableName, single-column gating, and NULL omission notices', async () => {
    const made = workbenchFixture()
    cleanups.push(() => made.dispose())
    const { commands, api, results, resultSelection, documents, connections, queries, panes } = made

    connections.add(connectionInfo('server-sql'), connectionOptions)
    const sqlTab = documents.create('Query1.sql', 'SELECT id, note FROM dbo.Orders', 'master', 'server-sql')
    api.execute.mockResolvedValueOnce({
      ok: true,
      value: {
        ...queryOutput,
        resultSets: [{
          generation: 1,
          resultId: 1,
          index: 0,
          batchNumber: 1,
          iteration: 1,
          kind: 'rows',
          name: 'dbo.Orders',
          columns: [
            { name: 'id', dataType: 'int', wire: 'text', nullable: false },
            { name: 'note', dataType: 'nvarchar(max)', wire: 'text', nullable: true }
          ],
          rowsRead: 3,
          rowsStored: 3,
          rowsAvailable: 3,
          bytesStored: 120,
          truncatedCells: 0,
          state: 'complete',
          incomplete: false
        }]
      }
    })
    await queries.execute()
    panes.set({ ...panes.getSnapshot(), results: true })
    const doc = fakeDocument()
    const gridEl = new FakeElement(doc, 'div').dom
    const entry = results.getSnapshot()[sqlTab.id]!.sets[0].key
    const onSqlGrid = { tabId: sqlTab.id, target: { kind: 'output' as const, tabId: sqlTab.id, view: 'grid' as const, entry, selectedText: '', element: gridEl } }

    // Multi-column selection disables SQL IN with a helpful reason and does not call backend.
    resultSelection.set(sqlTab.id, { entry, active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 1 } }] })
    expect(commands.isEnabled('output.copyAsSqlIn', onSqlGrid)).toBe(false)
    expect(commands.unavailableReason('output.copyAsSqlIn', onSqlGrid)).toContain('single column')
    expect(commands.isEnabled('output.copyAsSqlInsert', onSqlGrid)).toBe(true)
    expect(commands.isEnabled('output.copyAsMarkdown', onSqlGrid)).toBe(true)

    expect(await commands.execute('output.copyAsSqlInsert', onSqlGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsMarkdown', onSqlGrid, 'menu')).toBe(true)

    // Single-column selection enables SQL IN and shows partial NULL omission notice.
    resultSelection.set(sqlTab.id, { entry, active: { row: 0, column: 1 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 2, column: 1 } }] })
    expect(commands.isEnabled('output.copyAsSqlIn', onSqlGrid)).toBe(true)
    expect(commands.isEnabled('output.copyAsSqlInDistinct', onSqlGrid)).toBe(true)
    api.copyResults.mockResolvedValueOnce({ ok: true, value: { rows: 3, bytes: 14, truncatedCells: 0, partial: false, capped: 0, nullsOmitted: 1 } })
    expect(await commands.execute('output.copyAsSqlInDistinct', onSqlGrid, 'menu')).toBe(true)
    expect(results.getSnapshot()[sqlTab.id]!.jobNotice).toContain('1 NULL value omitted')

    // All-NULL selection shows clean notice instead of empty clipboard.
    api.copyResults.mockResolvedValueOnce({ ok: true, value: { rows: 3, bytes: 0, truncatedCells: 0, partial: false, capped: 0, nullsOmitted: 3 } })
    expect(await commands.execute('output.copyAsSqlIn', onSqlGrid, 'menu')).toBe(true)
    expect(results.getSnapshot()[sqlTab.id]!.jobNotice).toContain('only NULL values')

    // BigQuery tab propagates dialect: 'bigquery'.
    connections.add({ ...connectionInfo('server-bq'), providerId: 'bigquery' }, { ...connectionOptions, server: 'my-project' })
    const bqTab = documents.create('BQ1.sql', 'SELECT 1', 'ds', 'server-bq')
    documents.activate(bqTab.id)
    api.execute.mockResolvedValueOnce({
      ok: true,
      value: {
        ...queryOutput,
        resultSets: [{
          generation: 2,
          resultId: 2,
          index: 0,
          batchNumber: 1,
          iteration: 1,
          kind: 'rows',
          name: 'ds.events',
          columns: [{ name: 'id', dataType: 'INT64', wire: 'text', sortKind: 'integer', nullable: false }],
          rowsRead: 2,
          rowsStored: 2,
          rowsAvailable: 2,
          bytesStored: 64,
          truncatedCells: 0,
          state: 'complete',
          incomplete: false
        }]
      }
    })
    await queries.execute()
    const bqEntry = results.getSnapshot()[bqTab.id]!.sets[0].key
    const onBqGrid = { tabId: bqTab.id, target: { kind: 'output' as const, tabId: bqTab.id, view: 'grid' as const, entry: bqEntry, selectedText: '', element: gridEl } }
    resultSelection.set(bqTab.id, { entry: bqEntry, active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 0 } }] })
    expect(await commands.execute('output.copyAsSqlIn', onBqGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsSqlInsert', onBqGrid, 'menu')).toBe(true)

    expect(api.copyResults.mock.calls.map(([req]) => ({ format: req.format, dialect: req.dialect, tableName: req.tableName, distinct: req.distinct, headers: req.headers }))).toEqual([
      { format: 'sqlInsert', dialect: 'sqlserver', tableName: 'dbo.Orders', distinct: undefined, headers: true },
      { format: 'markdown', dialect: undefined, tableName: undefined, distinct: undefined, headers: true },
      { format: 'sqlIn', dialect: 'sqlserver', tableName: undefined, distinct: true, headers: false },
      { format: 'sqlIn', dialect: 'sqlserver', tableName: undefined, distinct: undefined, headers: false },
      { format: 'sqlIn', dialect: 'bigquery', tableName: undefined, distinct: undefined, headers: false },
      { format: 'sqlInsert', dialect: 'bigquery', tableName: 'ds.events', distinct: undefined, headers: true }
    ])
  })

  it('respects LiveOutput single-column gating and forwards options', async () => {
    const made = workbenchFixture()
    cleanups.push(() => made.dispose())
    const { commands } = made
    const doc = fakeDocument()
    const liveEl = new FakeElement(doc, 'div').dom
    const copy = vi.fn()
    let singleCol = false
    const live: LiveOutput = {
      sortable: true,
      filterable: false,
      hasRows: () => true,
      hasSelection: () => true,
      hasSingleColumnSelection: () => singleCol,
      activeColumn: () => 0,
      columnName: () => 'id',
      canSort: () => true,
      canFilter: () => false,
      canFind: () => false,
      find: () => {},
      sorted: () => false,
      filtered: () => false,
      copy,
      selectAll: () => {},
      sort: () => {},
      clearSort: () => {},
      fitColumn: () => {},
      filterColumn: () => {},
      clearFilters: () => {},
      save: () => {}
    }
    const target = { kind: 'output' as const, tabId: 'tab-1', view: 'live' as const, selectedText: '', element: liveEl, live }
    expect(commands.isEnabled('output.copyAsSqlIn', { target })).toBe(false)
    expect(commands.unavailableReason('output.copyAsSqlIn', { target })).toContain('single column')
    singleCol = true
    expect(commands.isEnabled('output.copyAsSqlIn', { target })).toBe(true)
    expect(await commands.execute('output.copyAsSqlInDistinct', { target }, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsMarkdown', { target }, 'menu')).toBe(true)
    expect(copy).toHaveBeenNthCalledWith(1, false, 'sqlIn', { dialect: 'sqlserver', distinct: true })
    expect(copy).toHaveBeenNthCalledWith(2, true, 'markdown')
  })

  it('resolves BigQuery dialect for Cross-Engine secondary target results and bigQueryProperties LiveOutput tabs', async () => {
    const made = workbenchFixture()
    cleanups.push(() => made.dispose())
    const { commands, api, results, resultSelection, documents, connections, panes } = made

    connections.add(connectionInfo('server-sql'), connectionOptions)
    connections.add({ ...connectionInfo('server-bq'), providerId: 'bigquery' }, { ...connectionOptions, server: 'my-project' })
    const crossTab = documents.openMultiQuery({
      mode: 'cross',
      targets: [
        { targetId: 't-sql', connectionId: 'server-sql', database: 'master', enabled: true, provider: 'sqlserver', attachWanted: true },
        { targetId: 't-bq', connectionId: 'server-bq', database: 'ds', enabled: true, provider: 'bigquery', attachWanted: true }
      ],
      sql: 'SELECT 1',
      bigQuerySql: 'SELECT 1'
    })
    // Ensure activePane is 'primary' (SQL Server) while copying from a BigQuery target result set.
    expect(crossTab.activePane).toBe('primary')

    const qId = '00000000-0000-4000-8000-000000000099'
    const bqDesc = {
      generation: 10,
      resultId: 101,
      index: 0,
      batchNumber: 1,
      iteration: 1,
      kind: 'rows' as const,
      name: 'ds.bq_events',
      targetKey: 'bq-target',
      statementSlot: 0,
      columns: [{ name: 'id', dataType: 'INT64', wire: 'text' as const, sortKind: 'integer' as const, nullable: false }],
      rowsRead: 2,
      rowsStored: 2,
      rowsAvailable: 2,
      bytesStored: 32,
      truncatedCells: 0,
      state: 'complete' as const,
      incomplete: false
    }
    results.begin(crossTab.id, qId, undefined, {
      multi: {
        mode: 'crossEngineReadOnly',
        targets: [
          { targetKey: 'sql-target', connectionId: 'server-sql', provider: 'sqlserver', label: 'SQL', database: 'master' },
          { targetKey: 'bq-target', connectionId: 'server-bq', provider: 'bigquery', label: 'BQ', database: 'ds' }
        ]
      }
    })
    await results.finish(crossTab.id, qId, {
      multiSummary: {
        status: 'completed',
        mode: 'crossEngineReadOnly',
        elapsedMs: 10,
        targets: [
          { targetKey: 'sql-target', provider: 'sqlserver', label: 'SQL', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 0, elapsedMs: 5, resultSetIds: [] },
          { targetKey: 'bq-target', provider: 'bigquery', label: 'BQ', status: 'succeeded', batchesCompleted: 1, batchesTotal: 1, rowsAffected: 2, elapsedMs: 5, resultSetIds: [101] }
        ],
        resultSets: [bqDesc],
        discardedResultSets: 0,
        messages: [],
        messagesTruncated: false,
        budget: queryOutput.budget,
        completedAt: '2026-12-12T00:00:00Z'
      }
    })
    panes.set({ ...panes.getSnapshot(), results: true })
    const doc = fakeDocument()
    const el = new FakeElement(doc, 'div').dom
    const bqEntry = results.getSnapshot()[crossTab.id]!.sets[0].key
    resultSelection.set(crossTab.id, { entry: bqEntry, active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 0 } }] })
    const onCrossBq = { tabId: crossTab.id, target: { kind: 'output' as const, tabId: crossTab.id, view: 'grid' as const, entry: bqEntry, selectedText: '', element: el } }

    expect(await commands.execute('output.copyAsSqlIn', onCrossBq, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsSqlInsert', onCrossBq, 'menu')).toBe(true)
    expect(api.copyResults.mock.calls.slice(-2).map(([req]) => ({ format: req.format, dialect: req.dialect, tableName: req.tableName }))).toEqual([
      { format: 'sqlIn', dialect: 'bigquery', tableName: undefined },
      { format: 'sqlInsert', dialect: 'bigquery', tableName: 'ds.bq_events' }
    ])

    // bigQueryProperties custom document LiveOutput also resolves dialect: 'bigquery'.
    documents.registerProvider({
      kind: 'bigQueryProperties',
      inSaveAll: false,
      saves: false,
      save: async () => true,
      canClose: () => undefined,
      revision: () => 0,
      focus: () => {},
      closed: () => {},
      follows: () => false
    })
    const propTab = documents.openCustom('bigQueryProperties', 'Table Properties', 'server-bq', 'ds')
    const liveCopy = vi.fn()
    const bqLive: LiveOutput = {
      sortable: true, filterable: false, hasRows: () => true, hasSelection: () => true,
      hasSingleColumnSelection: () => true, activeColumn: () => 0, columnName: () => 'col',
      canSort: () => true, canFilter: () => false, canFind: () => false, find: () => {},
      sorted: () => false, filtered: () => false, copy: liveCopy, selectAll: () => {},
      sort: () => {}, clearSort: () => {}, fitColumn: () => {}, filterColumn: () => {}, clearFilters: () => {}, save: () => {}
    }
    const onBqProp = { tabId: propTab.id, target: { kind: 'output' as const, tabId: propTab.id, view: 'live' as const, selectedText: '', element: el, live: bqLive } }
    expect(await commands.execute('output.copyAsSqlIn', onBqProp, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsSqlInsert', onBqProp, 'menu')).toBe(true)
    expect(liveCopy).toHaveBeenNthCalledWith(1, false, 'sqlIn', { dialect: 'bigquery' })
    expect(liveCopy).toHaveBeenNthCalledWith(2, true, 'sqlInsert', { dialect: 'bigquery' })
  })

  it('gives DataViewerGrid full Copy Special parity, single-column gating, and all-NULL safety', async () => {
    const columns = [
      { name: 'id', dataType: 'DT_I4', lineageId: '1' },
      { name: 'note', dataType: 'DT_WSTR', lineageId: '2' }
    ]
    const source = new DataViewerSource(columns, [['1', 'a'], ['1', null], ['2', 'b']], undefined, 0)
    const allNullSource = new DataViewerSource(columns, [['1', null], ['2', null]], undefined, 0)
    const notices: (DataViewerCopyNotice | undefined)[] = []
    const clipboardWrites: string[] = []
    let tokenSeq = 0
    const nextToken = (): CopyGeneration => ({ generation: ++tokenSeq, writes: 0 })
    const isLatest = (token: CopyGeneration) => token.generation === tokenSeq

    const multiSel: GridSelection = { entry: 'dv', active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 1 } }] }
    const col0Sel: GridSelection = { entry: 'dv', active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 2, column: 0 } }] }
    const col1Sel: GridSelection = { entry: 'dv', active: { row: 0, column: 1 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 2, column: 1 } }] }
    const allNullCol1Sel: GridSelection = { entry: 'dv', active: { row: 0, column: 1 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 1, column: 1 } }] }

    expect(isDataViewerSingleColumnSelection(multiSel, source, false)).toBe(false)
    expect(isDataViewerSingleColumnSelection(col0Sel, source, false)).toBe(true)

    // Multi-column sqlIn surfaces the single-column notice (never "too large").
    await runDataViewerCopy({
      source, selection: multiSel, headers: false, format: 'sqlIn', multiline: 'flatten', platform: 'linux',
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(notices.at(-1)).toEqual({ text: 'Select cells from a single column for SQL IN.', error: true })
    expect(clipboardWrites).toHaveLength(0)

    // All-NULL sqlIn skips clipboard write and surfaces clean omission notice.
    await runDataViewerCopy({
      source: allNullSource, selection: allNullCol1Sel, headers: false, format: 'sqlIn', multiline: 'flatten', platform: 'linux',
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(notices.at(-1)).toEqual({ text: 'Selection contains only NULL values (2 omitted).' })
    expect(clipboardWrites).toHaveLength(0)

    // Distinct sqlIn on col 0 deduplicates and copies IN (1, 2).
    await runDataViewerCopy({
      source, selection: col0Sel, headers: false, format: 'sqlIn', options: { distinct: true, dialect: 'sqlserver' }, multiline: 'flatten', platform: 'linux',
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(clipboardWrites.at(-1)).toBe('IN (1, 2)')

    // Partial-NULL sqlIn on col 1 copies IN (N'a', N'b') and notifies about 1 omitted NULL.
    await runDataViewerCopy({
      source, selection: col1Sel, headers: false, format: 'sqlIn', options: { dialect: 'sqlserver' }, multiline: 'flatten', platform: 'linux',
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(clipboardWrites.at(-1)).toBe("IN (N'a', N'b')")
    expect(notices.at(-1)).toEqual({ text: 'Copied SQL IN list (1 NULL value omitted).' })

    // sqlInsert forwards tableName and dialect.
    await runDataViewerCopy({
      source, selection: multiSel, headers: true, format: 'sqlInsert', options: { dialect: 'sqlserver', tableName: 'dbo.DvRows' }, multiline: 'flatten', platform: 'linux',
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(clipboardWrites.at(-1)).toBe("INSERT INTO [dbo].[DvRows] ([id], [note])\nVALUES\n(1, N'a'),\n(1, NULL);")

    // Exceeding copyBytesLimit reports too large.
    await runDataViewerCopy({
      source, selection: multiSel, headers: true, format: 'markdown', multiline: 'flatten', platform: 'linux', copyBytesLimit: 10,
      beginCopy: nextToken, latestCopy: isLatest,
      writeClipboardText: async text => { clipboardWrites.push(text); return { ok: true } },
      setCopyNotice: n => notices.push(n)
    })
    expect(notices.at(-1)).toEqual({ text: 'Selection is too large to copy. Use Export instead.', error: true })
  })
})
