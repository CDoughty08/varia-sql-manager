import { afterEach, describe, expect, it } from 'vitest'
import { isSingleCellSelection, isTransposedSingleCellSelection, selectAll, type GridSelection, type SelectionBlock } from '../src/renderer/src/grid/selection'
import { resolveCopyFormat } from '../src/shared/results/text-writer'
import { localCopyText, type LocalTableData } from '../src/shared/results/local-table'
import { resultsCopyRequestSchema } from '../src/main/validation'
import { connectionInfo, connectionOptions, queryOutput, workbenchFixture } from './fixtures/workbench'
import { fakeDocument, FakeElement } from './fixtures/elements'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

describe('resolveCopyFormat', () => {
  it('uses raw automatically for a single cell without headers, and keeps Copy with Headers flattened', () => {
    expect(resolveCopyFormat({ singleCell: true, headers: false, multiline: 'flatten' })).toBe('raw')
    expect(resolveCopyFormat({ singleCell: true, headers: false, multiline: 'quote' })).toBe('raw')
    expect(resolveCopyFormat({ singleCell: true, headers: false, multiline: 'raw' })).toBe('raw')
    // Single-cell Copy with Headers stays flattened (confirmed behavior).
    expect(resolveCopyFormat({ singleCell: true, headers: true, multiline: 'flatten' })).toBe('tsv')
    expect(resolveCopyFormat({ singleCell: true, headers: true, multiline: 'quote' })).toBe('tsv')
    expect(resolveCopyFormat({ singleCell: true, headers: true, multiline: 'raw' })).toBe('tsv')
  })

  it('follows the copyMultiline setting for multi-cell copies without headers', () => {
    expect(resolveCopyFormat({ singleCell: false, headers: false, multiline: 'flatten' })).toBe('tsv')
    expect(resolveCopyFormat({ singleCell: false, headers: false, multiline: 'quote' })).toBe('quotedTsv')
    expect(resolveCopyFormat({ singleCell: false, headers: false, multiline: 'raw' })).toBe('raw')
    // Multi-cell Copy with Headers stays flattened unless explicitly formatted via Copy Special / Copy Raw.
    expect(resolveCopyFormat({ singleCell: false, headers: true, multiline: 'raw' })).toBe('tsv')
    expect(resolveCopyFormat({ singleCell: false, headers: true, multiline: 'quote' })).toBe('tsv')
  })
})

describe('isSingleCellSelection', () => {
  const base = (blocks: SelectionBlock[]): GridSelection => ({
    entry: 'e1',
    active: { row: 0, column: 0 },
    blocks
  })
  const cellRect = (top: number, left: number, bottom = top, right = left): SelectionBlock => ({
    kind: 'cells',
    anchor: { row: top, column: left },
    focus: { row: bottom, column: right }
  })

  it('returns true only when exactly one cell is selected', () => {
    expect(isSingleCellSelection(base([cellRect(2, 1)]), 10, 4)).toBe(true)
    expect(isSingleCellSelection(base([cellRect(2, 1, 3, 1)]), 10, 4)).toBe(false)
    expect(isSingleCellSelection(base([cellRect(2, 1, 2, 2)]), 10, 4)).toBe(false)
    expect(isSingleCellSelection(base([cellRect(0, 0), cellRect(1, 1)]), 10, 4)).toBe(false)
    // Duplicate identical blocks still resolve to a single cell.
    expect(isSingleCellSelection(base([cellRect(1, 2), cellRect(1, 2)]), 10, 4)).toBe(true)
    // Transposed selection where the second block lies past the 4,095-row transpose cap resolves to 1 copied cell.
    expect(isTransposedSingleCellSelection(base([cellRect(0, 0), cellRect(4999, 0)]), 5000, 3)).toBe(true)
    expect(isTransposedSingleCellSelection(base([cellRect(0, 0), cellRect(10, 0)]), 5000, 3)).toBe(false)
    expect(isSingleCellSelection(selectAll('e1'), 1, 1)).toBe(true)
    expect(isSingleCellSelection(selectAll('e1'), 2, 1)).toBe(false)
    expect(isSingleCellSelection(base([{ kind: 'rows', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }]), 5, 1)).toBe(true)
    expect(isSingleCellSelection(base([{ kind: 'rows', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }]), 5, 2)).toBe(false)
    expect(isSingleCellSelection(base([{ kind: 'columns', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }]), 1, 5)).toBe(true)
    expect(isSingleCellSelection(base([{ kind: 'columns', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }]), 2, 5)).toBe(false)
    expect(isSingleCellSelection(undefined, 1, 1)).toBe(false)
  })
})

describe('localCopyText formats', () => {
  const table: LocalTableData = {
    columns: [
      { name: 'id', kind: 'number' },
      { name: 'note', kind: 'text' }
    ],
    rows: [
      ['1', 'line1\r\n\tline2\0end'],
      ['2', 'say "hi"']
    ]
  }
  const single = [{ rows: [[0, 0]] as [number, number][], columns: [[1, 1]] as [number, number][] }]
  const both = [{ rows: [[0, 1]] as [number, number][], columns: [[0, 1]] as [number, number][] }]

  it('writes raw, flattened TSV, quoted TSV, CSV, and JSON cleanly', async () => {
    expect((await localCopyText(table, single, { headers: false, crlf: true, format: 'raw' })).text).toBe('line1\r\n\tline2 end')
    expect((await localCopyText(table, single, { headers: false, crlf: true, format: 'tsv' })).text).toBe('line1  line2 end')
    expect((await localCopyText(table, both, { headers: false, crlf: true, format: 'quotedTsv' })).text).toBe('1\t"line1\r\n\tline2 end"\r\n2\t"say ""hi"""')
    expect((await localCopyText(table, both, { headers: true, crlf: true, format: 'csv' })).text).toBe('id,note\r\n1,"line1\r\n\tline2 end"\r\n2,"say ""hi"""')
    const json = JSON.parse((await localCopyText(table, both, { headers: false, crlf: false, format: 'json' })).text)
    expect(json).toEqual([
      { id: 1, note: 'line1\r\n\tline2\0end' },
      { id: 2, note: 'say "hi"' }
    ])
  })
})

describe('resultsCopyRequestSchema validation', () => {
  const validBase = {
    jobId: '00000000-0000-4000-8000-000000000001',
    generation: 1,
    resultId: 1,
    headers: false,
    parts: [{ rows: [[0, 0]], columns: [[0, 0]] }]
  }

  it('accepts all supported copy formats and rejects unknown ones', () => {
    expect(resultsCopyRequestSchema.safeParse(validBase).success).toBe(true)
    for (const format of ['tsv', 'raw', 'quotedTsv', 'csv', 'json']) {
      expect(resultsCopyRequestSchema.safeParse({ ...validBase, format }).success, format).toBe(true)
    }
    expect(resultsCopyRequestSchema.safeParse({ ...validBase, format: 'xml' }).success).toBe(false)
  })
})

describe('raw copy and Copy Special commands', () => {
  it('routes single-cell Copy as raw, Copy with Headers as flattened, and Copy Special formats through the backend', async () => {
    const made = workbenchFixture()
    cleanups.push(() => made.dispose())
    const { commands, api, results, resultSelection, settings, documents, connections, queries, panes } = made
    connections.add(connectionInfo('server-a'), connectionOptions)
    const tab = documents.create('SQLQuery1.sql', 'SELECT 1', 'master', 'server-a')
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
    const entry = results.getSnapshot()[tab.id]!.sets[0].key
    const onGrid = { tabId: tab.id, target: { kind: 'output' as const, tabId: tab.id, view: 'grid' as const, entry, selectedText: '', element: gridEl } }

    // 1. Single-cell selection: output.copy sends format: 'raw'; output.copyWithHeaders stays flattened (no format override).
    resultSelection.set(tab.id, {
      entry,
      active: { row: 0, column: 1 },
      blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 0, column: 1 } }]
    })
    expect(await commands.execute('output.copy', onGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyWithHeaders', onGrid, 'menu')).toBe(true)

    // 2. Multi-cell selection: follows queryResults.grid.copyMultiline ('flatten' -> default, 'quote' -> 'quotedTsv', 'raw' -> 'raw').
    resultSelection.set(tab.id, {
      entry,
      active: { row: 0, column: 0 },
      blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 1, column: 1 } }]
    })
    expect(await commands.execute('output.copy', onGrid, 'menu')).toBe(true)
    await settings.choose('queryResults.grid.copyMultiline', 'quote')
    expect(await commands.execute('output.copy', onGrid, 'menu')).toBe(true)
    await settings.choose('queryResults.grid.copyMultiline', 'raw')
    expect(await commands.execute('output.copy', onGrid, 'menu')).toBe(true)
    await settings.choose('queryResults.grid.copyMultiline', 'flatten')

    // 3. Explicit Copy Raw and Copy Special commands always override the default format.
    expect(await commands.execute('output.copyRaw', onGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsQuotedTsv', onGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsCsv', onGrid, 'menu')).toBe(true)
    expect(await commands.execute('output.copyAsJson', onGrid, 'menu')).toBe(true)

    expect(api.copyResults.mock.calls.map(([req]) => ({ headers: req.headers, format: req.format }))).toEqual([
      { headers: false, format: 'raw' },
      { headers: true, format: undefined },
      { headers: false, format: undefined },
      { headers: false, format: 'quotedTsv' },
      { headers: false, format: 'raw' },
      { headers: false, format: 'raw' },
      { headers: false, format: 'quotedTsv' },
      { headers: false, format: 'csv' },
      { headers: false, format: 'json' }
    ])
  })
})
