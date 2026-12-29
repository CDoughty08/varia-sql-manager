import { describe, expect, it, vi } from 'vitest'
import { focusInRun } from '../src/renderer/src/grid/GridView'
import { cellKey } from '../src/renderer/src/grid/marks'
import { ResultError, type ResultHandle, type SearchOptions } from '../src/renderer/src/results/ResultClient'
import { entryOf, type EntryKey, type GridSort, type ResultSetEntry, type TabResults, type TabViewState } from '../src/renderer/src/results/ResultsService'
import { announceDelayMs, ResultsSearchService, searchAnnouncement, searchBoxKeyAction, searchCount, searchCountTitle, searchDelayMs, type TabSearch } from '../src/renderer/src/results/search'
import { compactCount } from '../src/renderer/src/results/status'
import type { ResultColumn, ResultDescriptor, ResultsSearchResult } from '../src/shared/contracts'
import { manualTimers } from './fixtures/workbench'

/** A grid's rows as [row, column] matches, searched like the backend: runs of whole rows forward from a row or the last
 *  ones before it, counting every match. */
function backendOf(matches: readonly (readonly [number, number])[], rows: number, complete = true) {
  return (_text: string, fromRow: number, o: SearchOptions = {}): ResultsSearchResult => {
    const max = o.maxMatches ?? 10_000, total = matches.length
    const rowsOf = (list: readonly (readonly [number, number])[]) => [...new Set(list.map(([row]) => row))]
    let kept: (readonly [number, number])[] = []
    if (!o.backward) {
      for (const row of rowsOf(matches.filter(([row]) => row >= fromRow))) { if (kept.length >= max) break; kept.push(...matches.filter(([at]) => at === row)) }
    } else {
      for (const row of rowsOf(matches.filter(([row]) => row < fromRow)).reverse()) { if (kept.length >= max) break; kept = [...matches.filter(([at]) => at === row), ...kept] }
    }
    const first = kept.length ? matches.indexOf(kept[0]) : o.backward ? 0 : matches.filter(([row]) => row < fromRow).length
    const matchedColumns = [...new Set(matches.map(([, column]) => column))].sort((a, b) => a - b)
    return { rows, total, first, matchRows: kept.map(([row]) => row), matchColumns: kept.map(([, column]) => column), complete, approximate: false, matchedColumns }
  }
}

const column = (name: string): ResultColumn => ({ name, dataType: 'int', wire: 'text', nullable: true })

function fixture(o: { maxMatches?: number } = {}) {
  const { timers, advance } = manualTimers()
  const listeners = new Set<() => void>()
  const sorts = new Map<number, GridSort>()
  let tab: TabResults | undefined
  /** The entry last used, and each grid's active cell, by entry key. */
  const at: { focused?: EntryKey; cells: Map<EntryKey, { row: number; column: number }> } = { cells: new Map() }
  const searches: { index: number; text: string; fromRow: number; o: SearchOptions; resolve(): void; reject(error: Error): void; handle: ResultHandle }[] = []
  /** A set whose handle answers searches from `matches` when the test resolves them. */
  const set = (index: number, columns: string[], matches: readonly (readonly [number, number])[], rows = 100, complete = true): ResultSetEntry => {
    const answer = backendOf(matches, rows, complete)
    const handle = {
      key: { generation: 1, resultId: index + 1 },
      search: vi.fn((text: string, fromRow: number, options: SearchOptions = {}) => new Promise<ResultsSearchResult>((resolve, reject) => {
        const entry = { index, text, fromRow, o: options, handle: handle as unknown as ResultHandle, resolve: () => resolve(answer(text, fromRow, options)), reject }
        searches.push(entry)
        options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }))
    } as unknown as ResultHandle
    const descriptor = { generation: 1, resultId: index + 1, index, columns: columns.map(column) } as unknown as ResultDescriptor
    // The entry's key and number are its result's, as ResultsService keeps them while the entry lives.
    return { key: `e${index + 1}`, ordinal: index + 1, number: index + 1, descriptor, handle }
  }
  const results = {
    getSnapshot: () => (tab ? { t1: tab } : {}) as Readonly<Record<string, TabResults>>,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    // `sorts` is by the place each set was made for (its result id less one), wherever the set stands now.
    sortOf: (_tabId: string, key: EntryKey) => { const entry = entryOf(tab?.sets, key); return entry && sorts.get(entry.descriptor.resultId - 1) },
    focusedEntry: () => entryOf(tab?.sets, at.focused) ?? tab?.sets[0],
    viewState: () => ({ grids: new Map([...at.cells].map(([key, active]) => [key, { selection: { entry: key, blocks: [], active } }])) }) as unknown as TabViewState
  }
  const service = new ResultsSearchService({ results, timers, maxMatches: o.maxMatches })
  const show = (sets: ResultSetEntry[], queryId = 'q1', settled = true, status: TabResults['status'] = 'completed') => {
    tab = { queryId, status, sets, settled: new Map(settled ? sets.map(entry => [`1:${entry.descriptor.resultId}`, { rows: 100, strip: false }]) : []) } as unknown as TabResults
    for (const listener of [...listeners]) listener()
  }
  const hide = () => { tab = undefined; for (const listener of [...listeners]) listener() }
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
  /** Answers the searches asked so far, one at a time, as the backend would. */
  const answerAll = async () => { for (let i = 0; i < 50; i++) { const next = searches.shift(); if (!next) { await settle(); if (!searches.length) return; continue } next.resolve(); await settle() } }
  const search = (): TabSearch => service.of('t1')
  return { service, timers, advance, searches, set, show, hide, settle, answerAll, search, sorts, at }
}

describe('the count beside the results search', () => {
  it('shortens only the total, so every step past 10,000 matches changes it', () => {
    const at = (current: number) => searchCount({ text: 'a', mode: 'cells', status: 'done', total: 10_400, current } as unknown as TabSearch, compactCount)
    expect([at(0), at(9_999), at(10_000), at(10_399)]).toEqual(['1 of 10K', '10,000 of 10K', '10,001 of 10K', '10,400 of 10K'])
  })
})

describe('ResultsSearchService', () => {
  it('searches every grid in turn once typing pauses, makes the first match active, and steps through all of them, wrapping', async () => {
    const { service, advance, searches, set, show, answerAll, search } = fixture()
    show([set(0, ['a', 'b'], [[2, 1], [5, 0]]), set(1, ['c'], [[0, 0]])])
    service.setText('t1', 'ab')
    expect(search()).toMatchObject({ text: 'ab', status: 'searching', total: 0 })
    expect(searches).toHaveLength(0)
    advance(searchDelayMs)
    // One grid at a time: the second search waits for the first.
    expect(searches.map(entry => entry.index)).toEqual([0])
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 3, current: 0, revealEntry: 'e1' })
    expect(search().marks.get('e1')).toMatchObject({ current: { row: 2, column: 1 } })
    expect([...search().marks.get('e1')!.cells!]).toEqual([cellKey(2, 1), cellKey(5, 0)])
    expect(search().marks.get('e2')?.current).toBeUndefined()
    const reveal = search().reveal
    service.step('t1', 1)
    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 2, revealEntry: 'e2', reveal: reveal + 2 })
    expect(search().marks.get('e2')?.current).toEqual({ row: 0, column: 0 })
    service.step('t1', 1)
    expect(search().current).toBe(0)
    service.step('t1', -1)
    expect(search().current).toBe(2)
    expect(searchCount(search(), String)).toBe('3 of 3')
  })

  it('starts in the result on screen at its active cell, and leaves it only when it has no match or a step passes its last', async () => {
    const { service, searches, set, show, settle, answerAll, search, at } = fixture()
    show([set(0, ['a'], [[0, 0], [1, 0], [2, 0]]), set(1, ['b', 'c'], [[1, 0], [4, 0], [4, 1], [9, 0]]), set(2, ['d'], [])])
    at.focused = 'e2'
    at.cells.set('e2', { row: 4, column: 1 })
    service.setText('t1', 'x', true)
    // The grid on screen is searched first; the ones before it add their matches to its place as they answer.
    expect(searches.map(entry => entry.index)).toEqual([1])
    searches.shift()!.resolve()
    await settle()
    expect(search()).toMatchObject({ status: 'searching', total: 4, current: 2, reveal: 1, revealEntry: 'e2' })
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 7, current: 5, reveal: 1, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.current).toEqual({ row: 4, column: 1 })
    expect(searchCount(search(), String)).toBe('6 of 7')
    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 6, revealEntry: 'e2' })
    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 0, revealEntry: 'e1' })

    // Matches only above the active cell: the grid's first, not another result's.
    at.cells.set('e2', { row: 50, column: 0 })
    service.setText('t1', 'xy', true)
    await answerAll()
    expect(search()).toMatchObject({ current: 3, revealEntry: 'e2' })
    // None in the result on screen: the next result that has one, around the end.
    at.focused = 'e3'
    service.setText('t1', 'x', true)
    await answerAll()
    expect(search()).toMatchObject({ current: 0, revealEntry: 'e1' })
  })

  it('starts far down a result without reading its matches from the top, and reads its first when none follow', async () => {
    const { service, searches, set, show, answerAll, search, at } = fixture({ maxMatches: 3 })
    const matches: [number, number][] = Array.from({ length: 10 }, (_, i) => [i * 100, 0])
    show([set(0, ['a'], matches, 1_000)])
    at.cells.set('e1', { row: 650, column: 0 })
    service.setText('t1', 'x', true)
    // From a little above the active cell, so matches on screen above it are marked too.
    expect(searches[0].fromRow).toBe(450)
    await answerAll()
    expect(search()).toMatchObject({ current: 7, total: 10 })
    expect(search().marks.get('e1')).toMatchObject({ current: { row: 700, column: 0 } })
    at.cells.set('e1', { row: 950, column: 0 })
    service.setText('t1', 'xy', true)
    await answerAll()
    expect(search()).toMatchObject({ current: 0, reveal: 2 })
    expect(search().marks.get('e1')).toMatchObject({ current: { row: 0, column: 0 } })
  })

  it('starts at the active cell of a wide result, where the matches above it alone fill the first answer', async () => {
    const { service, searches, set, show, settle, answerAll, search, at } = fixture({ maxMatches: 100 })
    // Ten matches in every row: 100 of them end 10 rows down from where the search starts reading.
    const matches: [number, number][] = Array.from({ length: 4_000 }, (_, i) => [Math.floor(i / 10), i % 10])
    show([set(0, Array.from({ length: 10 }, (_, i) => `c${i}`), matches, 400)])
    at.cells.set('e1', { row: 300, column: 4 })
    service.setText('t1', 'x', true)
    const asked: number[] = []
    while (searches.length) { asked.push(searches[0].fromRow); searches.shift()!.resolve(); await settle() }
    // Closer, with rows above it marked too: half the ten rows an answer holds.
    expect(asked).toEqual([100, 296])
    expect(search().marks.get('e1')).toMatchObject({ current: { row: 300, column: 4 } })
    expect(search()).toMatchObject({ current: 3_004, total: 4_000 })
    // Rows above that match far less than those just before the cell: read from its own row then.
    const uneven: [number, number][] = [...Array.from({ length: 10 }, (_, i): [number, number] => [100 + i * 15, 0]), ...Array.from({ length: 1_000 }, (_, i): [number, number] => [250 + Math.floor(i / 10), i % 10])]
    const other = fixture({ maxMatches: 20 })
    other.show([other.set(0, Array.from({ length: 10 }, (_, i) => `c${i}`), uneven, 400)])
    other.at.cells.set('e1', { row: 300, column: 0 })
    other.service.setText('t1', 'x', true)
    await other.answerAll()
    expect(other.search().marks.get('e1')).toMatchObject({ current: { row: 300, column: 0 } })
    await answerAll()
  })

  it('starts column names, and both, in the result on screen too, and again when the results change before its match is found', async () => {
    const { service, searches, set, show, answerAll, search, at } = fixture()
    const sets = [set(0, ['name', 'note'], [[0, 1]]), set(1, ['id', 'name', 'none'], [[3, 0]])]
    show(sets)
    at.focused = 'e2'
    at.cells.set('e2', { row: 5, column: 2 })
    service.setMode('t1', 'columns')
    service.setText('t1', 'n')
    expect(search()).toMatchObject({ total: 4, current: 3, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.currentColumn).toBe(2)
    service.setMode('t1', 'both')
    expect(search()).toMatchObject({ status: 'searching', current: 3, revealEntry: 'e2' })
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 6, current: 4, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.currentColumn).toBe(2)

    service.setMode('t1', 'values')
    show(sets, 'q1', true, 'failed')
    searches.splice(0, 1)
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 2, current: 1, revealEntry: 'e2' })
  })

  it('starts in the grid a stack is scrolled to, while the stack says so', async () => {
    const { service, set, show, answerAll, search, at } = fixture()
    show([set(0, ['a'], [[0, 0]]), set(1, ['b'], [[0, 0]])])
    at.focused = 'e1'
    const shown = service.trackShown('t1', () => 'e2')
    service.setText('t1', 'x', true)
    await answerAll()
    expect(search().revealEntry).toBe('e2')
    shown.dispose()
    service.setText('t1', 'xy', true)
    await answerAll()
    expect(search().revealEntry).toBe('e1')
  })

  it('reads the next run when a step leaves the one held, forward, back, and around the ends', async () => {
    const { service, searches, set, show, answerAll, search } = fixture({ maxMatches: 2 })
    const matches: [number, number][] = [[1, 0], [3, 0], [4, 0], [8, 0], [9, 0]]
    show([set(0, ['a'], matches, 10)])
    service.setText('t1', 'x', true)
    await answerAll()
    expect(search()).toMatchObject({ total: 5, current: 0 })
    expect(search().marks.get('e1')!.cells!.size).toBe(2)
    service.step('t1', 1)
    service.step('t1', 1)
    // The third match is past the run: the next run starts after its last row.
    expect(searches.at(-1)).toMatchObject({ fromRow: 4, o: { backward: false } })
    await answerAll()
    expect(search().marks.get('e1')!.current).toEqual({ row: 4, column: 0 })
    service.step('t1', -1)
    expect(searches.at(-1)).toMatchObject({ fromRow: 4, o: { backward: true } })
    await answerAll()
    expect(search().marks.get('e1')!.current).toEqual({ row: 3, column: 0 })
    service.step('t1', -1)
    expect(search().marks.get('e1')!.current).toEqual({ row: 1, column: 0 })
    // Back from the first wraps to the last: the run before the end.
    service.step('t1', -1)
    expect(searches.at(-1)).toMatchObject({ fromRow: 10, o: { backward: true } })
    await answerAll()
    expect(search()).toMatchObject({ current: 4 })
    expect(search().marks.get('e1')!.current).toEqual({ row: 9, column: 0 })
    service.step('t1', 1)
    expect(searches.at(-1)).toMatchObject({ fromRow: 0, o: { backward: false } })
    await answerAll()
    expect(search().marks.get('e1')!.current).toEqual({ row: 1, column: 0 })
  })

  it('drops a run read once a later step lands back in the run held, so it cannot replace that run\'s marks', async () => {
    const { service, searches, set, show, settle, answerAll, search } = fixture({ maxMatches: 2 })
    show([set(0, ['x'], [[1, 0], [3, 0], [4, 0], [8, 0], [9, 0]], 10)])
    service.setText('t1', 'x', true)
    await answerAll()
    // Back from the first wraps to the last, which reads the run before the end; Next at once returns to the first.
    service.step('t1', -1)
    const wrap = searches.shift()!
    service.step('t1', 1)
    expect(wrap.o.signal?.aborted).toBe(true)
    expect(search().marks.get('e1')!.current).toEqual({ row: 1, column: 0 })
    wrap.resolve()
    await settle()
    expect(search().current).toBe(0)
    expect(search().marks.get('e1')!.current).toEqual({ row: 1, column: 0 })
  })

  it('moves only the active marker on a step within the runs held, rebuilding no grid\'s matched cells', async () => {
    const { service, set, show, answerAll, search } = fixture({ maxMatches: 2 })
    show([set(0, ['a'], [[1, 0], [3, 0], [4, 0]], 10), set(1, ['b'], [[2, 0], [5, 0]], 10)])
    service.setText('t1', 'x', true)
    await answerAll()
    const before = search().marks
    service.step('t1', 1)
    const after = search().marks
    expect(after.get('e1')!.current).toEqual({ row: 3, column: 0 })
    expect(after.get('e1')!.cells).toBe(before.get('e1')!.cells)
    expect(after.get('e2')!.cells).toBe(before.get('e2')!.cells)
    // A new run brings its own cells.
    service.step('t1', 1)
    await answerAll()
    expect(search().marks.get('e1')!.cells).not.toBe(before.get('e1')!.cells)
    expect(search().marks.get('e1')!.current).toEqual({ row: 4, column: 0 })
  })

  it('reads a run for a step while the other grids are still searched, without stopping their search', async () => {
    const { service, searches, set, show, settle, search } = fixture({ maxMatches: 1 })
    show([set(0, ['a'], [[1, 0], [6, 0]]), set(1, ['b'], [[2, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    expect(search()).toMatchObject({ status: 'searching', total: 2, current: 0 })
    const second = searches[0]
    service.step('t1', 1)
    // The grid's last match: the run before its end.
    expect(searches.at(-1)).toMatchObject({ index: 0, fromRow: 100, o: { backward: true } })
    expect(second.o.signal?.aborted).toBe(false)
    searches.pop()!.resolve()
    second.resolve()
    searches.splice(0)
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 3, current: 1 })
    expect(search().marks.get('e1')!.current).toEqual({ row: 6, column: 0 })
  })

  it('matches column names here, ignoring case and accents, and steps through the matching columns', () => {
    const { service, set, show, search, searches } = fixture()
    show([set(0, ['OrderId', 'Créé', 'Name'], []), set(1, ['customer_id', 'Total'], [])])
    service.setMode('t1', 'columns')
    service.setText('t1', 'ID', true)
    expect(searches).toHaveLength(0)
    expect(search()).toMatchObject({ mode: 'columns', total: 2, columns: 5, current: 0, revealEntry: 'e1' })
    expect(searchCount(search(), String)).toBe('1 of 2')
    expect(searchCountTitle(search(), '1 of 2', String)).toBe('2 of 5 columns')
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 0, 0])
    expect(search().marks.get('e1')!.currentColumn).toBe(0)
    service.step('t1', 1)
    expect(searchCount(search(), String)).toBe('2 of 2')
    expect(search().marks.get('e2')).toMatchObject({ currentColumn: 0 })
    expect(search().revealEntry).toBe('e2')
    service.setText('t1', 'cree', true)
    expect([...search().marks.get('e1')!.columns!]).toEqual([0, 1, 0])
    // Position in matching columns in the box; matching of all columns in the tooltip.
    expect(searchCount(search(), String)).toBe('1 of 1')
    expect(searchCountTitle(search(), '1 of 1', String)).toBe('1 of 5 columns')
    // No match in any grid: says "No matches" and leaves every grid unfaded.
    service.setText('t1', 'zzz', true)
    expect(searchCount(search(), String)).toBe('No matches')
    expect(searchCountTitle(search(), 'No matches', String)).toBe('0 of 5 columns')
    expect(search().marks.size).toBe(0)
  })

  it('searches again when a grid shows other rows, keeping its place; a newer text stops the running search', async () => {
    const { service, searches, set, show, answerAll, search, sorts } = fixture()
    const sets = [set(0, ['a'], [[1, 0], [2, 0], [3, 0]])]
    show(sets)
    service.setText('t1', 'x', true)
    await answerAll()
    service.step('t1', 1)
    const reveal = search().reveal
    // The grid swaps to a sorted view: the search runs again through it, the old matches showing until it answers.
    const view = { key: { generation: 1, resultId: 1, view: 9 }, viewId: 9, search: sets[0].handle.search } as unknown as NonNullable<GridSort['view']>
    sorts.set(0, { keys: [], filters: [], applied: [], view, sorting: false, approximate: false, stale: false })
    show(sets)
    expect(searches).toHaveLength(1)
    expect(search().marks.get('e1')?.cells?.size).toBe(3)
    await answerAll()
    expect(search()).toMatchObject({ current: 1, reveal })
    // A step while it searches again moves the active match; the end keeps that place and shows it in the new matches.
    sorts.set(0, { keys: [], filters: [], applied: [], view: { ...view, viewId: 10 } as never, sorting: false, approximate: false, stale: false })
    show(sets)
    service.step('t1', 1)
    const stepped = search().reveal
    await answerAll()
    expect(search().current).toBe(2)
    expect(search().reveal).toBe(stepped + 1)
    // A newer text aborts what runs.
    service.setText('t1', 'y', true)
    const first = searches[0]
    service.setText('t1', 'z', true)
    expect(first.o.signal?.aborted).toBe(true)
    expect(searches.at(-1)!.text).toBe('z')
  })

  it('searches again when a sort in BigQuery replaces another, though every such view has viewId 0', async () => {
    const { service, searches, set, show, answerAll, sorts } = fixture()
    const sets = [set(0, ['a'], [[1, 0]])]
    show(sets)
    service.setText('t1', 'x', true)
    await answerAll()
    const remote = (resultId: number) => ({ key: { generation: 1, resultId }, viewId: 0, remote: true, search: sets[0].handle.search }) as unknown as NonNullable<GridSort['view']>
    sorts.set(0, { keys: [], filters: [], applied: [], view: remote(50), sorting: false, approximate: false, stale: false })
    show(sets)
    expect(searches).toHaveLength(1)
    await answerAll()
    // The next sort's answer is another result: its rows are other rows.
    sorts.set(0, { keys: [], filters: [], applied: [], view: remote(51), sorting: false, approximate: false, stale: false })
    show(sets)
    expect(searches).toHaveLength(1)
  })

  it('searches again only the grid that changed, and moves the active match off a closed grid to the next one', async () => {
    const { service, searches, set, show, answerAll, search, sorts } = fixture()
    const one = set(0, ['a'], [[1, 0], [2, 0]]), two = set(1, ['a'], [[5, 0]]), three = set(2, ['a'], [[7, 0], [8, 0]])
    show([one, two, three])
    service.setText('t1', 'x', true)
    await answerAll()
    service.step('t1', 1)
    service.step('t1', 1)
    service.step('t1', 1)
    // The active match is the first of the third grid.
    expect(search()).toMatchObject({ total: 5, current: 3, revealEntry: three.key })
    // The first grid is sorted: its view is searched, the other two are not, and the active match stays the third grid's first.
    const sorted = backendOf([[0, 0]], 100)
    const view = { key: one.handle.key, viewId: 4, search: vi.fn(async (text: string, fromRow: number, o: SearchOptions = {}) => sorted(text, fromRow, o)) } as unknown as GridSort['view']
    sorts.set(0, { keys: [], filters: [], applied: [], view, sorting: false, approximate: false, stale: false })
    show([one, two, three])
    await answerAll()
    expect(searches).toHaveLength(0)
    expect(view!.search).toHaveBeenCalledOnce()
    expect([one, two, three].map(entry => (entry.handle.search as ReturnType<typeof vi.fn>).mock.calls.length)).toEqual([1, 1, 1])
    expect(search()).toMatchObject({ status: 'done', total: 4, current: 2, revealEntry: three.key })
    expect(search().marks.get(three.key)).toMatchObject({ current: { row: 7, column: 0 } })
    // The run's status changing with every grid as it was (all their rows in) searches nothing.
    show([one, two, three], 'q1', true, 'completedWithErrors')
    expect(view!.search).toHaveBeenCalledOnce()
    expect(searches).toHaveLength(0)
    expect(search()).toMatchObject({ status: 'done', total: 4, current: 2 })
    // The grid holding the active match is closed: the next grid's first match takes its place, or the last of all when
    // none follows. Nothing is searched for it.
    service.step('t1', -1)
    expect(search()).toMatchObject({ current: 1, revealEntry: two.key })
    show([one, three])
    expect(search()).toMatchObject({ status: 'done', total: 3, current: 1 })
    expect(search().marks.get(three.key)).toMatchObject({ current: { row: 7, column: 0 } })
    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 2 })
    show([one])
    expect(search()).toMatchObject({ status: 'done', total: 1, current: 0 })
    expect(view!.search).toHaveBeenCalledOnce()
    expect(searches).toHaveLength(0)
  })

  it('searches a grid again when the run ends if it was searched while its rows were still arriving', async () => {
    const { service, searches, set, show, answerAll, search } = fixture()
    const one = set(0, ['a'], [[1, 0]]), loading = set(1, ['a'], [[2, 0]], 100, false)
    show([one, loading], 'q1', false, 'running')
    service.setText('t1', 'x', true)
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 2, partial: true })
    // The run ends without the sets settling (it failed): what was found mid-stream is not kept as if it were all.
    show([one, loading], 'q1', false, 'failed')
    expect(searches.map(entry => entry.index)).toEqual([1])
    await answerAll()
    expect(loading.handle.search).toHaveBeenCalledTimes(2)
    expect(one.handle.search).toHaveBeenCalledOnce()
  })

  it('keeps the active match on its own grid when a grid before it is searched for the first time', async () => {
    const { service, searches, set, show, answerAll, search, settle } = fixture()
    const one = set(0, ['a'], [[1, 0], [2, 0], [3, 0]]), two = set(1, ['a'], [[5, 0], [6, 0]])
    show([one, two])
    service.setText('t1', 'x', true)
    // The first grid's search fails; the second answers.
    searches.shift()!.reject(new Error('The results could not be searched.'))
    await settle()
    await answerAll()
    service.step('t1', 1)
    expect(search()).toMatchObject({ total: 2, current: 1 })
    expect(search().marks.get(two.key)).toMatchObject({ current: { row: 6, column: 0 } })
    // Searched again (the run's status changed), the first grid answers with three matches: the active match is still the
    // second grid's second, now the fifth of all.
    show([one, two], 'q1', true, 'completedWithErrors')
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 5, current: 4 })
    expect(search().marks.get(two.key)).toMatchObject({ current: { row: 6, column: 0 } })
    expect(two.handle.search).toHaveBeenCalledOnce()
  })

  it('keeps the active column on its own column when an entry before it is closed', () => {
    const { service, set, show, search } = fixture()
    const one = set(0, ['ab', 'b'], []), two = set(1, ['b', 'xb', 'c'], [])
    show([one, two])
    service.setMode('t1', 'columns')
    service.setText('t1', 'b', true)
    service.step('t1', 1)
    service.step('t1', 1)
    expect(search()).toMatchObject({ total: 4, current: 2 })
    expect(search().marks.get(two.key)).toMatchObject({ currentColumn: 0 })
    show([two])
    expect(search()).toMatchObject({ total: 2, current: 0 })
    expect(search().marks.get(two.key)).toMatchObject({ currentColumn: 0 })
    // Its own entry closed: the first matching column after where it stood, or the last of all.
    show([one, two])
    expect(search()).toMatchObject({ total: 4, current: 2 })
    service.step('t1', -1)
    expect(search()).toMatchObject({ total: 4, current: 1 })
    show([two])
    expect(search()).toMatchObject({ total: 2, current: 0 })
  })

  it('forgets a skipped windowed result as soon as the text changes, while the box is empty or a new search waits', async () => {
    const { service, searches, set, show, settle, search } = fixture()
    show([set(0, ['a'], [[1, 0]]), set(1, ['b'], [[0, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('REMOTE_RESULT', 'This result is windowed in BigQuery.'))
    await settle()
    expect(search().skipped).toBe(true)
    service.setText('t1', 'xy')
    expect(search()).toMatchObject({ status: 'searching' })
    expect(search().skipped).toBeUndefined()
    service.setText('t1', '', true)
    expect(search().text).toBe('')
    expect(search().skipped).toBeUndefined()
  })

  it('says when a windowed BigQuery result could not be searched while others were, and forgets it once none is skipped', async () => {
    const { service, searches, set, show, settle, advance, answerAll, search } = fixture()
    show([set(0, ['a'], [[1, 0]]), set(1, ['b'], [[0, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('REMOTE_RESULT', 'This result is windowed in BigQuery.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 1, skipped: true })
    expect(searchCount(search(), String)).toBe('1 of 1+')
    advance(announceDelayMs)
    expect(search().announcement).toBe('1 of 1 matches. A result windowed in BigQuery was not searched')
    // Columns mode searches names, which a windowed result has: it says nothing of a skipped grid.
    service.setMode('t1', 'columns')
    expect(search().skipped).toBeUndefined()
    advance(announceDelayMs)
    expect(search().announcement).not.toMatch(/not searched/)
    service.setMode('t1', 'values')
    show([set(0, ['a'], [[1, 0]])], 'q2')
    service.setText('t1', 'y', true)
    await answerAll()
    expect(search().skipped).toBeUndefined()
    expect(searchCount(search(), String)).toBe('1 of 1')
    // With no match among the grids searched, the count still says one was not.
    expect(searchCount({ ...search(), total: 0, current: -1, skipped: true }, String)).toBe('No matches+')
  })

  it('says a failure only when no grid could be searched, counts a loading grid as partial, and forgets a closed tab', async () => {
    const { service, searches, set, show, hide, answerAll, search, settle } = fixture()
    show([set(0, ['a'], [[1, 0]], 100, false), set(1, ['b'], [[0, 0]])], 'q1', false)
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new Error('These results were closed.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 1, partial: true })
    expect(searchCount(search(), String)).toBe('1 of 1+')
    show([set(0, ['a'], [])], 'q2')
    service.setText('t1', 'y', true)
    searches.pop()!.reject(new Error('The results could not be searched.'))
    await settle()
    expect(search()).toMatchObject({ status: 'failed', error: 'The results could not be searched.' })
    expect(searchCount(search(), String)).toBe('Search failed')
    service.clear('t1')
    expect(search()).toMatchObject({ text: '', status: 'idle' })
    expect(searchCount(search(), String)).toBe('')
    hide()
    await answerAll()
    expect(service.getSnapshot()).toEqual({})
  })

  it('reveals the active match once, in the grid that holds it, and asks the search box for the focus', async () => {
    const { service, set, show, answerAll, search } = fixture()
    show([set(0, ['a'], []), set(1, ['b'], [[4, 0]])])
    service.setText('t1', 'x', true)
    await answerAll()
    expect(service.pendingReveal('t1', 'e1')).toBe(false)
    expect(service.pendingReveal('t1', 'e2')).toBe(true)
    service.revealed('t1')
    expect(service.pendingReveal('t1', 'e2')).toBe(false)
    const focus = search().focus
    expect(service.takeFocus('t1')).toBe(false)
    service.focus('t1')
    expect(search().focus).toBe(focus + 1)
    // The box takes it once: a box shown again later (a new run's results) leaves the focus where it is.
    expect(service.takeFocus('t1')).toBe(true)
    expect(service.takeFocus('t1')).toBe(false)
  })

  // #346
  it('says so in the count when the run read for a step fails, and reads again after a step', async () => {
    const { service, searches, set, show, answerAll, search, settle } = fixture({ maxMatches: 1 })
    show([set(0, ['a'], [[1, 0], [5, 0], [9, 0]])])
    service.setText('t1', 'x', true)
    await answerAll()
    expect(searchCount(search(), String)).toBe('1 of 3')
    service.step('t1', 1)
    searches.shift()!.reject(new Error('The results could not be searched.'))
    await settle()
    // Nothing is marked for the active match, so the count does not read "2 of 3".
    expect(search()).toMatchObject({ status: 'failed', error: 'The results could not be searched.', total: 3, current: 1 })
    expect(searchCount(search(), String)).toBe('Search failed')
    service.step('t1', 1)
    expect(search().status).toBe('done')
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', current: 2 })
    expect(search().marks.get('e1')!.current).toEqual({ row: 9, column: 0 })
  })

  it('searches again, keeping its place, when the rows a step reads were released, and says a failure if that read fails again', async () => {
    const { service, searches, set, show, answerAll, search, settle } = fixture({ maxMatches: 1 })
    show([set(0, ['a'], [[1, 0], [5, 0], [9, 0]])])
    service.setText('t1', 'x', true)
    await answerAll()
    service.step('t1', 1)
    searches.shift()!.reject(new ResultError('RESULT_RELEASED', 'These results were closed.'))
    await settle()
    // A search again from the first row, not a failure.
    expect(searches).toHaveLength(1)
    expect(searches[0]).toMatchObject({ fromRow: 0 })
    expect(search().status).toBe('searching')
    searches.shift()!.resolve()
    await settle()
    // Its place is outside the run the search returned: the run read again, released again, fails this time.
    expect(searches).toHaveLength(1)
    searches.shift()!.reject(new ResultError('RESULT_RELEASED', 'These results were closed.'))
    await settle()
    expect(searches).toHaveLength(0)
    expect(search()).toMatchObject({ status: 'failed', current: 1 })
  })

  // #347
  it('announces only the settled count, once it has held for a moment, and steps from a grid select the match', async () => {
    const { service, advance, set, show, answerAll, search, searches, settle } = fixture()
    show([set(0, ['a'], [[2, 0], [5, 0]]), set(1, ['b'], [[1, 0]])])
    service.setText('t1', 'a')
    advance(searchDelayMs / 2)
    service.setText('t1', 'ab')
    advance(searchDelayMs)
    expect(search().announcement).toBe('')
    // One grid in: the count shows it, but the live region waits for the search to end.
    searches.shift()!.resolve()
    await settle()
    expect(searchCount(search(), String)).toBe('1 of 2+')
    advance(announceDelayMs * 2)
    expect(search().announcement).toBe('')
    await answerAll()
    expect(searchCount(search(), String)).toBe('1 of 3')
    advance(announceDelayMs - 1)
    expect(search().announcement).toBe('')
    advance(1)
    expect(search().announcement).toBe('1 of 3 matches')
    // Steps in quick succession say only where they end.
    service.step('t1', 1)
    advance(announceDelayMs / 2)
    service.step('t1', 1)
    advance(announceDelayMs / 2)
    expect(search().announcement).toBe('1 of 3 matches')
    advance(announceDelayMs / 2)
    expect(search().announcement).toBe('3 of 3 matches')
    expect(search().revealSelect).toBe(false)
    service.step('t1', 1, true)
    expect(search().revealSelect).toBe(true)
    service.step('t1', 1)
    expect(search().revealSelect).toBe(false)
    // An emptied box is silent at once.
    service.clear('t1')
    expect(search().announcement).toBe('')
    expect(searchAnnouncement({ text: 'x', mode: 'values', status: 'failed', total: 0, current: -1, columns: 0, partial: false, error: 'Lost.' }, String)).toBe('Search failed: Lost.')
    expect(searchAnnouncement({ text: 'x', mode: 'columns', status: 'done', total: 2, current: 0, columns: 7, partial: false }, String)).toBe('1 of 2 columns')
    expect(searchAnnouncement({ text: 'x', mode: 'columns', status: 'done', total: 2, current: 1, columns: 7, partial: false }, String)).toBe('2 of 2 columns')
    expect(searchAnnouncement({ text: 'x', mode: 'columns', status: 'done', total: 0, current: -1, columns: 7, partial: false }, String)).toBe('No matches')
  })

  it('says a new search\'s count even when it is the same as the last search\'s', async () => {
    const { service, set, show, answerAll, search, advance } = fixture()
    show([set(0, ['a'], [[2, 0], [5, 0]])])
    service.setText('t1', 'x', true)
    await answerAll()
    advance(announceDelayMs)
    expect(search().announcement).toBe('1 of 2 matches')
    // The live region empties as the new search starts, so the same words are said again once it settles.
    service.setText('t1', 'xy', true)
    expect(search().announcement).toBe('')
    await answerAll()
    advance(announceDelayMs)
    expect(search().announcement).toBe('1 of 2 matches')
  })

  it('leaves a run read that fails while a search again runs to that search, and a step from a grid keeps its select through it', async () => {
    const { service, searches, set, show, answerAll, search, settle, sorts } = fixture({ maxMatches: 1 })
    const sets = [set(0, ['a'], [[1, 0], [5, 0], [9, 0]])]
    show(sets)
    service.setText('t1', 'x', true)
    await answerAll()
    // A sort swaps the grid: the search runs again; F3 in the grid steps outside the held run meanwhile.
    const view = { key: { generation: 1, resultId: 1, view: 9 }, viewId: 9, search: sets[0].handle.search } as unknown as NonNullable<GridSort['view']>
    sorts.set(0, { keys: [], filters: [], applied: [], view, sorting: false, approximate: false, stale: false })
    show(sets)
    expect(searches).toHaveLength(1)
    service.step('t1', 1, true)
    expect(searches).toHaveLength(2)
    // The view that read was closed by the swap: no "Search failed", the search again reads the run when it ends.
    searches.pop()!.reject(new ResultError('RESULT_RELEASED', 'These results were closed.'))
    await settle()
    expect(search()).toMatchObject({ status: 'searching' })
    expect(search().error).toBeUndefined()
    const reveal = search().reveal
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', current: 1, revealSelect: true, reveal: reveal + 1 })
    expect(search().marks.get('e1')!.current).toEqual({ row: 5, column: 0 })
  })

  it('selects for a waiting reveal only while the focus is still in one of the run\'s grids', () => {
    const root = { dataset: { tabId: 't1' } } as unknown as HTMLElement
    const inGrid = (tabId: string | undefined) => ({ closest: () => (tabId === undefined ? null : { dataset: { tabId } }) }) as unknown as Element
    expect(focusInRun(root, inGrid('t1'))).toBe(true)
    // The editor, the search box, another tab's grid, or nothing focused.
    expect(focusInRun(root, inGrid(undefined))).toBe(false)
    expect(focusInRun(root, inGrid('t2'))).toBe(false)
    expect(focusInRun(root, null)).toBe(false)
    // A live grid names no tab.
    expect(focusInRun({ dataset: {} } as unknown as HTMLElement, inGrid('t1'))).toBe(false)
  })

  it('steps with Enter and clears or leaves with Escape, but not for the Enter that commits an IME composition (#347, #348)', () => {
    const key = (k: string, o: Partial<KeyboardEvent> = {}) => ({ key: k, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, keyCode: 0, ...o })
    expect(searchBoxKeyAction(key('Enter'), true)).toBe('next')
    expect(searchBoxKeyAction(key('Enter', { shiftKey: true }), true)).toBe('previous')
    expect(searchBoxKeyAction(key('Enter', { isComposing: true }), true)).toBeUndefined()
    expect(searchBoxKeyAction(key('Enter', { keyCode: 229 }), true)).toBeUndefined()
    expect(searchBoxKeyAction(key('Enter', { ctrlKey: true }), true)).toBeUndefined()
    expect(searchBoxKeyAction(key('Escape'), true)).toBe('clear')
    expect(searchBoxKeyAction(key('Escape'), false)).toBe('leave')
    expect(searchBoxKeyAction(key('Escape', { isComposing: true }), false)).toBeUndefined()
    expect(searchBoxKeyAction(key('a'), true)).toBeUndefined()
  })

  // #367
  it('keeps each grid\'s matches and the reveal on its entry when a middle entry goes', async () => {
    const { service, set, show, answerAll, search, searches } = fixture()
    const first = set(0, ['a'], [[1, 0]]), middle = set(1, ['ab'], [[2, 0]]), last = set(2, ['abc', 'b'], [[3, 1], [4, 0]])
    show([first, middle, last])
    service.setText('t1', 'b', true)
    await answerAll()
    service.step('t1', 1)
    service.step('t1', 1)
    expect(search()).toMatchObject({ total: 4, current: 2, revealEntry: last.key })
    expect(search().marks.get(last.key)).toMatchObject({ handle: last.handle, current: { row: 3, column: 1 } })
    expect(service.pendingReveal('t1', last.key)).toBe(true)
    // The middle entry goes and the last moves up a place, as ResultsService publishes it: the same entry.
    show([first, last])
    // Nothing is searched again: the grids that stay show the rows they showed, so their matches stand at once, the gone
    // entry's are nowhere, and the entry now second has its own marks, not those of the one that stood there. The active
    // match is still the same match of the same grid, one place earlier among them all.
    expect(searches).toHaveLength(0)
    expect(search()).toMatchObject({ status: 'done', total: 3, current: 1, revealEntry: last.key })
    expect([...search().marks.keys()]).toEqual([first.key, last.key])
    expect(search().marks.get(first.key)).toMatchObject({ handle: first.handle })
    expect(search().marks.get(last.key)).toMatchObject({ handle: last.handle, current: { row: 3, column: 1 } })
    expect(service.pendingReveal('t1', last.key)).toBe(true)
    expect(service.pendingReveal('t1', first.key)).toBe(false)
    expect(service.pendingReveal('t1', middle.key)).toBe(false)
    await answerAll()
    expect(first.handle.search).toHaveBeenCalledOnce()
    expect(last.handle.search).toHaveBeenCalledOnce()
    expect([...search().marks.get(last.key)!.cells!]).toEqual([cellKey(3, 1), cellKey(4, 0)])
    expect(search().marks.has(middle.key)).toBe(false)
    // Column names are kept by entry too.
    service.setMode('t1', 'columns')
    expect([...search().marks.get(last.key)!.columns!]).toEqual([1, 1])
    expect(search()).toMatchObject({ total: 2, current: 0, revealEntry: last.key })
    show([last])
    expect([...search().marks.get(last.key)!.columns!]).toEqual([1, 1])
    expect(search()).toMatchObject({ total: 2, revealEntry: last.key })
    expect(service.pendingReveal('t1', last.key)).toBe(true)
    // The entry that held the active match going leaves no reveal for whatever stands there next.
    service.setMode('t1', 'values')
    show([first])
    expect(search().revealEntry).toBeUndefined()
    expect(service.pendingReveal('t1', first.key)).toBe(false)
  })
  it('never matches or counts a comparison\'s hidden suffix or a live table\'s tone column in a column-name search', () => {
    const { service, set, show, search } = fixture()
    const diff = set(0, ['id', 'note', 'Change', 'Old row', 'New row', 'tone'], [])
    const columns = diff.descriptor.columns as ResultColumn[]
    columns[2] = { ...column('Change'), role: 'mark' }
    columns[3] = { ...column('Old row'), role: 'leftRow' }
    columns[4] = { ...column('New row'), role: 'rightRow' }
    columns[5] = { ...column('tone'), dataType: 'nvarchar', role: 'tone' }
    show([diff])
    service.setMode('t1', 'columns')
    service.setText('t1', 'o', true)
    expect(search()).toMatchObject({ total: 1, columns: 2 })
    expect([...search().marks.get('e1')!.columns!]).toEqual([0, 1, 0, 0, 0, 0])
    for (const text of ['tone', 'row', 'change']) {
      service.setText('t1', text, true)
      expect(searchCount(search(), String), text).toBe('No matches')
      expect(searchCountTitle(search(), 'No matches', String), text).toBe('0 of 2 columns')
      expect(search().marks.size, text).toBe(0)
    }
  })
})

describe('windowed results skipped by search', () => {
  it('does not say a windowed result was skipped when another grid failed for another reason (a closed result)', async () => {
    const { service, searches, set, show, settle, search } = fixture()
    show([set(0, ['a'], [[1, 0]]), set(1, ['b'], [[0, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('RESULT_RELEASED', 'These results were closed.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 1 })
    expect(search().skipped).toBeUndefined()
    expect(searchCount(search(), String)).toBe('1 of 1')
  })
  it('does not add the skipped note to a failed search whose only grid is windowed', async () => {
    const { service, searches, set, show, settle, search, advance } = fixture()
    show([set(0, ['a'], [[1, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.reject(new ResultError('REMOTE_RESULT', 'This result is windowed in BigQuery.'))
    await settle()
    expect(search()).toMatchObject({ status: 'failed' })
    expect(search().skipped).toBeUndefined()
    advance(announceDelayMs)
    expect(search().announcement).not.toMatch(/was not searched/)
  })
})

describe('both mode (column names and cell values)', () => {
  it('matches column names and cells, dims only columns with neither, steps headers then cells per grid, and reports the breakdown', async () => {
    const { service, set, show, answerAll, search } = fixture()
    // Grid 1: col 0 (OrderStatus) matches name + cell; col 1 (Name) matches neither -> dimmed; col 2 (Reason) matches cell only -> kept (2)
    // Grid 2: col 0 (StatusCode) matches name; col 1 (Region) matches neither -> dimmed
    show([
      set(0, ['OrderStatus', 'Name', 'Reason'], [[0, 0], [2, 2]]),
      set(1, ['StatusCode', 'Region'], [[1, 0]])
    ])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    // While backend cell searches are still running, grid 1's column match is immediately match 0 and non-name columns are not prematurely dimmed.
    expect(search()).toMatchObject({ mode: 'both', status: 'searching', current: 0, revealEntry: 'e1' })
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 2, 2])
    expect(search().marks.get('e1')!.currentColumn).toBe(0)

    await answerAll()
    // Total = 2 column hits (e1:col0, e2:col0) + 3 cell hits (e1:(0,0), e1:(2,2), e2:(1,0)) = 5.
    expect(search()).toMatchObject({ status: 'done', total: 5, columnHits: 2, cellHits: 3, current: 0, revealEntry: 'e1' })
    expect(searchCount(search(), String)).toBe('1 of 5')
    expect(searchCountTitle(search(), '1 of 5', String)).toBe('1 of 5 (2 columns, 3 cells)')
    // Dimming: 1 = name hit, 2 = cell-only hit (undimmed), 0 = neither (dimmed).
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 0, 2])
    expect([...search().marks.get('e2')!.columns!]).toEqual([1, 0])
    expect(search().marks.get('e1')!.currentColumn).toBe(0)
    expect(search().marks.get('e1')!.current).toBeUndefined()

    // Stepping visits e1 header -> e1 cell (0,0) -> e1 cell (2,2) -> e2 header -> e2 cell (1,0) -> wraps to e1 header.
    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 1, revealEntry: 'e1' })
    expect(search().marks.get('e1')!.currentColumn).toBeUndefined()
    expect(search().marks.get('e1')!.current).toEqual({ row: 0, column: 0 })

    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 2, revealEntry: 'e1' })
    expect(search().marks.get('e1')!.current).toEqual({ row: 2, column: 2 })

    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 3, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.currentColumn).toBe(0)
    expect(search().marks.get('e2')!.current).toBeUndefined()

    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 4, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.currentColumn).toBeUndefined()
    expect(search().marks.get('e2')!.current).toEqual({ row: 1, column: 0 })

    service.step('t1', 1)
    expect(search()).toMatchObject({ current: 0, revealEntry: 'e1' })
    expect(search().marks.get('e1')!.currentColumn).toBe(0)
  })

  it('does not dim columns in both mode once finished with no match in any grid', async () => {
    const { service, set, show, answerAll, search } = fixture()
    show([set(0, ['OrderId', 'Name'], []), set(1, ['Amount'], [])])
    service.setMode('t1', 'both')
    service.setText('t1', 'zzz', true)
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', total: 0 })
    expect(searchCount(search(), String)).toBe('No matches')
    expect(search().marks.size).toBe(0)
  })

  it('keeps columns with cell matches beyond maxMatches undimmed and fetches subsequent runs when stepping in both mode', async () => {
    const { service, set, show, answerAll, search, searches } = fixture({ maxMatches: 1 })
    // Match 0 is on row 1 col 0; match 1 (outside first run) is on row 5 col 2; match 2 is on row 8 col 0. Col 1 has no matches at all.
    show([set(0, ['alpha', 'beta', 'gamma'], [[1, 0], [5, 2], [8, 0]], 10)])
    service.setMode('t1', 'both')
    service.setText('t1', 'gamma', true)
    await answerAll()
    // Col 2 matched by name (1), col 0 matched by cell (2), col 1 has neither (0 -> dimmed).
    expect([...search().marks.get('e1')!.columns!]).toEqual([2, 0, 1])
    expect(search()).toMatchObject({ total: 4, columnHits: 1, cellHits: 3, current: 0 })
    // Step 1 -> cell (1, 0) in first run; step 2 -> cell (5, 2) triggers forward ensureRun.
    service.step('t1', 1)
    expect(search().marks.get('e1')!.current).toEqual({ row: 1, column: 0 })
    service.step('t1', 1)
    expect(searches.at(-1)).toMatchObject({ fromRow: 2, o: { backward: false } })
    await answerAll()
    expect(search().marks.get('e1')!.current).toEqual({ row: 5, column: 2 })
  })

  it('keeps column matches and avoids dimming columns on a windowed BigQuery grid in both mode', async () => {
    const { service, searches, set, show, settle, search } = fixture()
    show([set(0, ['OrderStatus', 'Total'], [[0, 0]])])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    searches.shift()!.reject(new ResultError('REMOTE_RESULT', 'This result is windowed in BigQuery.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 1, columnHits: 1, cellHits: 0, skipped: true })
    // Unsearched windowed grid keeps non-name columns undimmed (2) because cell matches are unknown.
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 2])
    expect(searchCount(search(), String)).toBe('1 of 1+')
    expect(searchCountTitle(search(), '1 of 1+', String)).toContain('windowed in BigQuery')
    expect(searchAnnouncement(search(), String)).toBe('1 of 1 matches, 1 column and 0+ cells. A result windowed in BigQuery was not searched')
  })

  it('keeps the active match on a later grid when an earlier grid resolves during a fresh both search', async () => {
    const { service, searches, set, show, settle, search } = fixture({ maxMatches: 1 })
    show([set(0, ['alpha'], [[0, 0], [1, 0], [2, 0]]), set(1, ['StatusCode', 'StatusName'], [[0, 0]])])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    // User steps onto e2's second column hit while e1's backend search is still in flight.
    service.step('t1', 1)
    service.step('t1', 1)
    expect(search().marks.get('e2')!.currentColumn).toBe(1)
    // e1 finishes with 3 cell hits inserted before e2; current must shift by +3 so e2 col 1 stays active.
    searches.shift()!.resolve()
    await settle()
    expect(search()).toMatchObject({ current: 4, revealEntry: 'e2' })
    expect(search().marks.get('e2')!.currentColumn).toBe(1)
    expect(search().marks.get('e1')!.current).toBeUndefined()
  })

  it('surfaces non-remote cell search failures in both mode instead of reporting 0 cells cleanly', async () => {
    const { service, searches, set, show, settle, search, advance } = fixture()
    show([set(0, ['OrderStatus', 'Total'], [[0, 0]])])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    searches.shift()!.reject(new ResultError('TOO_LARGE', 'Not enough memory.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 1, columnHits: 1, cellHits: 0, error: 'Not enough memory.' })
    expect(searchCount(search(), String)).toBe('1 of 1+')
    expect(searchCountTitle(search(), '1 of 1+', String)).toBe('1 of 1+ (1 column; cell search failed: Not enough memory)')
    advance(announceDelayMs)
    expect(search().announcement).toBe('1 of 1+ matches, 1 column. Cell search failed: Not enough memory.')
    // Partial failure (grid 0 found 2 cells, grid 1 failed TOO_LARGE): keeps cellHits in tooltip & announcement.
    show([set(0, ['OrderStatus', 'Note'], [[0, 1], [1, 1]]), set(1, ['Other'], [[0, 0]])], 'q-partial-fail')
    searches.splice(0)
    service.setText('t1', 'status', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('TOO_LARGE', 'Not enough memory.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 3, columnHits: 1, cellHits: 2, error: 'Not enough memory.' })
    expect(searchCountTitle(search(), '1 of 3+', String)).toBe('1 of 3+ (1 column, 2+ cells; cell search failed: Not enough memory)')
    advance(announceDelayMs)
    expect(search().announcement).toBe('1 of 3+ matches, 1 column and 2+ cells. Cell search failed: Not enough memory.')
    // Partial failure in both mode with 0 column hits (both with cellHits > 0 and cellHits === 0).
    show([set(0, ['Alpha', 'Note'], [[0, 1], [1, 1]]), set(1, ['Other'], [[0, 0]])], 'q-nocol-cells')
    searches.splice(0)
    service.setText('t1', 'status', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('TOO_LARGE', 'Not enough memory.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 2, columnHits: 0, cellHits: 2, error: 'Not enough memory.' })
    expect(searchCount(search(), String)).toBe('1 of 2+')
    expect(searchCountTitle(search(), '1 of 2+', String)).toBe('1 of 2+ (0 columns, 2+ cells; cell search failed: Not enough memory)')
    show([set(0, ['Alpha'], []), set(1, ['Other'], [[0, 0]])], 'q-nocol-empty')
    searches.splice(0)
    service.setText('t1', 'status', true)
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('TOO_LARGE', 'Not enough memory.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', total: 0, columnHits: 0, cellHits: 0, error: 'Not enough memory.' })
    expect(searchCount(search(), String)).toBe('No matches+')
    expect(searchCountTitle(search(), 'No matches+', String)).toBe('No matches+ (cell search failed: Not enough memory)')
    advance(announceDelayMs)
    expect(search().announcement).toBe('No matches. Cell search failed: Not enough memory.')
  })

  it('preserves run-level partialError across ensureRun recovery and merges matchedColumns when ensureRun sees newly matched columns', async () => {
    const { service, searches, set, show, settle, search } = fixture({ maxMatches: 1 })
    const g0 = set(0, ['OrderStatus', 'Note'], [[0, 0], [3, 0]], 10, false)
    const g1 = set(1, ['Other'], [[0, 0]], 10)
    show([g0, g1])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    // g0 returns match in col 0; g1 fails TOO_LARGE -> partialError set.
    searches.shift()!.resolve()
    await settle()
    searches.shift()!.reject(new ResultError('TOO_LARGE', 'Not enough memory.'))
    await settle()
    expect(search()).toMatchObject({ status: 'done', error: 'Not enough memory.' })
    // Step past held run (match 2 -> cell (3,0)) so ensureRun fails, then step back to header (match 0): partialError stays!
    service.step('t1', 1)
    service.step('t1', 1)
    searches.shift()!.reject(new Error('Transient read error'))
    await settle()
    expect(search()).toMatchObject({ status: 'failed', error: 'Transient read error' })
    service.step('t1', 1)
    expect(search()).toMatchObject({ status: 'done', current: 0, error: 'Not enough memory.' })
    // Step back to match 2 and resolve ensureRun with a newly-sealed match in column 1 -> column 1 becomes undimmed (2).
    service.step('t1', -1)
    const fetch = searches.shift()!
    ;(g0.handle.search as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      rows: 10, total: 2, first: 1, matchRows: [3], matchColumns: [1], complete: false, approximate: false, matchedColumns: [0, 1]
    }))
    fetch.reject(new Error('retry'))
    await settle()
    service.step('t1', 1)
    service.step('t1', -1)
    await settle()
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 2])
    expect(search()).toMatchObject({ status: 'done', error: 'Not enough memory.' })
  })

  it('reveals a fresh search only once and preserves an in-flight F3 step revealSelect when later grids finish', async () => {
    const { service, searches, set, show, settle, search } = fixture()
    show([set(0, ['a'], [[0, 0], [1, 0]]), set(1, ['b'], [[0, 0]])])
    service.setText('t1', 'x', true)
    searches.shift()!.resolve()
    await settle()
    expect(search().reveal).toBe(1)
    // User presses F3 in Grid 0 while Grid 1 is still searching: revealSelect becomes true, reveal becomes 2.
    service.step('t1', 1, true)
    expect(search()).toMatchObject({ current: 1, reveal: 2, revealSelect: true })
    // Grid 1 finishes: end() must NOT re-reveal or clobber revealSelect.
    searches.shift()!.resolve()
    await settle()
    expect(search()).toMatchObject({ status: 'done', current: 1, reveal: 2, revealSelect: true })
  })

  it('reveals match 0 on a later grid right after an earlier grid fails, and after resultsChanged interrupts a fresh search', async () => {
    const { service, searches, set, show, settle, answerAll, search } = fixture()
    const e1 = set(0, ['alpha'], []), e2 = set(1, ['StatusCode'], [[0, 0]])
    show([e1, e2])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    expect(search().current).toBe(-1)
    // e1 rejects as windowed; e2's column hit is now settled as match 0 and reveals while e2's cell search runs.
    searches.shift()!.reject(new ResultError('REMOTE_RESULT', 'Windowed.'))
    await settle()
    expect(search()).toMatchObject({ status: 'searching', current: 0, revealEntry: 'e2' })
    searches.shift()!.resolve()
    await settle()

    // Interrupt a fresh both search with resultsChanged before e1 resolves: revealPending ensures match 0 still reveals at end.
    service.setText('t1', 'status', true)
    expect(search().current).toBe(-1)
    const e1Fresh = set(0, ['alpha'], []), e2Fresh = set(1, ['StatusCode'], [])
    show([e1Fresh, e2Fresh], 'q2')
    await answerAll()
    expect(search()).toMatchObject({ status: 'done', current: 0, revealEntry: 'e2' })
  })

  it('aborts a pending ensureRun fetch when stepping onto a column-name hit, pluralizes 1+ cells, and resets columns on restart', async () => {
    const { service, searches, set, show, answerAll, settle, search, advance } = fixture({ maxMatches: 1 })
    show([set(0, ['Status', 'Other'], [[1, 1], [5, 1]], 10, false)])
    service.setMode('t1', 'both')
    service.setText('t1', 'status', true)
    await answerAll()
    // partial=true with 1 cell hit in first run (total cellHits=2 -> also test 1+ cells directly via helper).
    expect(searchCountTitle({ ...search(), cellHits: 1, partial: true }, '1 of 2+', String)).toBe('1 of 2+ (1 column, 1+ cells)')
    expect(searchAnnouncement({ ...search(), status: 'done', total: 2, columnHits: 1, cellHits: 1, partial: true }, String)).toBe('1 of 2+ matches, 1 column and 1+ cells')
    // Step to match 2 (cell 5,1) which starts an ensureRun fetch, then wrap forward back to match 0 (column header).
    service.step('t1', 1)
    service.step('t1', 1)
    const pendingFetch = searches.pop()!
    expect(pendingFetch.o.signal?.aborted).toBe(false)
    service.step('t1', 1)
    expect(pendingFetch.o.signal?.aborted).toBe(true)
    expect(search().marks.get('e1')!.currentColumn).toBe(0)
    await settle()
    advance(announceDelayMs)
    expect(search().announcement).toContain('1 column and 2+ cells')
    // Switching back to values resets stale columnCount.
    service.setMode('t1', 'values')
    expect(search().columns).toBe(0)
  })

  it('searches columns mode synchronously on setText without the 200 ms debounce', () => {
    const { service, set, show, search, searches } = fixture()
    show([set(0, ['OrderId', 'CustomerName', 'OrderDate'], [])])
    service.setMode('t1', 'columns')
    // Without advancing timers (and with now=false), columns mode finishes immediately.
    service.setText('t1', 'order')
    expect(search()).toMatchObject({ mode: 'columns', status: 'done', total: 2, current: 0, columnHits: 2, columns: 3 })
    expect([...search().marks.get('e1')!.columns!]).toEqual([1, 0, 1])
    expect(searches).toHaveLength(0)
    service.setText('t1', 'cust')
    expect(search()).toMatchObject({ status: 'done', total: 1, current: 0 })
    expect(search().marks.get('e1')!.currentColumn).toBe(1)
  })

  it('fetches across multiple runs in ensureRun until the active match lands in the held run', async () => {
    const { service, searches, set, show, answerAll, settle, search } = fixture({ maxMatches: 2 })
    // 10 matches across 10 rows -> 5 runs of 2 matches each: [0,2), [2,4), [4,6), [6,8), [8,10).
    const matches: [number, number][] = Array.from({ length: 10 }, (_, i) => [i * 3, 0])
    show([set(0, ['a'], matches, 40)])
    service.setText('t1', 'x', true)
    await answerAll()
    expect(search()).toMatchObject({ total: 10, current: 0 })
    // Rapidly step 5 times to match index 5 (row 15, inside run [4,6) — two runs past [0,2)).
    for (let i = 0; i < 5; i++) service.step('t1', 1)
    expect(search().current).toBe(5)
    // First hop fetches [2,4), second hop fetches [4,6) containing local=5!
    await answerAll()
    expect(search().marks.get('e1')?.current).toEqual({ row: 15, column: 0 })
    // Now step rapidly to match 8 (row 24, near the end) after jumping back to 0: should anchor from the end in 1 hop.
    service.step('t1', 1) // 6
    service.step('t1', 1) // 7
    service.step('t1', 1) // 8
    await answerAll()
    expect(search().marks.get('e1')?.current).toEqual({ row: 24, column: 0 })
    // Guard against stalled backend runs (empty matchRows): terminates cleanly without looping or wiping existing marks.
    const g = set(0, ['a'], matches, 40)
    show([g], 'q2')
    await answerAll()
    const beforeEmpty = search().marks.get('e1')?.cells
    expect(beforeEmpty?.size).toBe(2)
    ;(g.handle.search as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ rows: 40, total: 10, first: 0, matchRows: [], matchColumns: [], complete: true, approximate: false, matchedColumns: [] })
    service.step('t1', 1)
    service.step('t1', 1)
    await settle()
    expect(searches.length).toBe(0)
    expect([...search().marks.get('e1')!.cells!]).toEqual([...beforeEmpty!])
  })
})
