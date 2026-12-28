import { describe, expect, it, vi } from 'vitest'
import type { ResultsJobProgress, VariaApi } from '../src/shared/contracts'
import { buildMenuModel } from '../src/shared/commands/menus'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { EventBus } from '../src/renderer/src/core/events'
import { colorAt, highlightColors, type RowHighlights } from '../src/renderer/src/grid/highlights'
import type { GridSelection } from '../src/renderer/src/grid/selection'
import type { ResultHandle, ResultView } from '../src/renderer/src/results/ResultClient'
import { HighlightsService, highlightLimits, highlightText, mergeRows, trackedColumn } from '../src/renderer/src/results/HighlightsService'
import { ResultsService } from '../src/renderer/src/results/ResultsService'
import { descriptor, fakeResultClient, summaryOf, type FakeHandle } from './fixtures/results'
import { manualTimers } from './fixtures/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { keyAt } from './fixtures/entries'

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const rows = (entry: string, top: number, bottom: number): GridSelection => ({
  entry, blocks: [{ kind: 'rows', anchor: { row: top, column: 0 }, focus: { row: bottom, column: 0 } }], active: { row: top, column: 0 }
})

function fixture(o: { frame?: (callback: () => void) => void } = {}) {
  const client = fakeResultClient(), events = new EventBus(), timers = manualTimers()
  const progress = new Set<(value: ResultsJobProgress) => void>()
  const api = {
    copyResults: vi.fn<VariaApi['copyResults']>(), saveResults: vi.fn<VariaApi['saveResults']>(), cancelResultsJob: vi.fn<VariaApi['cancelResultsJob']>(),
    onResultsJob: vi.fn<VariaApi['onResultsJob']>(listener => { progress.add(listener); return () => { progress.delete(listener) } })
  }
  const results = new ResultsService({ client, api, events, frame: o.frame ?? (callback => callback()), timers: timers.timers, newId: () => crypto.randomUUID() })
  const highlights = new HighlightsService(results, { timers: timers.timers })
  /** Runs the tab's query once more: its one set is result `resultId`, of `count` complete rows. */
  const run = (resultId: number, count = 10, queryId = `q${resultId}`) => {
    results.begin('t1', queryId)
    const value = descriptor(resultId, { index: 0, rowsRead: count, rowsStored: count, rowsAvailable: count })
    client.emit(queryId, { type: 'resultSet.opened', descriptor: value })
    void results.finish('t1', queryId, { summary: summaryOf([value]) })
    return results.getSnapshot().t1.sets[0].handle as FakeHandle
  }
  /** What the grid of the tab's one result draws. */
  const shown = () => highlights.getSnapshot().t1?.get(keyAt(results, 't1', 0))
  return { client, results, highlights, run, shown, timers }
}

describe('highlights', () => {
  it('shows each color beside its name in the Highlight menu, in its own theme color', () => {
    const icons = buildMenuModel('output.highlight', 'win32').flatMap(entry => entry.kind === 'command' ? [commandDescriptor(entry.id).icon] : [])
    expect(icons.slice(0, highlightColors.length)).toEqual(highlightColors.map(color => `highlight-${color}`))
    const chip = (color: string) => stylesheetRules().find(rule => rule.selector === `.icon[data-icon="highlight-${color}"]`)?.declarations
    for (const color of highlightColors) expect(chip(color), color).toEqual([
      { property: 'fill', value: `var(--varia-resultsGrid-highlight${color[0].toUpperCase()}${color.slice(1)}Swatch)` },
      { property: 'stroke', value: `var(--varia-resultsGrid-highlight${color[0].toUpperCase()}${color.slice(1)}Swatch${color === 'yellow' ? 'Border' : ''})` }
    ])
  })
  it('finds a row\'s colour by binary search, and merges selected rows into ranges', () => {
    const marks: RowHighlights = { handle: {} as ResultHandle, positions: Float64Array.from([2, 5, 9]), colors: Uint8Array.from([1, 3, 5]) }
    expect([0, 2, 3, 5, 9, 10].map(row => colorAt(marks, row))).toEqual([0, 1, 0, 3, 5, 0])
    expect(colorAt(undefined, 2)).toBe(0)
    expect(mergeRows([[5, 7], [0, 1], [2, 3], [6, 9], [12, 12]])).toEqual([[0, 3], [5, 9], [12, 12]])
    expect(highlightColors).toEqual(['yellow', 'green', 'blue', 'purple', 'red'])
  })

  it('says when the rows cannot be told apart, and tries again on the next highlight (a windowed result loaded meanwhile)', async () => {
    const { results, highlights, run, shown } = fixture()
    const handle = run(1)
    const fail = vi.spyOn(results, 'fail')
    vi.mocked(handle.identify).mockRejectedValueOnce(new Error('This result is windowed in BigQuery.'))
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 2, 3))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    await settle()
    expect(fail).toHaveBeenCalledWith('t1', keyAt(results, 't1', 0), 'findHighlights', 'Could not find the highlighted rows: This result is windowed in BigQuery.', expect.any(Error))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    await settle()
    expect(handle.identify).toHaveBeenCalledTimes(2)
    expect(shown()).toMatchObject({ count: 2, found: 2 })
  })

  it('asks a result that cannot tell its rows apart once per highlight, not again on every publish (a windowed re-run)', async () => {
    // Publishing on a later turn, as the workbench's animation frame does.
    const { client, results, highlights, run } = fixture({ frame: callback => { void Promise.resolve().then(callback) } })
    run(1)
    await settle()
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 2, 3))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    await settle()
    const notify = vi.spyOn(results, 'fail')
    // The next run's result is windowed: it refuses identities every time.
    const open = client.open.getMockImplementation()!
    client.open.mockImplementationOnce(value => {
      const handle = open(value) as FakeHandle
      vi.mocked(handle.identify).mockRejectedValue(new Error('This result is windowed in BigQuery.'))
      return handle
    })
    const next = run(2)
    for (let i = 0; i < 20; i++) await settle()
    expect(next.identify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    // A highlight asks again.
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 2, 3))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    for (let i = 0; i < 20; i++) await settle()
    expect(next.identify).toHaveBeenCalledTimes(2)
  })

  it('tells the rows apart on the first highlight, colours the selected rows, and turns a colour off when every row has it', async () => {
    const { results, highlights, run, shown } = fixture()
    const handle = run(1)
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 2, 3))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    await settle()
    expect(handle.identify).toHaveBeenCalledWith('auto', { signal: expect.any(AbortSignal) })
    expect(handle.rowIds).toHaveBeenCalledWith(2, 2, expect.any(AbortSignal))
    expect(shown()).toMatchObject({ count: 2, found: 2, by: 'Id', unique: true })
    const drawn = shown()!.rows.find(item => item.handle === handle)!
    expect([...drawn.positions]).toEqual([2, 3])
    expect([...drawn.colors]).toEqual([1, 1])
    // Another colour replaces it; the same colour on rows that all have it takes it off.
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 3, 4))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 3)
    expect([...shown()!.rows[0].colors]).toEqual([1, 3, 3])
    await highlights.highlight('t1', keyAt(results, 't1', 0), 3)
    expect(shown()).toMatchObject({ count: 1 })
    expect([...shown()!.rows[0].positions]).toEqual([2])
    expect(handle.identify).toHaveBeenCalledTimes(1)
    expect(highlights.hasHighlights('t1', keyAt(results, 't1', 0))).toBe(true)
    highlights.clear('t1', keyAt(results, 't1', 0))
    await settle()
    expect(highlights.hasHighlights('t1', keyAt(results, 't1', 0))).toBe(false)
    expect(shown()).toBeUndefined()
  })

  it('follows its rows into a sorted view and through a re-run, by the column it first followed', async () => {
    const { results, highlights, run, shown, client } = fixture()
    const first = run(1)
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 1, 1))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 2)
    // A re-run's result: the same identities, found again by the same column.
    const second = run(2, 6, 'q2')
    await settle()
    expect(second.identify).toHaveBeenCalledWith('column', { column: 0, signal: expect.any(AbortSignal) })
    expect(second.findRows).toHaveBeenCalledWith([1001], expect.any(AbortSignal))
    expect(shown()).toMatchObject({ count: 1, found: 1 })
    expect(shown()!.rows.map(item => item.handle)).toEqual([second])
    expect(first.findRows).toHaveBeenCalledTimes(1)
    // A run without the row keeps the highlight, counted as missing.
    const third = run(3, 1, 'q3')
    await settle()
    expect(third.findRows).toHaveBeenCalled()
    expect(shown()).toMatchObject({ count: 1, found: 0 })
    // A sorted view of the set finds its rows by view position.
    const view = { ...third, base: third, viewId: 4, keys: [], rows: 1, baseRows: 1, complete: true, approximate: false, findRows: vi.fn<ResultHandle['findRows']>(async () => ({ positions: [0], marks: [0], truncated: false, rows: 1 })) } as unknown as ResultView
    vi.mocked(third.sort).mockResolvedValueOnce(view)
    results.sortBy('t1', keyAt(results, 't1', 0), 0, 'descending')
    await settle()
    expect(view.findRows).toHaveBeenCalledWith([1001], expect.any(AbortSignal))
    expect(shown()!.rows.find(item => item.handle === view)?.positions[0]).toBe(0)
    expect(client.open).toHaveBeenCalledTimes(3)
  })

  it('follows a key column by its position among columns of one name, and finds none rather than guess', async () => {
    const column = (name: string, dataType = 'int') => ({ name, dataType, wire: 'text' as const, nullable: false })
    const ids = [column('ID'), column('ID')]
    expect(trackedColumn(ids, { column: 'ID', dataType: 'int', ordinal: 1 })).toBe(1)
    expect(trackedColumn([column('Name', 'nvarchar'), ...ids], { column: 'ID', dataType: 'int', ordinal: 1 })).toBe(1)
    // Several of the name, none where it was: ambiguous (-2), not missing (-1).
    expect(trackedColumn([column('Name', 'nvarchar'), column('ID'), column('X'), column('ID')], { column: 'ID', dataType: 'int', ordinal: 0 })).toBe(-2)
    expect(highlightText({ count: 2, found: 0, unique: true, truncated: false, rows: [], lacks: 'ID', ambiguous: true }))
      .toBe('2 highlights follow ID, which these results have more than once, in other places. Clear All Highlights to highlight rows here.')
    expect(trackedColumn([column('Name', 'nvarchar'), column('ID')], { column: 'ID', dataType: 'int', ordinal: 0 })).toBe(1)
    expect(trackedColumn([column('ID', 'nvarchar')], { column: 'ID', dataType: 'int', ordinal: 0 })).toBe(-1)
    // A re-run that widens the column keeps following it: the backend hashes its values alike.
    expect(trackedColumn([column('Code', 'nvarchar(60)')], { column: 'Code', dataType: 'nvarchar(50)', ordinal: 0 })).toBe(0)
    expect(trackedColumn([column('Price', 'decimal(12,4)')], { column: 'Price', dataType: 'decimal(10,2)', ordinal: 0 })).toBe(0)
    // A change of precision that changes the values themselves (time rounded to whole seconds) is a different column.
    expect(trackedColumn([column('At', 'datetime2(0)')], { column: 'At', dataType: 'datetime2(7)', ordinal: 0 })).toBe(-1)
    expect(trackedColumn([column('At', 'DateTime2(7)')], { column: 'At', dataType: 'datetime2(7)', ordinal: 0 })).toBe(0)
    // Auto picked the second of two ID columns; the re-run identifies by that one, not the first of the name.
    const { results, highlights, client } = fixture()
    const runWith = (resultId: number) => {
      const queryId = `q${resultId}`
      results.begin('t1', queryId)
      const value = descriptor(resultId, { index: 0, rowsRead: 10, rowsStored: 10, rowsAvailable: 10, columns: ids })
      client.emit(queryId, { type: 'resultSet.opened', descriptor: value })
      void results.finish('t1', queryId, { summary: summaryOf([value]) })
      return results.getSnapshot().t1.sets[0].handle as FakeHandle
    }
    const first = runWith(1)
    vi.mocked(first.identify).mockResolvedValueOnce({ column: 1, unique: true, approximate: false, rows: 10 })
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 1, 1))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    const second = runWith(2)
    await settle()
    expect(second.identify).toHaveBeenCalledWith('column', { column: 1, signal: expect.any(AbortSignal) })
  })

  it('does not search again for rows after a failed search until the highlights change', async () => {
    const { results, highlights, run, shown, timers } = fixture()
    run(1)
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 1, 1))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 2)
    const second = run(2, 6, 'q2')
    vi.mocked(second.findRows).mockRejectedValue(Object.assign(new Error('Tell the rows apart first.'), { code: 'IDENTITY_NOT_FOUND' }))
    // Any notice publishes the results again, now and when it goes; neither searches again.
    results.notify('t1', 'Copied 1 row.')
    for (let i = 0; i < 5; i++) { await settle(); timers.advance(60_000) }
    expect(second.findRows).toHaveBeenCalledTimes(1)
    expect(shown()).toMatchObject({ count: 1, found: 0 })
    // A new highlight is a new version, searched for again.
    vi.mocked(second.findRows).mockReset()
    vi.mocked(second.findRows).mockResolvedValue({ positions: [1, 2], marks: [0, 1], truncated: false, rows: 6 })
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 2, 2))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 2)
    expect(second.findRows).toHaveBeenCalledTimes(1)
    expect(shown()).toMatchObject({ count: 2, found: 2 })
  })

  it('tries a search that failed with a passing error again after a backoff, and again when the user highlights', async () => {
    const { results, highlights, run, shown, timers } = fixture()
    run(1)
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 1, 1))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 2)
    const notify = vi.spyOn(results, 'fail')
    const second = run(2, 6, 'q2')
    vi.mocked(second.findRows).mockRejectedValue(Object.assign(new Error('The backend is busy.'), { code: 'BUSY' }))
    await settle()
    expect(second.findRows).toHaveBeenCalledTimes(1)
    // Each retry waits longer; after the last the error is said, and nothing more is tried.
    for (const ms of highlightLimits.retryMs) {
      // Nothing is said while a retry is still to come.
      expect(notify).not.toHaveBeenCalled()
      timers.advance(ms)
      await settle()
    }
    expect(second.findRows).toHaveBeenCalledTimes(1 + highlightLimits.retryMs.length)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith('t1', keyAt(results, 't1', 0), 'findHighlights', 'Could not find the highlighted rows: The backend is busy.', expect.any(Error))
    timers.advance(60_000)
    await settle()
    expect(second.findRows).toHaveBeenCalledTimes(1 + highlightLimits.retryMs.length)
    // The user acting searches again at once, even when the command changes nothing, and earns a fresh set of retries.
    results.setSelection('t1', keyAt(results, 't1', 0), undefined)
    await highlights.highlight('t1', keyAt(results, 't1', 0), 2)
    await settle()
    expect(second.findRows).toHaveBeenCalledTimes(2 + highlightLimits.retryMs.length)
    expect(notify).toHaveBeenCalledTimes(1)
    vi.mocked(second.findRows).mockResolvedValue({ positions: [1], marks: [0], truncated: false, rows: 6 })
    timers.advance(highlightLimits.retryMs[0])
    await settle()
    expect(second.findRows).toHaveBeenCalledTimes(3 + highlightLimits.retryMs.length)
    expect(shown()).toMatchObject({ count: 1, found: 1 })
  })

  it('says when the key column is gone, or more rows match than one search draws', async () => {
    const { results, highlights, run, shown, client } = fixture()
    run(1)
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 1, 2))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    // Re-run without the Id column highlights follow: nothing can be found, and the strip and the command say why.
    results.begin('t1', 'q2')
    const value = descriptor(2, { index: 0, rowsRead: 5, rowsStored: 5, rowsAvailable: 5, columns: [{ name: 'Name', dataType: 'nvarchar', wire: 'text', nullable: true }] })
    client.emit('q2', { type: 'resultSet.opened', descriptor: value })
    void results.finish('t1', 'q2', { summary: summaryOf([value]) })
    await settle()
    const second = results.getSnapshot().t1.sets[0].handle as FakeHandle
    expect(second.identify).not.toHaveBeenCalled()
    expect(shown()).toMatchObject({ count: 2, lacks: 'Id' })
    expect(highlightText(shown())).toBe('2 highlights follow Id, which these results lack. Clear All Highlights to highlight rows here.')
    const notify = vi.spyOn(results, 'notify')
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 0, 0))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    expect(notify).toHaveBeenCalledWith('t1', '2 highlights follow Id, which these results lack. Clear All Highlights to highlight rows here.')
    // A search that lists only the first matches says so instead of calling the rest missing.
    const third = run(3, 10, 'q3')
    vi.mocked(third.findRows).mockResolvedValue({ positions: [1], marks: [0], truncated: true, rows: 10 })
    await settle()
    expect(shown()).toMatchObject({ truncated: true, found: 1 })
    expect(highlightText(shown())).toBe('More than 100,000 rows have these highlights; only the first 100,000 are drawn.')
  })

  it('keeps highlights on their entries when a middle entry goes: an original result\'s by its number, a derived entry\'s by the entry', async () => {
    const { client, results, highlights } = fixture()
    /** A run of three sets of ten rows: results `first` to `first + 2`. */
    const three = (queryId: string, first: number) => {
      results.begin('t1', queryId)
      const values = [0, 1, 2].map(index => descriptor(first + index, { index, rowsRead: 10, rowsStored: 10, rowsAvailable: 10 }))
      void results.finish('t1', queryId, { summary: summaryOf(values) })
      return values.map(value => client.handle(value.resultId)!)
    }
    const at = (key: string) => highlights.getSnapshot().t1?.get(key)
    const [, , third] = three('q1', 1)
    results.addSet('t1', descriptor(803, { index: 2, kind: 'pivot', rowsRead: 10, rowsStored: 10, rowsAvailable: 10 }), 'Pivot of Result 3', ['1:3'])
    const pivot = client.handle(803)!
    const [, two, three3, pivoted] = results.getSnapshot().t1.sets.map(set => set.key)
    results.setSelection('t1', three3, rows(three3, 2, 3))
    await highlights.highlight('t1', three3, 1)
    results.setSelection('t1', pivoted, rows(pivoted, 5, 5))
    await highlights.highlight('t1', pivoted, 2)
    await settle()
    expect(at(three3)).toMatchObject({ count: 2, found: 2 })
    expect(at(pivoted)).toMatchObject({ count: 1, found: 1 })

    results.removeEntry('t1', two)
    await settle()
    // Result 3 and the pivot each moved up a place and kept their own highlights; neither was bound or searched again.
    expect([...highlights.getSnapshot().t1!.keys()]).toEqual([three3, pivoted])
    expect(at(three3)).toMatchObject({ count: 2, found: 2 })
    expect(at(three3)!.rows.map(item => item.handle)).toEqual([third])
    expect(at(pivoted)).toMatchObject({ count: 1, found: 1 })
    expect(at(pivoted)!.rows.map(item => item.handle)).toEqual([pivot])
    expect(highlights.rowsFor('t1', three3).map(item => item.handle)).toEqual([third])
    expect([two, three3, pivoted].map(key => highlights.hasHighlights('t1', key))).toEqual([false, true, true])
    expect(third.identify).toHaveBeenCalledTimes(1)
    expect(third.findRows).toHaveBeenCalledTimes(1)
    // A command on the grid, now second in the stack, reaches Result 3's highlights.
    expect(keyAt(results, 't1', 1)).toBe(three3)
    results.setSelection('t1', three3, rows(three3, 7, 7))
    await highlights.highlight('t1', three3, 1)
    expect(at(three3)).toMatchObject({ count: 3, found: 3 })
    expect(at(pivoted)).toMatchObject({ count: 1 })

    // The next run's third result takes Result 3's highlights, though they were last drawn at the second place; the
    // pivot's went with the pivot.
    const [, second, again] = three('q2', 11)
    await settle()
    expect([...highlights.getSnapshot().t1!.keys()]).toEqual([keyAt(results, 't1', 2)])
    expect(at(keyAt(results, 't1', 2))).toMatchObject({ count: 3, found: 3 })
    expect(at(keyAt(results, 't1', 2))!.rows.map(item => item.handle)).toEqual([again])
    expect(second.identify).not.toHaveBeenCalled()
    expect(highlights.hasHighlights('t1', keyAt(results, 't1', 2))).toBe(true)
    highlights.clear('t1', keyAt(results, 't1', 2))
    await settle()
    expect(highlights.getSnapshot().t1).toBeUndefined()
  })

  it('says nothing of a search that was running for a result that then went, and keeps its highlights for the next run', async () => {
    const { client, results, highlights } = fixture()
    const two = (queryId: string, first: number) => {
      results.begin('t1', queryId)
      const values = [0, 1].map(index => descriptor(first + index, { index, rowsRead: 10, rowsStored: 10, rowsAvailable: 10 }))
      void results.finish('t1', queryId, { summary: summaryOf(values) })
      return values.map(value => client.handle(value.resultId)!)
    }
    const [, second] = two('q1', 1)
    let fail!: (error: Error) => void
    vi.mocked(second.findRows).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    results.setSelection('t1', keyAt(results, 't1', 1), rows(keyAt(results, 't1', 1), 2, 3))
    const marking = highlights.highlight('t1', keyAt(results, 't1', 1), 1)
    await settle()
    results.removeEntry('t1', results.getSnapshot().t1.sets[1].key)
    fail(Object.assign(new Error('The result was released.'), { code: 'RESULT_RELEASED' }))
    await marking
    await settle()
    expect(results.getSnapshot().t1.jobNotice).toBe('')
    // The next run's second result takes them up.
    const [, again] = two('q2', 11)
    await settle()
    expect(highlights.getSnapshot().t1?.get(keyAt(results, 't1', 1))).toMatchObject({ count: 2, found: 2 })
    expect(highlights.getSnapshot().t1!.get(keyAt(results, 't1', 1))!.rows.map(item => item.handle)).toEqual([again])
  })

  it('keeps the whole-row fallback, refuses too many rows at once, and forgets a closed tab', async () => {
    const { results, highlights, run, shown } = fixture()
    const handle = run(1, 20_000)
    vi.mocked(handle.identify).mockResolvedValueOnce({ column: -1, unique: false, approximate: false, rows: 20_000 })
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 0, 0))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    expect(shown()).toMatchObject({ by: '', unique: false })
    const notify = vi.spyOn(results, 'notify')
    results.setSelection('t1', keyAt(results, 't1', 0), rows(keyAt(results, 't1', 0), 0, highlightLimits.rowsPerCommand))
    await highlights.highlight('t1', keyAt(results, 't1', 0), 1)
    expect(notify).toHaveBeenCalledWith('t1', 'Highlight up to 10,000 rows at a time.')
    const next = run(2, 5, 'q2')
    await settle()
    expect(next.identify).toHaveBeenCalledWith('row', { signal: expect.any(AbortSignal) })
    const released = keyAt(results, 't1', 0)
    expect(highlights.canHighlight('t1', released)).toBe(true)
    results.release('t1')
    await settle()
    expect(highlights.getSnapshot().t1).toBeUndefined()
    expect(highlights.canHighlight('t1', released)).toBe(false)
  })
  it('offers no highlight on a windowed BigQuery result, whose rows cannot be told apart yet', () => {
    const { client, results, highlights } = fixture()
    results.begin('t1', 'q1')
    const value = descriptor(1, { index: 0, rowsRead: 0, rowsStored: 0, rowsAvailable: 5_000, residence: 'remote', revision: 0, rowsTotal: 5_000 })
    client.emit('q1', { type: 'resultSet.opened', descriptor: value })
    void results.finish('t1', 'q1', { summary: summaryOf([value]) })
    expect(results.getSnapshot().t1.sets[0].handle.getSnapshot()).toMatchObject({ state: 'complete', residence: 'remote' })
    expect(highlights.canHighlight('t1', keyAt(results, 't1', 0))).toBe(false)
  })

  it('resolves selection rows against the drawn view and pins it across a concurrent viewShown swap while pre-computing the incoming sort', async () => {
    const { results, highlights, run, shown } = fixture()
    const base = run(1, 5)
    const key = keyAt(results, 't1', 0)

    const makeView = (viewId: number, idsByRow: number[]) => ({
      ...base,
      viewId,
      base,
      rows: idsByRow.length,
      baseRows: idsByRow.length,
      complete: true,
      approximate: false,
      keys: [],
      filters: [],
      rowIds: vi.fn<ResultView['rowIds']>(async (first, count) => ({ firstRow: first, rows: idsByRow.length, ids: idsByRow.slice(first, first + count) })),
      findRows: vi.fn<ResultView['findRows']>(async ids => {
        const positions: number[] = [], marks: number[] = []
        idsByRow.forEach((id, pos) => { const idx = ids.indexOf(id); if (idx >= 0) { positions.push(pos); marks.push(idx) } })
        return { positions, marks, truncated: false, rows: idsByRow.length }
      }),
      close: vi.fn<ResultView['close']>(async () => {})
    })

    // Grid draws viewA ([40, 30, 20, 10, 0]); viewB ([0, 10, 20, 30, 40]) is built but not swapped in yet.
    const viewA = makeView(1, [40, 30, 20, 10, 0])
    const viewB = makeView(2, [0, 10, 20, 30, 40])
    base.sort.mockResolvedValueOnce(viewA)
    results.sortBy('t1', key, 0, 'descending')
    await settle()
    results.viewShown('t1', key, viewA)

    base.sort.mockResolvedValueOnce(viewB)
    results.sortBy('t1', key, 0, 'ascending')
    await settle()
    expect(results.sortOf('t1', key)?.view).toBe(viewB)
    expect(results.drawnViewOf('t1', key)).toBe(viewA)

    // Hold viewA's rowIds open while viewShown switches the grid to viewB.
    let resolveIds!: (value: { firstRow: number; rows: number; ids: number[] }) => void
    viewA.rowIds.mockReturnValueOnce(new Promise(resolve => { resolveIds = resolve }))
    results.setSelection('t1', key, rows(key, 0, 0))
    const marking = highlights.highlight('t1', key, 2)
    await settle()
    expect(viewA.rowIds).toHaveBeenCalledWith(0, 1, expect.any(AbortSignal))
    expect(viewB.rowIds).not.toHaveBeenCalled()

    // Swapping to viewB mid-read must keep viewA pinned until rowIds resolves.
    results.viewShown('t1', key, viewB)
    expect(viewA.close).not.toHaveBeenCalled()

    resolveIds({ firstRow: 0, rows: 5, ids: [40] })
    await marking
    await settle()
    expect(viewA.close).toHaveBeenCalledTimes(1)
    // Refresh pre-computed highlights for viewB where id 40 sits at row 4.
    const viewBRows = shown()?.rows.find(item => item.handle === viewB)
    expect(viewBRows && [...viewBRows.positions]).toEqual([4])
    expect(viewBRows && [...viewBRows.colors]).toEqual([2])
  })
})
