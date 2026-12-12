import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodePage, decodePage, type PageCell, type PageView } from '../src/shared/ipc/wire/pages'
import { resultsCopyRequestSchema } from '../src/main/validation'
import { copyText, type TextColumn } from '../src/shared/results/text-writer'
import { localCopyText, type LocalTableData } from '../src/shared/results/local-table'
import { isSingleColumnSelection, isTransposedSingleColumnSelection, selectAll, type GridSelection, type SelectionBlock } from '../src/renderer/src/grid/selection'
import type { LiveOutput } from '../src/renderer/src/menus/targets'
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
})
